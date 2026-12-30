import type { RuntimeMember } from '../../contracts.mjs'
import { transport as antigravity } from './antigravity/manifest.mts'
import { transport as claude } from './claude/manifest.mts'
import { transport as codex } from './codex/manifest.mts'
import { transport as opencode } from './opencode/manifest.mts'

const connections = new Map(
  [antigravity, codex, claude, opencode].map((entry) => [
    entry.provider,
    { stream: false, interrupt: 'CLI_INTERRUPTED', ...entry },
  ])
)
type CliSource = { providerId?: string; connection?: { connectionId?: string } }
function connectionFor(call: CliSource) {
  const entry = call.providerId ? connections.get(call.providerId) : undefined
  return entry && entry.connection === call.connection?.connectionId ? entry : undefined
}
export function awaitStopReceipt(call: CliSource) {
  return connectionFor(call)?.interrupt === antigravity.interrupt
}
export function isLocalCli(call: CliSource) {
  return !!connectionFor(call)
}
export function interruptReceipt(call: CliSource & { reason?: string }, reason = call.reason) {
  const entry = connectionFor(call)
  return !!entry && reason === entry.interrupt
}
export function cliCapabilities(agent: RuntimeMember) {
  const entry = connectionFor(agent)
  if (!entry) return agent.capabilities
  const { stream } = entry
  return {
    ...agent.capabilities,
    cli: {
      login: 'probe',
      stream,
      usage: 'when_reported',
      resume: !!agent.runNative && !agent.acpFiles,
      workspace: !!agent.runNative,
      tools: !!agent.runNative,
      receipt: stream ? 'read_only' : 'exit_only',
      cancel: 'await_exit',
    },
  }
}
