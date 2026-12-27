import type { JobState, RuntimeMember } from '../contracts.mjs'
import { acpBinding } from './drivers/shared/acpBinding.mts'

export function hasMemberConsent(
  state: Pick<JobState, 'authorizedApis' | 'acpBindings'>,
  agent: RuntimeMember
) {
  const id = agent.agentId
  if (agent.explicit && !state.authorizedApis?.includes(id)) return false
  const pinned = state.acpBindings && Object.hasOwn(state.acpBindings, id) ? state.acpBindings[id] : undefined
  if (!pinned && !agent.acpFiles) return true
  // Also reject a swap in either direction between a plain CLI and an ACP binding.
  return !!pinned && pinned === acpBinding(agent) && agent.current?.() !== false
}

export function incompatibleAcpWrite(state: Pick<JobState, 'project' | 'planning'>, agent: RuntimeMember) {
  return !!(agent.acpFiles && (state.project?.fileOps || state.planning?.mcp))
}
