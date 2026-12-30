import { createHash } from 'node:crypto'
import type { JobRecord, TurnResult } from '../contracts.mjs'
import type { TargetCheck } from './targetedChecks.mts'

type Candidate = NonNullable<TurnResult['files']>
type Authorization = { subject: string; file: string; testHash: string; reviewHash: string }
type Receipt = Authorization & {
  receiptHash: string
  status: 'passed' | 'failed' | 'unavailable'
  tests: number
  passedTests: number
  skipped: number
  todo: number
}
// A trusted local host can ask for a separate review after a candidate exists.
// Never take this capability, a test command, or a pass flag from a task or RPC.
// The host has to verify the frozen dependency set before each isolated run.
export type LocalReview = {
  authorize: (
    request: { subject: string; task: JobRecord; files: Candidate },
    signal?: AbortSignal
  ) => Promise<Authorization | undefined>
  execute: (approval: Readonly<Authorization>, signal?: AbortSignal) => Promise<Receipt>
}

const valid = (value: string) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
function bind(task: JobRecord, files: Candidate) {
  const s = task.orchestration
  const p = s.project
  if (
    !s.planning?.conversationExecution ||
    !s.planning.native ||
    !valid(s.planHash) ||
    !p?.workspaceIdentity ||
    !valid(p.nativeBase?.baselineHash ?? '') ||
    s.approvals?.findLast(
      (a) => a.gate === 'plan' && a.planVersion === s.planVersion && a.planHash === s.planHash
    )?.status !== 'approved'
  )
    return
  const names = Object.keys(files).sort()
  if (!names.length || names.some((f) => !p.files.includes(f) || typeof files[f] !== 'string')) return
  return createHash('sha256')
    .update(
      JSON.stringify([
        task.id,
        task.command,
        s.planVersion,
        s.planHash,
        p.workspaceIdentity,
        p.nativeBase.baselineHash,
        names.map((f) => [f, p.baseline[f], files[f]]),
      ])
    )
    .digest('hex')
}
export async function reviewedCheck(
  task: JobRecord,
  files: Candidate,
  host: LocalReview,
  signal?: AbortSignal
): Promise<TargetCheck> {
  const subject = bind(task, files)
  const base = { kind: 'companion' as const, file: Object.keys(files)[0] ?? '', passed: false }
  const refused = {
    ...base,
    status: 'unavailable' as const,
    detail: '草稿或测试授权无效，请重新审阅后再检查。',
  }
  if (!subject || signal?.aborted) return refused
  const decision = await host.authorize({ subject, task: structuredClone(task), files: { ...files } }, signal)
  if (
    !decision ||
    decision.subject !== subject ||
    !valid(decision.testHash) ||
    !valid(decision.reviewHash) ||
    !Object.hasOwn(files, decision.file) ||
    bind(task, files) !== subject ||
    signal?.aborted
  )
    return refused
  const approval = Object.freeze({ ...decision })
  const result = await host.execute(approval, signal)
  if (
    signal?.aborted ||
    bind(task, files) !== subject ||
    result.subject !== subject ||
    result.file !== approval.file ||
    result.testHash !== approval.testHash ||
    result.reviewHash !== approval.reviewHash ||
    !valid(result.receiptHash) ||
    ![result.tests, result.passedTests, result.skipped, result.todo].every(
      (x) => Number.isSafeInteger(x) && x >= 0
    ) ||
    result.tests < 1 ||
    result.passedTests + result.skipped + result.todo > result.tests ||
    !['passed', 'failed'].includes(result.status)
  )
    return refused
  const ok = result.status === 'passed' && result.passedTests === result.tests
  return {
    ...base,
    file: approval.file,
    passed: ok,
    status: ok ? 'passed' : 'failed',
    tests: result.tests,
    passedTests: result.passedTests,
    skipped: result.skipped,
    todo: result.todo,
    detail: ok
      ? '已在隔离副本运行本次审阅的测试。'
      : '隔离测试未全部通过。核对原有行为、边界条件和实际输出，保留有效断言。',
    reviewHash: approval.reviewHash,
    testHash: approval.testHash,
    receiptHash: result.receiptHash,
  }
}

export type StaticReview = (
  request: {
    subject: string
    taskId: string
    workspacePath?: string
    baselineHash: string
    planHash: string
    planVersion: number
    files: string[]
  },
  signal?: AbortSignal
) => Promise<string | undefined>

export async function authorizeStatic(
  task: JobRecord,
  files: Candidate,
  review: StaticReview,
  signal?: AbortSignal
) {
  const subject = bind(task, files)
  if (!subject || !task.orchestration.project.nativeBase || signal?.aborted) return false
  const s = task.orchestration
  const accepted = await review(
    {
      subject,
      taskId: task.id,
      workspacePath: task.workspacePath,
      baselineHash: task.orchestration.project.nativeBase.baselineHash,
      planHash: s.planHash,
      planVersion: s.planVersion,
      files: Object.keys(files).sort(),
    },
    signal
  )
  return !signal?.aborted && subject === accepted && subject === bind(task, files)
}

export async function appendReviewedCheck(
  task: JobRecord,
  files: Candidate,
  reports: TargetCheck[],
  host?: LocalReview,
  signal?: AbortSignal
) {
  if (
    !host ||
    !Object.keys(files).length ||
    reports.some((c) => !c.passed && !c.partial && c.status !== 'skipped')
  )
    return
  reports.push(await reviewedCheck(task, files, host, signal))
}
