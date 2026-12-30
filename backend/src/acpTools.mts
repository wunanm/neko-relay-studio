import { type AcpFiles, readMethods, writeMethods } from './acpFiles.mts'
import { objectArgument } from './acpJson.mts'
import { acpMcp, type McpCapabilities } from './acpRelay.mts'

export type AcpAuthority = ({ mode: 'relay' } | { mode: 'native'; files: AcpFiles; mcp?: boolean }) & {
  current: () => boolean
}
const cancelled = { result: { outcome: { outcome: 'cancelled' } } }
const unsupported = { error: { code: -32601, message: 'Unsupported' } }
const denied = { error: { code: -32602, message: 'Outside authorized scope' } }
function relayPermission(call: Record<string, unknown>) {
  if (!['other', 'unknown', undefined].includes(typeof call.kind === 'string' ? call.kind : undefined))
    return false
  const names = ['submit_relay', 'neko__submit_relay', 'mcp__neko__submit_relay', 'neko/submit_relay']
  return (
    typeof call.title === 'string' &&
    names.includes(call.title) &&
    (!call.locations || (Array.isArray(call.locations) && !call.locations.length))
  )
}

// A capability is created before the driver starts, bound only while the
// approved prompt is outstanding, then sealed before any file is committed.
export function toolSession(authority: AcpAuthority) {
  let mcp: Awaited<ReturnType<typeof acpMcp>> | undefined
  let session: string | undefined,
    closed = false,
    invalid = false,
    finishing = false,
    requests = 0,
    busy = 0
  let chain: Promise<unknown> = Promise.resolve()
  const seen = new Set<string | number>()
  const allowed = () => !closed && !finishing && !!session && authority.current()
  function refuse() {
    invalid = true
    return denied
  }
  async function configure(capabilities?: McpCapabilities) {
    if (authority.mode === 'native' && !authority.mcp) return []
    mcp = await acpMcp(capabilities, allowed, authority.mode === 'native' ? authority.files : undefined)
    if (closed) {
      mcp.close()
      throw Error('ACP_CLOSED')
    }
    return [mcp.server]
  }
  function permission(params: Record<string, unknown>) {
    const tool = params.toolCall
    if (!objectArgument(tool) || !Array.isArray(params.options) || params.options.length > 12)
      return cancelled
    const once = params.options.find((option) => objectArgument(option) && option.kind === 'allow_once')
    if (
      !objectArgument(once) ||
      typeof once.optionId !== 'string' ||
      !once.optionId ||
      once.optionId.length > 128 ||
      params.options.some(
        (option) => option !== once && objectArgument(option) && option.optionId === once.optionId
      )
    )
      return cancelled
    if (authority.mode === 'native' ? !authority.files.permission(tool) : !relayPermission(tool))
      return cancelled
    return { result: { outcome: { outcome: 'selected', optionId: once.optionId } } }
  }
  async function invoke(method: string, params: unknown) {
    if (!objectArgument(params)) return refuse()
    if (method === 'mcp/message' && mcp) return { result: await mcp.tunnel(params, session) }
    if (!allowed() || params.sessionId !== session) return refuse()
    if (method === 'session/request_permission') return permission(params)
    if (readMethods.has(method) || writeMethods.has(method)) {
      if (authority.mode !== 'native') return refuse()
      try {
        const result = await authority.files.request(method, params)
        return allowed() ? { result } : refuse()
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ACP_FILE_TOO_LARGE') {
          refuse()
          return { error: { code: -32003, message: 'File exceeds authorized size limit' } }
        }
        if (error instanceof Error && 'code' in error && error.code === 'ACP_FILE_MISSING')
          return { error: { code: -32002, message: 'File not found' } }
        return refuse()
      }
    }
    if (method.startsWith('terminal/') || method.startsWith('fs/') || method === 'tools/call') return refuse()
    return unsupported
  }
  function respond(id: string | number, method: string, params: unknown, send: (frame: object) => void) {
    if (
      closed ||
      finishing ||
      ++requests > 160 ||
      seen.has(id) ||
      busy >= 16 ||
      !(Number.isSafeInteger(id) || (typeof id === 'string' && !!id && id.length <= 256))
    ) {
      send({ id, ...refuse() })
      return
    }
    seen.add(id)
    busy++
    // Capture the session at receipt. A request sent before approval cannot
    // acquire a grant merely by waiting behind another RPC.
    const bound = session
    chain = chain
      .then(async () => {
        if (closed) return
        const answer = bound === session ? await invoke(method, params) : refuse()
        if (!closed) send({ id, ...answer })
      })
      .catch(() => {
        invalid = true
      })
      .finally(() => {
        busy--
      })
  }
  function close() {
    closed = true
    mcp?.close()
    if (authority.mode === 'native') authority.files.close()
  }
  async function finish(summary: string) {
    if (!allowed() || busy || invalid)
      throw Object.assign(Error('工具调用越界、已撤销或尚未确认。'), { code: 'ACP_TOOL_DENIED' })
    finishing = true
    const receipt = mcp?.finish(summary)
    if (authority.mode === 'relay') {
      if (!receipt) throw Error('ACP_RELAY_UNAVAILABLE')
      return receipt
    }
    await authority.files.commit(() => !closed && authority.current())
    if (closed || !authority.current())
      throw Object.assign(Error('ACP 授权已撤销。'), { code: 'ACP_REVOKED' })
  }
  return {
    configure,
    bind(id: string) {
      session = id
    },
    respond,
    finish,
    close,
  }
}
