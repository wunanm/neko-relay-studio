import { randomUUID } from 'node:crypto'
import { errorInfo } from './errorInfo.mts'
import { httpError } from './storage.mts'

const versions = ['2025-11-25', '2025-06-18', '2025-03-26']
const invalid = (message: string) => httpError(422, message)
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

export function endpoint(value: string) {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw invalid('请输入完整的本机 MCP 地址。')
  }
  if (
    typeof value !== 'string' ||
    value.length > 500 ||
    url.protocol !== 'http:' ||
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.port ||
    /^\/+api(?:\/|$)/i.test(url.pathname)
  )
    throw invalid('仅支持带端口的本机 HTTP 地址，不接受凭据、查询参数或工坊 API。')
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1'
  return url.href
}

async function responsePacket(response: Response, id: string) {
  const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  if (!response.body || !['application/json', 'text/event-stream'].includes(mime ?? '')) {
    await response.body?.cancel()
    throw invalid('服务未返回 MCP JSON 或事件流。')
  }
  const reader = response.body.getReader(),
    decoder = new TextDecoder()
  let size = 0,
    buffer = ''
  function decode(text: string) {
    let data: { jsonrpc: string; id: string | number; error?: object; result?: unknown }
    try {
      data = JSON.parse(text)
    } catch {
      throw invalid('服务返回了无效 JSON。')
    }
    if (data?.jsonrpc !== '2.0') throw invalid('服务响应不符合 JSON-RPC 2.0。')
    if (data.id !== id) return
    if (data.error) throw invalid('MCP 请求失败，请检查工具和参数。')
    if (!object(data.result)) throw invalid('缺少 MCP 结果。')
    return data.result
  }
  try {
    for (;;) {
      const { done, value } = await reader.read()
      size += value?.byteLength || 0
      if (size > 1024 * 1024) throw invalid('服务响应超过 1 MiB。')
      buffer += decoder.decode(value, { stream: !done })
      if (mime === 'text/event-stream') {
        const events = buffer.split(/\r?\n\r?\n/)
        buffer = done ? '' : (events.pop() ?? '')
        for (const event of events) {
          const content = event
            .split(/\r?\n/)
            .filter((s) => s.startsWith('data:'))
            .map((s) => s.slice(5).trimStart())
            .join('\n')
          if (content) {
            const result = decode(content)
            if (result) return result
          }
        }
      }
      if (done) break
    }
    if (mime === 'application/json') {
      const result = decode(buffer)
      if (result) return result
    }
    throw invalid('连接已结束，未收到匹配的响应。')
  } finally {
    await reader.cancel().catch(() => {})
  }
}

export function session(url: string) {
  let version: string, sessionId: string | null
  const stopper = new AbortController()
  const headers = () => ({
    Accept: 'application/json, text/event-stream',
    'Content-Type': 'application/json',
    ...(version ? { 'MCP-Protocol-Version': version } : {}),
    ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
  })
  function rpc(method: 'notifications/initialized', params: object, signal: AbortSignal): Promise<undefined>
  function rpc(
    method: 'initialize' | 'tools/list' | 'tools/call' | 'ping',
    params: object,
    signal: AbortSignal
  ): Promise<Record<string, unknown>>
  async function rpc(method: string, params: object, signal: AbortSignal) {
    const id = method.startsWith('notifications/') ? undefined : randomUUID()
    let res: Response
    try {
      res = await fetch(url, {
        method: 'POST',
        redirect: 'error',
        credentials: 'omit',
        headers: headers(),
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        signal: AbortSignal.any([stopper.signal, signal]),
      })
      if (!res.ok) {
        await res.body?.cancel()
        throw invalid(`MCP 服务返回 HTTP ${res.status}。`)
      }
      if (method === 'initialize') {
        sessionId = res.headers.get('mcp-session-id')
        if (sessionId && !/^[\x21-\x7e]{1,512}$/.test(sessionId)) {
          sessionId = null
          await res.body?.cancel()
          throw invalid('会话标识无效。')
        }
      }
      if (!id) {
        await res.body?.cancel()
        return
      }
      return await responsePacket(res, id)
    } catch (e) {
      if (errorInfo(e).status) throw e
      throw invalid(
        signal.aborted ? 'MCP 请求超时，未自动重试。' : '连接中断，请确认本机服务已启动且地址正确。'
      )
    }
  }
  async function connect() {
    const signal = AbortSignal.timeout(12000)
    const init = await rpc(
      'initialize',
      {
        protocolVersion: versions[0],
        capabilities: {},
        clientInfo: { name: 'neko-relay', version: '4.8.0' },
      },
      signal
    )
    if (
      typeof init.protocolVersion !== 'string' ||
      !versions.includes(init.protocolVersion) ||
      !object(init.capabilities) ||
      !object(init.capabilities.tools)
    )
      throw invalid('服务不支持可用的 MCP 工具协议。')
    version = init.protocolVersion
    await rpc('notifications/initialized', {}, signal)
    const serverInfo = object(init.serverInfo) ? init.serverInfo : {}
    return catalog(
      signal,
      [serverInfo.name, serverInfo.version]
        .filter((s) => typeof s === 'string')
        .join(' · ')
        .slice(0, 128)
    )
  }
  async function catalog(signal: AbortSignal, identity: string) {
    const tools = new Map<string, { name: string; description: string; schema: Record<string, unknown> }>()
    let cursor: string | undefined,
      total = 0
    for (let page = 0; page < 10; page++) {
      const list = await rpc('tools/list', cursor ? { cursor } : {}, signal)
      if (!Array.isArray(list.tools)) throw invalid('工具清单无效。')
      for (const t of list.tools) {
        if (
          !object(t) ||
          typeof t.name !== 'string' ||
          !/^[\w.-]{1,128}$/.test(t.name) ||
          tools.has(t.name) ||
          !object(t.inputSchema) ||
          t.inputSchema.type !== 'object'
        )
          throw invalid('工具名称重复或参数描述无效。')
        const tool = {
          name: t.name,
          description: typeof t.description === 'string' ? t.description.slice(0, 600) : '',
          schema: t.inputSchema,
        }
        total += Buffer.byteLength(JSON.stringify(tool))
        if (total > 256 * 1024 || tools.size >= 128) throw invalid('工具清单超过限制。')
        tools.set(t.name, tool)
      }
      if (list.nextCursor == null || list.nextCursor === '')
        return { tools: [...tools.values()], version, identity }
      if (typeof list.nextCursor !== 'string') break
      cursor = list.nextCursor
    }
    throw invalid('工具清单分页过多或游标无效。')
  }
  async function call(name: string, args: object, signal: AbortSignal) {
    const result = await rpc(
      'tools/call',
      { name, arguments: args },
      AbortSignal.any([signal, AbortSignal.timeout(30000)])
    )
    const text: string = Array.isArray(result.content)
      ? result.content
          .filter((c) => c?.type === 'text' && typeof c.text === 'string')
          .map((c) => c.text)
          .join('\n')
      : ''
    const value = text || JSON.stringify(result.structuredContent, null, 2) || '没有可显示的文本结果。'
    return { error: result.isError === true, text: value.slice(0, 16000), truncated: value.length > 16000 }
  }
  async function close() {
    stopper.abort()
    if (sessionId) {
      try {
        const r = await fetch(url, {
          method: 'DELETE',
          redirect: 'error',
          headers: headers(),
          signal: AbortSignal.timeout(1500),
        })
        await r.body?.cancel()
      } catch {
        /* Local revocation remains effective even if the peer has gone away. */
      }
    }
  }
  return { connect, call, close, catalog, ping: () => rpc('ping', {}, AbortSignal.timeout(4000)) }
}
