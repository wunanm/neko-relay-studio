import { backendRevision } from './productVersion.mts'
import { httpError } from './storage.mts'
export const BACKEND_REVISION = backendRevision

const MAX_BODY_BYTES = 25 * 1024 * 1024

const CORS_HEADERS = Object.freeze({
  Vary: 'Origin',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
})

function sendJson(response: import('node:http').ServerResponse, status: number, body: unknown) {
  if (response.writableEnded || response.destroyed) {
    return
  }

  const json = JSON.stringify(body)

  response.writeHead(status, {
    ...CORS_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(json),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })

  response.end(json)
}

function sendError(
  response: import('node:http').ServerResponse,
  error: { status?: number; code?: string | number; message?: string }
) {
  const statusByCode: Record<string, number> = {
    ENOENT: 404,
    EACCES: 403,
    EPERM: 403,
    EEXIST: 409,
    EISDIR: 400,
    ENOTDIR: 400,
    ENAMETOOLONG: 400,
    EINVAL: 400,
    ENOSPC: 507,
  }

  const status = error.status || statusByCode[error.code ?? ''] || 500

  let message = error.message || '服务器内部错误。'

  if (status >= 500) {
    console.error('[Relay]', error)
    message = status === 507 ? '磁盘空间不足，无法保存文件。' : '服务器内部错误，请查看后端日志。'
  }

  if (response.headersSent) {
    response.end()
    return
  }

  sendJson(response, status, {
    error: message,
    message,
    status,
  })
}

function requestObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

async function readJson(request: import('node:http').IncomingMessage): Promise<Record<string, unknown>> {
  const length = Number(request.headers['content-length'] || 0)

  if (length > MAX_BODY_BYTES) {
    request.resume()
    throw httpError(413, '请求体超过 25 MiB 限制。')
  }

  if (
    (length || request.headers['transfer-encoding']) &&
    request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json'
  )
    throw httpError(415, '需要 JSON 请求。')
  const chunks = []
  let size = 0

  for await (const chunk of request) {
    size += chunk.length

    if (size > MAX_BODY_BYTES) {
      throw httpError(413, '请求体超过 25 MiB 限制。')
    }

    chunks.push(chunk)
  }

  const text = Buffer.concat(chunks)
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .trim()

  if (!text) {
    return {}
  }

  let value: unknown

  try {
    value = JSON.parse(text)
  } catch {
    throw httpError(400, '请求体不是有效 JSON。')
  }

  if (!requestObject(value)) {
    throw httpError(400, '请求体必须是 JSON 对象。')
  }

  return value
}

function decodePathPart(value: string) {
  try {
    return decodeURIComponent(value)
  } catch {
    throw httpError(400, 'URL 路径编码无效。')
  }
}

function isLoopbackHostname(hostname: string) {
  return ['localhost', '127.0.0.1', '[::1]', '::1'].includes(hostname.toLowerCase())
}

// API 按契约返回通配 CORS 头。服务默认只监听本机。
// 对浏览器明确标记的外站访问额外校验，避免任意网页操作本地工作区。
function validateLocalRequest(request: import('node:http').IncomingMessage) {
  const host = request.headers.host

  if (!host) {
    throw httpError(400, '缺少 Host 请求头。')
  }

  let hostname: string

  try {
    hostname = new URL(`http://${host}`).hostname
  } catch {
    throw httpError(400, 'Host 请求头无效。')
  }

  if (!isLoopbackHostname(hostname)) {
    throw httpError(403, '接力服务仅允许本机访问。')
  }

  if (request.headers['sec-fetch-site'] === 'cross-site') {
    const origin = request.headers.origin

    if (!origin) {
      throw httpError(403, '已拒绝来自外部网站的工作区访问。')
    }

    try {
      const originUrl = new URL(origin)

      if (!['http:', 'https:'].includes(originUrl.protocol) || !isLoopbackHostname(originUrl.hostname)) {
        throw new Error('non-local origin')
      }
    } catch {
      throw httpError(403, '请从本机 Relay Studio 工作台访问。')
    }
  }
}

export { CORS_HEADERS, decodePathPart, readJson, sendError, sendJson, validateLocalRequest }
