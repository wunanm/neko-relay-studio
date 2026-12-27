import type { Services } from './services.mjs'
import { required } from '../../required.mts'
import type { StepSpec, JobState, JobRecord } from '../../contracts.mjs'
import type { SqlStore } from '../../contracts.mjs'
import { pendingGitMerges } from '../merge.mts'
import { mergeCandidateTrees } from '../workspace/gitMerge.mts'
import { runAcceptance } from '../projectAdapters.mts'
import { visualNode, prepareComparison } from '../visualComparison.mts'
import { planDigest, isPlanning } from '../planner.mts'
import { assignedTo } from '../scheduler.mts'
import { readyNodes } from '../graph.mts'
import { checkBaseline } from '../project.mts'
import { repair, testOwners } from '../repair.mts'
import { randomUUID } from 'node:crypto'
import { verifyDelivery } from '../verification.mts'
import { transition } from '../workflow.mts'
import { documentContext, reviewTargets } from './review.mts'

export function createVerificationFlow({
  hash,
  checks,
  waitOffline,
  plan,
  environment,
  projectRuns,
  lifecycle,
  update,
  deliver,
  nativeHome,
  fileOptions,
  browser,
  pythonExecutable,
  pythonWheels,
  saveImages,
  read,
  readMembers = read,
  prepareSeats,
  participants,
  wave,
  markStarted,
  runSlot,
  progress,
}: Services<
  | 'hash'
  | 'checks'
  | 'waitOffline'
  | 'plan'
  | 'environment'
  | 'projectRuns'
  | 'lifecycle'
  | 'update'
  | 'deliver'
  | 'nativeHome'
  | 'fileOptions'
  | 'browser'
  | 'pythonExecutable'
  | 'pythonWheels'
  | 'saveImages'
  | 'read'
  | 'readMembers'
  | 'prepareSeats'
  | 'participants'
  | 'wave'
  | 'markStarted'
  | 'runSlot'
  | 'progress'
>) {
  function failedPrecheck(state: JobState, now: string, task: JobRecord) {
    const ctx = documentContext(state, hash)
    const attemptId = reviewTargets(state)[0]
    const nodeId = state.attempts.find((a) => a.id === attemptId)?.nodeId
    const report = {
      ...required(state.testResult, 'failed precheck'),
      id: randomUUID(),
      kind: 'automated_test',
      gateId: 'node_test',
      validity: 'valid',
      source: 'engine',
      planVersion: state.planVersion,
      nodeId,
      attemptId,
      acceptanceIds: state.plan.acceptanceCriteria.map((a: { id: string }) => a.id),
      acceptanceDefHash: ctx.acceptanceDefHash,
      subject: { scope: 'integrated_tree', treeHash: ctx.subjectHash },
      startedAt: now,
      endedAt: now,
    }
    state.evidence.push(report)
    const running = { ...state, status: 'running' }
    if (!report.failure) return transition(running, { type: 'requestRevision', reason: 'TEST_INCOMPLETE' })
    return repair(
      running,
      'node_test',
      testOwners(state, report.failure.paths),
      report.failure.summary,
      now,
      () => participants(task)
    )
  }

  const verify = (task: JobRecord, now: string) =>
    verifyDelivery(task, now, {
      hash,
      checks,
      documentContext,
      reviewTargets,
      repair: (state, reason, ids, feedback, at) =>
        repair(state, reason, ids, feedback, at, () => participants(task)),
    })

  async function execute(
    id: string,
    controller: AbortController,
    state: JobState,
    workspacePath: string,
    checked: boolean,
    firstPlan?: import('../desktopLaunch.mts').FirstPlan
  ) {
    let checkedRevision: string | undefined
    async function finishPlanning() {
      if (waitOffline(id, state)) return false
      await plan(id, controller, state, firstPlan)
      if (!firstPlan || lifecycle.closed || controller.signal.aborted) return false
      state = read(id).orchestration
      checked = state.status === 'queued' && !!state.launch?.startedAt
      return checked
    }
    if (isPlanning(state) && !(await finishPlanning())) return
    async function refreshEnvironment() {
      const probe = environment(workspacePath, state.project, state.planning?.native, controller.signal)
      projectRuns.add(probe)
      let report: Awaited<ReturnType<typeof import('../environment.mts').checkEnvironment>>
      try {
        report = await probe
      } finally {
        projectRuns.delete(probe)
      }
      if (lifecycle.closed || controller.signal.aborted) return
      const current = update(id, 'environmentCheck', ({ orchestration: s }: { orchestration: JobState }) => {
        if (s.status !== state.status || s.planHash !== state.planHash || s.planVersion !== state.planVersion)
          return
        const next = { ...s, environment: report }
        return report.status === 'blocked' ? transition(next, { type: 'pause' }) : next
      })
      if (!current || current.orchestration.status === 'paused') return
      state = current.orchestration
      return true
    }
    async function verifyAndDeliver() {
      const checked = update(id, 'verification', verify)
      if (!checked) return
      state = checked.orchestration
      if (
        state.status === 'awaiting_merge_approval' &&
        state.policy.automation?.autoDeliver &&
        !state.testResult?.coveragePending?.length
      ) {
        await deliver(checked)
      }
      if (state.status !== 'running' && !isPlanning(state)) return
      return true
    }
    async function runProjectChecks() {
      const subject = state.subjectHash
      const activeSubject = (s: JobState) =>
        s.status === 'testing' &&
        s.planVersion === state.planVersion &&
        s.planHash === state.planHash &&
        s.subjectHash === subject &&
        hash(s.documents) === subject
      const root = update(id, 'projectStart', ({ orchestration: s }: { orchestration: JobState }) => {
        if (activeSubject(s)) return s
      })?.workspacePath
      if (!root) return
      const job = runAcceptance({
        root,
        nativeHome,
        options: fileOptions,
        state,
        browser,
        pythonExecutable,
        pythonWheels,
        signal: controller.signal,
        progress: (run) => {
          if (!lifecycle.closed && !controller.signal.aborted)
            update(id, 'projectStage', ({ orchestration: s }: { orchestration: JobState }) => {
              if (activeSubject(s)) return { ...s, projectRun: run }
            })
        },
      })
      projectRuns.add(job)
      let reports: Awaited<typeof job>
      try {
        reports = await job
      } finally {
        projectRuns.delete(job)
      }
      const { build, result, images, projectRun } = reports
      if (lifecycle.closed || controller.signal.aborted) return
      const tested = update(id, 'tested', (current: JobRecord, now: string) => {
        const active = current.orchestration
        if (!activeSubject(active)) return
        if (images?.size) saveImages(id, images)
        active.projectRun = projectRun
        active.buildResult = build
        active.testResult = result
        if (
          active.workflow === 'independent_review' &&
          active.plan.nodes.some(
            (node) => node.role === 'reviewer' && active.nodeStates[node.id].status === 'pending'
          )
        ) {
          // Never enter verification before a valid independent verdict.
          if (result?.status === 'passed') return { ...active, status: 'running' }
          if (result?.status !== 'failed') {
            return transition(
              { ...active, status: 'running' },
              { type: 'requestRevision', reason: 'TEST_INCOMPLETE' }
            )
          }
          return failedPrecheck(active, now, current)
        }
        prepareComparison(active)
        if (visualNode(active)) return { ...active, status: 'running' }
        return transition({ ...active, status: 'running' }, { type: 'verify' })
      })
      if (!tested) return
      state = tested.orchestration
      return true
    }
    async function validateRevision() {
      // Compare once per automatic revision. Never adopt changed files during a retry.
      const latest = state.revisionHistory?.at(-1)
      if (
        latest &&
        latest.kind !== 'planning' &&
        latest.planVersion === state.planVersion &&
        latest.at !== checkedRevision &&
        state.project?.baseline
      ) {
        await checkBaseline({ workspacePath, orchestration: state }, fileOptions)
        checkedRevision = latest.at
      }
      // Approval just checked the first wave. Recheck on a later wave or
      // restored dispatch before preparing members or reserving any calls.
      if (
        !checked &&
        state.project?.engineering &&
        ['queued', 'running'].includes(state.status) &&
        readyNodes(state).length
      ) {
        if (!(await refreshEnvironment())) return
      }
      return true
    }
    async function runReadyWave() {
      const ids = state.plan.nodes
        .filter((n) => state.nodeStates[n.id].status === 'pending')
        .map((n: StepSpec) => assignedTo(state, n) ?? state.selection.candidates?.[0])
      if (visualNode(state)) ids.push(required(state.testResult?.visual, 'visual').agentId)
      else ids.push(...Object.values(state.standby ?? {}).flat())
      const selectedTask = readMembers(id)
      if (selectedTask.channelSeats) await prepareSeats?.(selectedTask.channelSeats)
      const pool = await Promise.all(
        participants(selectedTask)
          .filter((a) => ids.includes(a.agentId))
          .map(async (a) => {
            try {
              await a.prepare?.()
              return a
            } catch (error) {
              if (!state.selection.autoHandoff) throw error
              return { ...a, health: { status: 'unavailable', reason: 'RESOURCE_CHECK_FAILED' } }
            }
          })
      )
      if (lifecycle.closed || controller.signal.aborted) return
      const reserved = update(id, 'reserved', (task: JobRecord, now: string, db: SqlStore) =>
        wave(task, now, db, pool)
      )
      if (!reserved) return
      state = reserved.orchestration
      if (['testing', 'verifying'].includes(state.status)) return true
      if (state.status !== 'running') return
      const task = update(id, 'started', markStarted)
      if (task?.orchestration.status !== 'running') return
      const calls = task.orchestration.invocations.filter((i) => i.status === 'running' && !i.parentId)
      const group = new Map<string, AbortController>(
        calls.map((c: { id: string }) => [c.id, new AbortController()])
      )
      const abort = () => {
        for (const c of group.values()) c.abort()
      }
      controller.signal.addEventListener('abort', abort, { once: true })
      try {
        await Promise.all(
          calls.map((call) => runSlot(task, call, required(group.get(call.id), 'controller'), group))
        )
      } finally {
        controller.signal.removeEventListener('abort', abort)
      }
      if (lifecycle.closed || controller.signal.aborted) return
      const prepared = state.project?.shared?.length
        ? await mergeCandidateTrees(
            workspacePath,
            pendingGitMerges(read(id).orchestration),
            controller.signal
          )
        : []
      if (lifecycle.closed || controller.signal.aborted) return
      const next = update(id, 'progress', (t: JobRecord, now: string) => {
        const current = t.orchestration
        if (current.status !== 'running') return
        if (prepared.length) {
          const eligible = new Set(pendingGitMerges(current).map((row) => row.key))
          const additions = prepared.filter((item: { key: string }) => eligible.has(item.key))
          const touched = new Set(additions.map((item: { file: string }) => item.file))
          current.gitMerges = [
            ...(current.gitMerges ?? []).filter((item: { file: string }) => !touched.has(item.file)),
            ...additions,
          ]
        }
        return progress(current, now)
      })
      if (!next || !['running', 'verifying', 'testing', 'planning'].includes(next.orchestration.status))
        return
      state = next.orchestration
      return true
    }
    function resumeLocalRetest() {
      const next = update(id, 'retest', ({ orchestration: s }: { orchestration: JobState }, now: string) => {
        if (s.status !== 'queued') return
        if (Date.parse(now) - Date.parse(s.startedAt ?? '') >= s.policy.budgets.maxWallMs) {
          return { ...s, status: 'blocked', blockedReason: 'BUDGET_EXCEEDED' }
        }
        return progress(transition(s, { type: 'start' }, { planHash: planDigest(s, hash) }), now)
      })
      if (!next || !['testing', 'verifying'].includes(next.orchestration.status)) return
      state = next.orchestration
      return true
    }
    async function replanAfterFailure() {
      const current = read(id).orchestration
      if (
        isPlanning(current) &&
        current.recoveryPlan &&
        !lifecycle.closed &&
        !controller.signal.aborted &&
        !waitOffline(id, current)
      )
        await plan(id, controller, current)
    }
    async function finishChecks() {
      if (state.status === 'testing' && !(await runProjectChecks())) return false
      if (state.status === 'verifying' && !(await verifyAndDeliver())) return false
      return true
    }
    while (!lifecycle.closed && !controller.signal.aborted) {
      if (!(await finishChecks())) return
      if (isPlanning(state)) return replanAfterFailure()

      // A revised local test does not need a provider or a new invocation.
      if (state.status === 'queued' && state.replans?.at(-1)?.rerun?.length === 0) {
        if (!resumeLocalRetest()) return

        continue
      }
      if (waitOffline(id, state)) return
      if (!(await validateRevision())) return

      checked = false
      if (!(await runReadyWave())) return replanAfterFailure()
      if (isPlanning(state)) return replanAfterFailure()
    }
  }

  return execute
}
