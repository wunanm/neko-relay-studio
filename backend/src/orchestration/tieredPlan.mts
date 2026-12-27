import type { DraftInput, JobRecord, JobState, RuntimeMember } from '../contracts.mjs'
import { routeDecision, triageSchema } from './decisionRouter.mts'
import { escalateTriage, finishPlan, routineDraft } from './planner.mts'
import { recon } from './recon.mts'
import { planningMinimum } from './team.mts'

export async function prepareDecision(
  task: JobRecord,
  input: DraftInput,
  agents: RuntimeMember[],
  hash: (value: unknown) => string,
  options?: Parameters<typeof recon>[1]
) {
  const state = task.orchestration
  if (state.mode !== 'smart' || state.status !== 'planning' || state.planVersion !== 0) return
  const snapshot = await recon(input, options)
  const route = routeDecision(input, snapshot)
  state.decisionTier = route.decisionTier
  state.verificationTier = route.verificationTier
  // Workspace topology is local. Even the stored task only needs paths supplied by the user.
  state.recon = { ...snapshot, candidatePaths: [], dirtyPaths: [], headCommit: null }
  if (route.decisionTier === 'L2') return
  const p = state.planning
  if (route.decisionTier === 'L1') {
    // Keep a complete planning + execution fallback within the approved ceiling.
    if (state.policy.budgets.maxCalls <= planningMinimum(p.team)) escalateTriage(state)
    return
  }
  const draft = routineDraft(task, {
    route: route.textOnly ? 'routine_text' : 'routine_code',
    taskType: 'other',
    difficulty: 'low',
    writeScope: route.writeScope,
    needsIndependentReview: false,
    acceptance: [route.textOnly ? '交付符合需求的文本结果' : '仅修改指定文件并通过定向检查'],
    why: route.textOnly ? '直接交付文本' : '单文件定向修改',
  })
  // No authorization is actually granted here. The original request is consumed
  // and checked inside createBoundTask before the task or any call can be committed.
  const local = structuredClone(task)
  local.orchestration.planning.memberCount = 1
  const ids = (state.selection.candidates ?? []).filter((id) =>
    agents.some((a) => a.agentId === id && a.explicit)
  )
  if (ids.length) local.orchestration.authorizedApis = ids
  try {
    const next = finishPlan(local, undefined, draft, agents, hash, task.createdAt)
    delete next.authorizedApis
    task.orchestration = next
  } catch {
    // A local template cannot express all explicit team roles or policy constraints.
    escalateTriage(state)
  }
}

export function triagePrompt(task: JobRecord) {
  const { planning, recon }: JobState = task.orchestration
  const paths = (recon?.explicitPaths ?? []).filter(
    (file) =>
      !planning.references.includes(file) &&
      file !== planning.test &&
      (planning.files.length ? planning.files.includes(file) : planning.proposeFiles)
  )
  return JSON.stringify({
    instruction:
      '仅输出符合 schema 的 JSON，不执行任务。能一步完成的文本或指定代码选 routine_text 或 routine_code。代码仅限已确认路径，必须覆盖全部指定文件。其余情况选 escalate_complex。最多三个简明验收条件，总输出不超过 512 tokens。',
    command: task.command,
    confirmedPaths: paths.slice(0, 3),
    requiredPaths: planning.files,
    schema: triageSchema,
  })
}
