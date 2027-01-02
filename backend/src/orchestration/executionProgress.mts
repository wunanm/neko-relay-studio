import { type ResponseOf, taskCharge, taskStatus } from '../../../packages/protocol/index.mts'
import type { JobRecord } from '../contracts.mjs'
import { hasProjectDiff } from './candidateFailure.mts'

type Charge = {
  invocationId?: string
  kind?: string
  phase: string
  reservedCny: number | null
  estimatedCny: number | null
  billedCny: number | null
}
export function costSummary(
  ceiling: number,
  entries: Charge[],
  reservations: { invocationId: string; unit: string }[] = []
) {
  const callOnly = new Set(reservations.filter((r) => r.unit === 'calls').map((r) => r.invocationId))
  for (const row of reservations) if (row.unit !== 'calls') callOnly.delete(row.invocationId)
  let billed = 0,
    held = 0,
    estimated = 0,
    pending = 0,
    unknown = 0
  for (const entry of entries) {
    const charge = taskCharge(entry, entry.reservedCny, entry.estimatedCny, entry.billedCny)
    if (!charge) continue
    if (entry.reservedCny == null && entry.estimatedCny == null && entry.billedCny == null) {
      // A calls-only booking is quota, not an unknown monetary debit.
      if (!entry.invocationId || !callOnly.has(entry.invocationId)) unknown++
      continue
    }
    if (['pending_usage', 'pending_bill', 'unresolved'].includes(entry.phase)) pending++
    if (charge.bucket === 'billed') billed += charge.amount
    else if (charge.bucket === 'estimated') estimated += charge.amount
    else {
      held += charge.amount
      if (entry.reservedCny == null) unknown++
    }
  }
  return { ceiling, billed, estimated, held, pending, unknown }
}
// Cards don't need the workspace path, prompts, source snapshots or raw terminal.
// Returning this projection also avoids the replan and terminal reads of a full desk.
export function executionProgress(
  { id, updatedAt, orchestration: s }: JobRecord,
  entries: Charge[] = []
): ResponseOf<'executionProgress'> {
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
  const targeted = s.planning?.conversationExecution
    ? nodes.flatMap((node) => {
        const current = s.nodeStates[node.id]?.currentAttemptId
        if (!current) return []
        const attempted = s.attempts.find(
          (a) => a.id === current && a.nodeId === node.id && a.planVersion === s.planVersion
        )
        return (
          attempted?.targetChecks?.map(
            ({ kind, passed, partial, tests, passedTests, skipped, todo, file, status, detail }) => ({
              file,
              status,
              detail,
              kind,
              passed,
              partial,
              tests,
              passedTests,
              skipped,
              todo,
            })
          ) ?? (attempted?.checks ?? []).map((c) => ({ kind: 'syntax', passed: c.passed, file: c.file }))
        )
      })
    : []
  return {
    id,
    updatedAt,
    status: taskStatus.parse(s.status),
    decisionTier: s.decisionTier,
    verificationTier: s.verificationTier,
    nodes,
    files: s.project?.files ?? s.planning?.files ?? [],
    build: s.buildResult?.status,
    ...(s.buildResult?.partial && { partialBuild: true }),
    ...(targeted.length && { targeted }),
    test: result
      ? {
          status: result.status,
          passed: result.passed ?? result.cases?.filter((test) => test.status === 'passed').length,
          total: result.discovered ?? result.tests ?? result.cases?.length,
          skipped: result.skipped,
          todo: result.todo,
        }
      : undefined,
    ...(s.blockedReason === 'BUDGET_EXCEEDED' && s.budgetReason && { budgetReason: s.budgetReason }),
    reason:
      s.blockedReason ?? s.failureReason ?? (s.status === 'awaiting_approval' ? s.launch?.reason : undefined),
    hasDiff: !!s.project && (!!s.mergePending || hasProjectDiff(s.project, s.documents)),
    maxCalls: s.policy?.budgets.maxCalls,
    ...(s.policy?.budgets.maxCost?.currency === 'CNY' && {
      cost: {
        ...costSummary(s.policy.budgets.maxCost.amount, entries, s.reservations),
        awaitingUsage: entries.filter((e) => e.kind !== 'consultation' && e.phase === 'pending_usage').length,
        awaitingBill: entries.filter((e) => e.kind !== 'consultation' && e.phase === 'pending_bill').length,
      },
    }),
  }
}
