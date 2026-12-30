import { randomBytes, randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AcpFiles } from './acpFiles.mts'
import { objectArgument, toolMessage } from './acpJson.mts'
import { readDecision, relayTool } from './orchestration/drivers/relayTool.mts'
import { buildVersion } from './productVersion.mts'
import { sameSecret } from './runtimeSafety.mts'

const modernVersion = '2026-07-28'
const legacyVersions = ['2025-11-25', '2025-06-18', '2025-03-26']
const tool = relayTool.function
const definition = { name: tool.name, description: tool.description, inputSchema: tool.parameters }
const serverInfo = { name: 'neko', version: buildVersion }
const capabilities = { tools: { listChanged: false } }
const ok = (body: object, modern: boolean) => ({
  result: modern ? { resultType: 'complete', ...body } : body,
})
const invalid = { error: { code: -32602, message: 'Invalid tool request' } }
const unsupported = { error: { code: -32601, message: 'Unsupported method' } }
type Result = { result: object } | { error: { code: number; message: string } }
type Handler = (method: string, params: Record<string, unknown>, modern: boolean) => Result
export type ToolCalls = { type: 'function'; function: { name: string; arguments: string } }[]
export type McpCapabilities = { http?: boolean; acp?: boolean }

function rpcBody(message: unknown, dispatch: Handler) {
  if (!objectArgument(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string')
    throw Error()
  const { method, params = {}, id } = message
  if (!objectArgument(params)) throw Error()
  if (id === undefined && method.startsWith('notifications/')) return
  if (!Number.isSafeInteger(id) && !(typeof id === 'string' && id.length <= 256)) throw Error()
  const modern =
    method === 'server/discover' ||
    (objectArgument(params._meta) &&
      params._meta['io.modelcontextprotocol/protocolVersion'] === modernVersion)
  return { jsonrpc: '2.0', id, ...dispatch(method, params, modern) }
}

// A fresh loopback endpoint belongs to one ACP process. Never persist, print
// or put the bearer token in a URL. It only accepts an inert relay result.
async function listen(dispatch: Handler, poison: () => void) {
  const secret = `Bearer ${randomBytes(32).toString('base64url')}`
  let host = '',
    closed = false,
    inFlight = 0
  async function serve(req: IncomingMessage, res: ServerResponse) {
    const reject = (code: number) => {
      res.writeHead(code, { Connection: 'close' })
      res.end()
    }
    if (
      closed ||
      !host ||
      req.headers.host !== host ||
      req.headers.origin !== undefined ||
      req.url !== '/mcp' ||
      !sameSecret(req.headers.authorization, secret)
    )
      return reject(403)
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST')
      return reject(405)
    }
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) return reject(415)
    if (inFlight >= 4) return reject(429)
    inFlight++
    try {
      const body: Buffer[] = []
      let bytes = 0
      for await (const chunk of req) {
        bytes += chunk.length
        if (bytes > 256 * 1024) {
          poison()
          return reject(413)
        }
        body.push(chunk)
      }
      if (closed) return reject(403)
      const message = toolMessage(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(body)))
      const answer = rpcBody(message, dispatch)
      if (!answer) {
        res.writeHead(202)
        res.end()
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(answer))
    } catch {
      poison()
      if (!res.headersSent) reject(400)
    } finally {
      inFlight--
    }
  }
  const server = createServer(
    { maxHeaderSize: 8192, requestTimeout: 5000, headersTimeout: 3000 },
    (req, res) => {
      void serve(req, res).catch(() => res.destroy())
    }
  )
  server.maxConnections = 8
  server.setTimeout(5000, (socket) => socket.destroy())
  server.unref()
  function close() {
    if (closed) return
    closed = true
    server.close()
    server.closeAllConnections()
  }
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  server.on('error', () => {
    poison()
    close()
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    close()
    throw Error('ACP_MCP_LISTEN')
  }
  host = `127.0.0.1:${address.port}`
  return {
    server: {
      type: 'http',
      name: 'neko',
      url: `http://${host}/mcp`,
      headers: [{ name: 'Authorization', value: secret }],
    },
    busy: () => inFlight > 0,
    close,
  }
}

const fileDefinitions = [
  {
    name: 'read_text_file',
    description: '读取本步骤获准的文本文件。路径相对工作目录，首行为 1。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      properties: {
        path: { type: 'string' },
        line: { type: 'integer', minimum: 1 },
        limit: { type: 'integer', minimum: 1 },
      },
    },
  },
  {
    name: 'write_text_file',
    description: '暂存本步骤负责文件的完整 UTF-8 文本，仅在本轮成功后交给宿主。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['path', 'content'],
      properties: { path: { type: 'string' }, content: { type: 'string' } },
    },
  },
]
async function fileCall(
  files: AcpFiles,
  params: Record<string, unknown>,
  allowed: () => boolean,
  poison: () => Result
) {
  const args = params.arguments
  if (!allowed() || !objectArgument(args)) return poison()
  const definition = fileDefinitions.find((item) => item.name === params.name)
  if (!definition || Object.keys(args).some((key) => !Object.hasOwn(definition.inputSchema.properties, key)))
    return poison()
  try {
    const result = await files.request(`fs/${definition.name}`, args)
    if (!allowed()) return poison()
    return ok({ isError: false, content: [{ type: 'text', text: result.content ?? '已暂存。' }] }, true)
  } catch (caught) {
    if (caught instanceof Error && 'code' in caught && caught.code === 'ACP_FILE_TOO_LARGE') {
      poison()
      return { error: { code: -32003, message: 'File exceeds authorized size limit' } }
    }
    if (caught instanceof Error && 'code' in caught && caught.code === 'ACP_FILE_MISSING')
      return ok({ isError: true, content: [{ type: 'text', text: '文件不存在。' }] }, true)
    return poison()
  }
}
export async function acpMcp(cap: McpCapabilities | undefined, allowed: () => boolean, files?: AcpFiles) {
  const serverId = randomUUID()
  let receipt: ToolCalls | undefined,
    tainted = false,
    closed = false,
    requests = 0
  let http: Awaited<ReturnType<typeof listen>> | undefined
  const ids = new Set<string>()
  const poison = () => {
    tainted = true
    return invalid
  }
  const handle: Handler = (method, params, modern) => {
    if (closed || ++requests > 64) return poison()
    if (method === 'server/discover')
      return ok(
        {
          supportedVersions: [modernVersion],
          capabilities,
          _meta: { 'io.modelcontextprotocol/serverInfo': serverInfo },
          ttlMs: 0,
          cacheScope: 'private',
        },
        true
      )
    if (method === 'initialize' && !modern && typeof params.protocolVersion === 'string') {
      const protocolVersion = legacyVersions.includes(params.protocolVersion)
        ? params.protocolVersion
        : legacyVersions[0]
      return ok({ protocolVersion, capabilities, serverInfo }, false)
    }
    if (method === 'ping') return ok({}, modern)
    if (method === 'tools/list') return ok({ tools: files ? fileDefinitions : [definition] }, modern)
    if (method !== 'tools/call') return unsupported
    if (!allowed() || tainted || receipt || params.name !== tool.name || !objectArgument(params.arguments))
      return poison()
    const calls: ToolCalls = [
      { type: 'function', function: { name: tool.name, arguments: JSON.stringify(params.arguments) } },
    ]
    if (!readDecision({ toolCalls: calls })) return poison()
    receipt = calls
    return ok(
      { isError: false, content: [{ type: 'text', text: '已记录本轮唯一交接。请结束本轮。' }] },
      modern
    )
  }
  // Prefer the ACP binding only when the agent explicitly negotiates it.
  if (cap?.acp !== true) {
    if (files) throw Object.assign(Error('适配器未启用会话内文件工具。'), { code: 'ACP_TOOL_UNAVAILABLE' })
    if (cap?.http !== true)
      throw Object.assign(Error('驱动没有声明可用的结构化交接通道。'), { code: 'ACP_RELAY_UNAVAILABLE' })
    http = await listen(handle, poison)
  }
  function tunnel(message: Record<string, unknown>, session?: string) {
    const { requestId, method, params = {} } = message
    if (
      http ||
      message.serverId !== serverId ||
      typeof requestId !== 'string' ||
      !requestId ||
      requestId.length > 256 ||
      ids.has(requestId) ||
      typeof method !== 'string' ||
      !objectArgument(params) ||
      (message.sessionId !== undefined && message.sessionId !== session)
    )
      return poison()
    ids.add(requestId)
    if (
      method !== 'server/discover' &&
      (!objectArgument(params._meta) ||
        params._meta['io.modelcontextprotocol/protocolVersion'] !== modernVersion)
    )
      return poison()
    if (files && method === 'tools/call') {
      if (closed || tainted || ++requests > 64) return poison()
      return fileCall(files, params, allowed, poison)
    }
    return handle(method, params, true)
  }
  function finish(summary: string) {
    if (files) {
      if (closed || tainted) throw Object.assign(Error('文件工具授权无效。'), { code: 'ACP_TOOL_DENIED' })
      return
    }
    if (closed || tainted || http?.busy() || !receipt || !readDecision({ summary, toolCalls: receipt }))
      throw Object.assign(Error('未收到唯一且有效的结构化交接。'), { code: 'ACP_INVALID_RELAY' })
    return receipt
  }
  return {
    server: http?.server ?? { type: 'acp', name: 'neko', serverId },
    tunnel,
    finish,
    close() {
      closed = true
      http?.close()
      receipt = undefined
      ids.clear()
    },
  }
}
