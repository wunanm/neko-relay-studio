import { taskStatus, type ResponseOf } from '../../../packages/protocol/index.mts'
import type { JobRecord } from '../contracts.mjs'

// Cards don't need the workspace path, prompts, source snapshots or raw terminal.
// Returning this projection also avoids the replan and terminal reads of a full desk.
export function executionProgress({
  id,
  updatedAt,
  orchestration: s,
}: JobRecord): ResponseOf<'executionProgress'> {
  const nodes = (s.plan?.nodes ?? []).map((node) => {
    const call = s.invocations.findLast((entry) => entry.nodeId === node.id && entry.status === 'running')
    const files = node.writeScope ?? []
    const activity = call?.activity?.findLast(
      (row) => 'file' in row && typeof row.file === 'string' && files.includes(row.file)
    )
    const file = activity && 'file' in activity ? activity.file : call?.tool?.path
    return {
      id: node.id,
      agentId:
        call?.agentId ?? s.handoffs?.[node.id]?.to ?? s.assignments?.[node.id] ?? node.selection?.pinned,
      status: call ? 'running' : (s.nodeStates?.[node.id]?.status ?? 'pending'),
      goal: (node.goal ?? '').slice(0, 160).toWellFormed(),
      role: node.duty ?? node.role,
      files,
      dependsOn: node.dependsOn ?? [],
      activeFile: typeof file === 'string' && files.includes(file) ? file : undefined,
    }
  })
  const result = s.testResult
  return {
    id,
    updatedAt,
    status: taskStatus.parse(s.status),
    decisionTier: s.decisionTier,
    verificationTier: s.verificationTier,
    nodes,
    files: s.project?.files ?? s.planning?.files ?? [],
    build: s.buildResult?.status,
    test: result
      ? {
          status: result.status,
          passed: result.passed ?? result.cases?.filter((test) => test.status === 'passed').length,
          total: result.tests ?? result.cases?.length,
        }
      : undefined,
    reason:
      s.blockedReason ?? s.failureReason ?? (s.status === 'awaiting_approval' ? s.launch?.reason : undefined),
    hasDiff: !!(s.project && (s.subjectHash || Object.keys(s.documents ?? {}).length || s.mergePending)),
    maxCalls: s.policy?.budgets.maxCalls,
  }
}
