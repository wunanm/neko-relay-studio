import { excludedPath, executionTier, pathKey } from '../../../packages/protocol/index.mts'
import type { JobState, PlanningSettings } from '../contracts.mjs'
import { channelFileAllowed } from '../workspaceFilePolicy.mts'
import { safeReconPath } from './recon.mts'

export function allowedConversationWrites(plan: PlanningSettings | undefined, files: string[]) {
  if (!plan?.conversationExecution) return true
  const denied = [...(plan.forbiddenPaths ?? []), ...(plan.references ?? [])]
  if (plan.companionTest) {
    denied.push(plan.companionTest.path)
    for (const file of plan.companionTest.modules ?? []) denied.push(file.path)
  }
  return (
    new Set(files.map(pathKey)).size === files.length &&
    files.every((file) => {
      if (
        executionTier(file) === 3 ||
        excludedPath(file, denied) ||
        (plan.files?.length && !plan.files.includes(file))
      )
        return false
      const name = file.startsWith('.github/') ? file.slice(8) : file
      return channelFileAllowed(name) && safeReconPath(name)
    })
  )
}

export function canAutoRead(state: JobState, files: string[]) {
  const p = state.planning
  return !!(
    p?.conversationExecution &&
    state.launch?.autoStart &&
    state.launch.binding &&
    state.decisionTier === 'L1' &&
    !state.recon?.partial &&
    p.proposeFiles &&
    !p.files.length &&
    p.autoScopeLimit === 3 &&
    files.length >= 1 &&
    files.length <= 3 &&
    state.policy.approval.merge === 'required' &&
    allowedConversationWrites(p, files) &&
    files.every((file) => executionTier(file) === 1 && state.recon?.candidatePaths.includes(file))
  )
}
