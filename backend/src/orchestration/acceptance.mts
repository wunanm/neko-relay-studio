import { createHash } from 'node:crypto'
import type { TargetCheck } from './targetedChecks.mjs'
import { required } from '../required.mts'

import { nodeEntry, projectAdapter } from './adapterCatalog.mts'
import { matchesProjectTests, matchesProjectBuild } from './projectResults.mts'
import { coversViews } from './browserCases.mts'

function reject(code: string, detail: string) {
  throw Object.assign(new Error(`${code}: ${detail}`), { code })
}

export function acceptanceResults(
  ids: string[],
  reports: { id: string; acceptanceIds: string[]; kind: string; status: string }[]
) {
  return ids.map((id) => {
    const relevant = reports.filter((r) => r.acceptanceIds.includes(id))
    const failed = !relevant.length || relevant.some((r) => !['passed', 'received'].includes(r.status))
    const manual = relevant.some((r) => r.kind === 'non_empty_check')
    return {
      id,
      status: failed ? 'failed' : manual ? 'awaiting_human' : 'passed',
      evidenceIds: relevant.map((r) => r.id),
    }
  })
}

interface Script {
  key: string
}
export interface AcceptanceState {
  planning?: { conversationExecution?: boolean; independentReview?: boolean; requestedReviewer?: string }
  reviews?: { subjectHash?: string; passed?: boolean; agentId?: string; invocationId?: string }[]
  planVersion: number
  plan: { acceptanceCriteria: { id: string; required?: boolean }[] }
  acceptance: {
    id: string
    status: string
    waived?: { authorizedBy: string; reason: string; acceptanceDefHash: string; subjectHash: string }
    evidenceIds: string[]
  }[]
  policy: { requiredGates: string[]; approval: { merge: string }; automation?: object }
  documents: Record<string, string>
  project: {
    files?: string[]
    adapter?: object
    live?: { build: Script[]; test: Script[]; api?: Script; web: Script }
    tree?: { fingerprint: string }
    engineering?: boolean
    projectTests?: { hash: string }
    pytest?: { hash: string }
    nativeBase?: { baselineHash: string }
    suite?: { hash: string; cases: { id: string; kind: string }[] }
    baseline: Record<string, string | null>
    test: string
  }
  evidence: {
    id: string
    validity: string
    planVersion: number
    acceptanceDefHash: string
    subject: { scope: string; treeHash: string }
    kind: string
    source: string
    gateId: string
    status: string
    acceptanceIds: string[]
    adapter?: { id: string; mode: string; version: number }
    fingerprint?: string
    checks?: object[]
    reviewInvocationId?: string
    steps?: { phase: string; script: string; status: string }[]
    exitCode?: number | string | null
    outputs?: string[]
    tests?: number
    baselineHash?: string
    collectionHash?: string
    passed?: number
    failures?: number
    discovered?: number
    skipped?: number
    testHash?: string
    cases?: { id: string; status: string }[]
    screenshots?: Parameters<typeof coversViews>[1]
  }[]
}
// A text/config-only change has no JS entry point. Bind each output to
// actual checks on the current tree before allowing a manual merge.
export function targetedOnly({
  planning,
  project,
  policy,
}: Pick<AcceptanceState, 'planning' | 'project' | 'policy'>) {
  return !!(
    planning?.conversationExecution &&
    policy.approval.merge === 'required' &&
    !policy.automation &&
    project?.files?.length &&
    !project.test &&
    !project.live &&
    !project.projectTests &&
    !project.pytest &&
    project.files.every((file) => !nodeEntry.test(file))
  )
}
export function supportedReceipt(file: string, content: string, items: object[]) {
  const kind = /\.vue$/i.test(file)
    ? 'vue'
    : /\.ya?ml$/i.test(file)
      ? 'yaml'
      : /\.py$/i.test(file)
        ? 'python'
        : /\.(?:[cm]?[jt]sx?|json)$/i.test(file)
          ? 'syntax'
          : 'text'
  const digest = createHash('sha256').update(content).digest('hex')
  return items.some((item) => {
    const check = item as Partial<TargetCheck>
    return (
      check.file === file &&
      check.contentHash === digest &&
      check.kind === kind &&
      check.status === 'passed' &&
      check.passed === true
    )
  })
}
function requireTargeted(state: AcceptanceState, current: AcceptanceState['evidence']) {
  const check = current.find((e) => e.source === 'engine' && e.gateId === 'targeted' && e.status === 'passed')
  if (
    !check?.checks?.length ||
    !state.project.files?.every(
      (file) =>
        Object.hasOwn(state.documents, file) &&
        typeof state.documents[file] === 'string' &&
        supportedReceipt(file, state.documents[file], check.checks ?? [])
    )
  )
    reject('GATE_PENDING', 'targeted')
}
function testGate(project: AcceptanceState['project']) {
  return project?.suite?.cases.some((c) => c.kind === 'browser') ? 'browser_test' : 'node_test'
}
function requireIndependentReview(
  state: AcceptanceState,
  current: AcceptanceState['evidence'],
  subjectHash: string | undefined
) {
  if (state.planning?.independentReview) {
    const review = state.reviews?.at(-1)
    if (
      !review?.passed ||
      !review.invocationId ||
      review.subjectHash !== subjectHash ||
      (state.planning.requestedReviewer && state.planning.requestedReviewer !== review.agentId) ||
      !current.some(
        (e) =>
          e.gateId === 'delivery' && e.source === 'engine' && e.reviewInvocationId === review.invocationId
      )
    )
      reject('REVIEW_REQUIRED', 'independent')
  }
}
function enforceConversationEvidence(
  state: AcceptanceState,
  current: AcceptanceState['evidence'],
  subjectHash: string | undefined
) {
  requireIndependentReview(state, current, subjectHash)
  if (
    state.planning?.conversationExecution &&
    state.project?.files?.some((file) => /\.(?:ya?ml|vue|py)$/i.test(file))
  )
    requireTargeted(state, current)
}
// Evidence and authorized waivers come from the engine's current transaction.
export function checkAcceptance(
  state: AcceptanceState,
  { subjectHash, acceptanceDefHash }: { subjectHash?: string; acceptanceDefHash?: string }
) {
  if (!subjectHash || !acceptanceDefHash) reject('MISSING_EVIDENCE', 'integration')
  const current = state.evidence.filter(
    (e) =>
      e.validity === 'valid' &&
      e.planVersion === state.planVersion &&
      e.acceptanceDefHash === acceptanceDefHash &&
      e.subject.scope === 'integrated_tree' &&
      e.subject.treeHash === subjectHash
  )
  enforceConversationEvidence(state, current, subjectHash)
  for (const ac of state.plan.acceptanceCriteria) {
    if (ac.required === false) continue
    const result = state.acceptance.find((item) => item.id === ac.id)
    if (result?.status === 'awaiting_human') {
      const receipt = current.find(
        (e) =>
          e.kind === 'non_empty_check' &&
          e.source === 'engine' &&
          e.gateId === 'delivery' &&
          e.status === 'received' &&
          e.acceptanceIds.includes(ac.id)
      )
      if (
        !state.project &&
        state.policy.approval.merge === 'required' &&
        state.documents?.['result.md']?.trim() &&
        receipt &&
        result.evidenceIds.includes(receipt.id) &&
        result.evidenceIds.every(
          (id) =>
            id === receipt.id ||
            current.some((e) => e.id === id && e.status === 'passed' && e.acceptanceIds.includes(ac.id))
        ) &&
        !current.some((e) => e.gateId === 'delivery' && e !== receipt)
      )
        continue
      reject('ACCEPTANCE_PENDING', ac.id)
    }
    const waiver = result?.waived
    if (
      result?.status === 'waived' &&
      waiver?.authorizedBy &&
      waiver.reason &&
      waiver.acceptanceDefHash === acceptanceDefHash &&
      waiver.subjectHash === subjectHash
    )
      continue
    const supported =
      result?.status === 'passed' &&
      result.evidenceIds.length &&
      result.evidenceIds.every((id) =>
        current.some((e) => e.id === id && e.status === 'passed' && e.acceptanceIds.includes(ac.id))
      )
    if (!supported) reject('ACCEPTANCE_PENDING', ac.id)
  }
  // Old approved tasks have no pinned descriptor. A new plan cannot borrow
  // a build or test receipt from a different language, mode or contract.
  const pinned = state.project?.adapter && projectAdapter(state.project)
  const receipts = pinned
    ? current.filter(
        (e) =>
          e.adapter?.id === pinned.id &&
          e.adapter?.mode === pinned.mode &&
          e.adapter?.version === pinned.version
      )
    : current
  if (state.project?.live) {
    const live = state.project.live
    const run = receipts.find(
      (e) =>
        e.gateId === 'project_scripts' &&
        e.source === 'engine' &&
        e.status === 'passed' &&
        e.fingerprint === state.project.tree?.fingerprint
    )
    const expected: [string, Script][] = [
      ...live.build.map((s): [string, Script] => ['build', s]),
      ...live.test.map((s): [string, Script] => ['test', s]),
      ...(live.api ? [['api', live.api] as [string, Script]] : []),
      ['web', live.web],
    ]
    if (
      !run ||
      !expected.every(([phase, s]) =>
        required(run.steps, 'run.steps').some(
          (step) => step.phase === phase && step.script === s.key && step.status === 'passed'
        )
      )
    )
      reject('GATE_PENDING', 'project_scripts')
  } else if (targetedOnly(state)) {
    requireTargeted(state, current)
  } else if (
    state.project?.engineering &&
    !receipts.some(
      (e) =>
        e.gateId === 'build' &&
        e.source === 'engine' &&
        e.status === 'passed' &&
        e.exitCode === 0 &&
        e.outputs?.length &&
        matchesProjectBuild(state, e)
    )
  )
    reject('GATE_PENDING', 'build')
  const gate = testGate(state.project)
  if (
    (state.policy.automation || pinned?.id === 'python' || state.project?.projectTests) &&
    !receipts.some(
      (e) =>
        e.gateId === gate &&
        e.source === 'engine' &&
        e.kind === 'automated_test' &&
        e.status === 'passed' &&
        required(e.tests, 'e.tests') > 0 &&
        e.exitCode === 0 &&
        (!state.project.pytest ||
          (e.baselineHash === state.project.nativeBase?.baselineHash &&
            e.collectionHash &&
            required(e.passed, 'e.passed') > 0 &&
            !e.failures &&
            e.tests === e.passed &&
            e.discovered === required(e.passed, 'e.passed') + required(e.skipped, 'e.skipped'))) &&
        matchesProjectTests(state.project, e) &&
        e.testHash ===
          (state.project.projectTests?.hash ??
            state.project.pytest?.hash ??
            state.project.suite?.hash ??
            state.project.baseline[state.project.test]) &&
        (!state.project.suite ||
          (e.tests === state.project.suite.cases.length &&
            state.project.suite.cases.every(
              (c, i) =>
                e.cases?.[i]?.id === c.id &&
                e.cases[i].status === 'passed' &&
                coversViews(c, e.screenshots ?? [])
            )))
    )
  ) {
    reject('GATE_PENDING', gate)
  }
  for (const gate of state.policy.requiredGates) {
    const runs = current.filter((e) => e.gateId === gate)
    if (
      !runs.length ||
      runs.some(
        (e) =>
          e.status !== 'passed' ||
          !['engine', 'human'].includes(e.source) ||
          ['static_check', 'static_review'].includes(e.kind) ||
          (e.exitCode != null && e.exitCode !== 0)
      )
    ) {
      reject('GATE_PENDING', gate)
    }
  }
}
