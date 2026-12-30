import type { JobRecord } from '../contracts.mjs'
import { errorInfo } from '../errorInfo.mts'
import { required } from '../required.mts'
import { createGrantChecks } from './engine/grantChecks.mts'
import { createRepairFlow } from './engine/repairFlow.mts'
import { createReservation } from './engine/reservation.mts'
import type { EngineServices } from './engine/services.mjs'
import { createTurnExecutor } from './engine/turnExecutor.mts'
import { createVerificationFlow } from './engine/verificationFlow.mts'
import { createWaveScheduler } from './engine/waveScheduler.mts'
import { nativeBuildAccess } from './exploration.mts'
import { integrationMeter } from './integration.mts'
import { isPlanning } from './planner.mts'
import { checkCandidate } from './project.mts'
import { planningPool } from './scheduler.mts'

export { reviewPlan, singlePlan } from './engine/plans.mts'
export { documentContext } from './engine/review.mts'

export function createEngine({
  agents,
  participants = (_task: unknown) => agents,
  prepareSeats = undefined,
  flights,
  independent,
  environment,
  mcp,
  pythonExecutable,
  pythonWheels,
  fileOptions,
  imagesFor,
  skillsFor,
  checks,
  resources,
  update,
  hash,
  deliver,
  browser,
  saveImages,
  readImage,
  isOnline,
  withProfiles = (agents) => agents,
  originFor = (_agent: unknown) => 'simulation',
  learningStamp,
  suggestLesson = undefined,
  onSummary,
  onTerminal,
  nativeHome,
  read,
  readMembers = read,
  env = process.env,
}: Omit<EngineServices, 'participants' | 'originFor' | 'withProfiles' | 'env'> &
  Partial<Pick<EngineServices, 'participants' | 'originFor' | 'withProfiles' | 'env'>>) {
  const jobs = new Map()
  const running = new Set()
  function launch(work: () => Promise<unknown> | boolean) {
    const done = new Promise((resolve) => setImmediate(resolve, undefined)).then(work)
    running.add(done)
    done.then(
      () => running.delete(done),
      (err) => {
        running.delete(done)
        if (!lifecycle.closed) console.error('后台任务失败', err?.code)
      }
    )
  }
  const projectRuns = new Set<Promise<unknown>>()
  const localCliCalls = new Map()
  const lifecycle = { closed: false }

  const { verifiedGrants, markStarted } = createGrantChecks({ resources, hash, participants })
  const reserve = createReservation({
    participants,
    suggestLesson,
    originFor,
    checks,
    verifiedGrants,
    hash,
    learningStamp,
  })
  const { settle, progress } = createRepairFlow({ withProfiles, agents, hash })
  const invoke = createTurnExecutor({
    localCliCalls,
    participants,
    lifecycle,
    onSummary,
    update,
    flights,
    onTerminal,
    env,
    hash,
    reserve,
    read,
    mcp,
    imagesFor,
    skillsFor,
    independent,
    nativeHome,
    fileOptions,
    pythonExecutable,
    pythonWheels,
    readImage,
    settle,
  })
  const { wave, runSlot, plan, waitOffline } = createWaveScheduler({
    hash,
    progress,
    withProfiles,
    reserve,
    lifecycle,
    invoke,
    agents,
    isOnline,
    update,
    markStarted,
    participants,
    readMembers,
  })
  const execute = createVerificationFlow({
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
    readMembers,
    prepareSeats,
    participants,
    wave,
    markStarted,
    runSlot,
    progress,
  })

  return {
    rejoin(task: JobRecord, calls: import('../contracts.mjs').RecordedCall[], complete: () => void) {
      const { id, orchestration: s } = task
      const ctl = new AbortController()
      const group = new Map<string, AbortController>(calls.map((c) => [c.id, new AbortController()]))
      jobs.set(id, ctl)
      ctl.signal.addEventListener(
        'abort',
        () => {
          for (const c of group.values()) c.abort()
        },
        { once: true }
      )
      if (s.status === 'cancelling') ctl.abort()
      launch(async () => {
        try {
          if (lifecycle.closed) return
          update(id, 'flightReattached', ({ orchestration: current }: JobRecord, now: string) => {
            for (const c of calls)
              current.decisions.push({
                kind: 'flightReattached',
                invocationId: c.id,
                nodeId: c.nodeId,
                at: now,
              })
            return current
          })
          const pool =
            !ctl.signal.aborted && isPlanning(s) ? await planningPool(s, agents, ctl.signal) : undefined
          if (lifecycle.closed) return
          // Reconcile before advancing. wave() starts the next phase after
          // baseline verification. Advancing here would mark a brand-new test
          // as if it had already been running when the previous host died.
          await Promise.allSettled(
            calls.map((c) => invoke(task, c, required(group.get(c.id), 'controller'), group, pool, true))
          )
        } catch (err) {
          if (!lifecycle.closed) console.error('Unable to recover invocation', id, errorInfo(err).code)
        } finally {
          jobs.delete(id)
          if (!lifecycle.closed) complete()
        }
      })
    },
    async finishReceived(task: JobRecord) {
      const s = task.orchestration
      if (!s.project?.nativeBase || !['running', 'paused'].includes(s.status) || !s.localReceipts) return
      for (const call of s.invocations.filter((c) => c.status === 'running')) {
        const receipt = s.localReceipts[call.id],
          data = receipt?.data
        if (
          !data ||
          data.callId !== call.id ||
          data.attemptId !== call.attemptId ||
          data.planHash !== s.planHash ||
          data.checkpointId !== call.native?.checkpointId ||
          !data.checkpointId ||
          receipt.digest !== hash(data) ||
          s.nodeStates[call.nodeId]?.currentAttemptId !== call.attemptId ||
          data.result?.status !== 'succeeded' ||
          call.kind !== 'execution' ||
          call.effectivePermissions.exec !== 'native'
        )
          continue
        const node = required(
          s.plan.nodes.find((n) => n.id === call.nodeId),
          '执行步骤'
        )
        let result = data.result
        if (result.draft) {
          if (
            !result.continueTools ||
            !Array.isArray(result.history) ||
            result.history.at(-1)?.role !== 'tool' ||
            !required(call.native, 'call.native').threadId ||
            result.draft.turns !== (s.workspaces?.[node.id]?.turns ?? 0) + 1
          )
            continue
        } else {
          if (!result.nativeFiles) continue
          try {
            result = await checkCandidate(
              node,
              result,
              result.nativeFiles,
              task,
              undefined,
              pythonExecutable,
              {
                protectedPaths: fileOptions.protectedPaths,
                local: nativeBuildAccess(nativeHome, task.orchestration),
              }
            )
          } catch {
            continue
          }
        }
        if (lifecycle.closed) return
        update(task.id, 'nativeValidatedAfterRestart', (current: JobRecord, now: string) => {
          const active = current.orchestration.invocations.find((c) => c.id === call.id)
          if (
            active?.status !== 'running' ||
            current.orchestration.localReceipts?.[call.id]?.digest !== receipt.digest
          )
            return
          const next = required(settle(current, now, call.id, result), 'next')
          if (node.duty === 'integrator')
            active.integrationBudget = integrationMeter(next, node, call.id, active.usage)
          if (data.promptBytes)
            Object.assign(active, {
              promptBytes: data.promptBytes,
              contextBytesSaved: data.contextBytesSaved,
              ...(data.contextPreset && { contextPreset: data.contextPreset }),
            })
          next.decisions.push({
            kind: result.draft ? 'toolContinuation' : 'localValidation',
            nodeId: node.id,
            invocationId: call.id,
            at: now,
          })
          return next
        })
      }
    },
    dispatch(task: JobRecord, checked = false, firstPlan?: import('./desktopLaunch.mts').FirstPlan) {
      const { id, orchestration: state } = task
      if (lifecycle.closed || (!state.plan && !state.planning)) return
      if (['cancelling', 'cancelled'].includes(state.status)) {
        if (state.status === 'cancelling')
          for (const c of localCliCalls.values()) if (c.id === id) c.cancelling = true
        return jobs.get(id)?.abort()
      }
      if (
        jobs.has(id) ||
        (!isPlanning(state) && !['queued', 'running', 'verifying', 'testing'].includes(state.status))
      )
        return
      const controller = new AbortController()
      jobs.set(id, controller)
      launch(() => {
        if (lifecycle.closed) return jobs.delete(id)
        return execute(id, controller, state, task.workspacePath, checked, firstPlan)
          .catch((error) => {
            if (lifecycle.closed || controller.signal.aborted) return
            console.error('Agent execution failed', id, error.code)
            update(id, 'executionError', (task: JobRecord) => ({
              ...task.orchestration,
              status: 'blocked',
              blockedReason: error.code ?? 'ENGINE_ERROR',
            }))
          })
          .finally(() => jobs.delete(id))
      })
    },
    idle: () => Promise.allSettled([...projectRuns]),
    close() {
      lifecycle.closed = true
      for (const job of jobs.values()) job.abort()
      // A local snapshot has no detached receiver. Give an explicit cancel
      // a chance to persist its exit receipt before SQLite closes.
      const pending = [...localCliCalls.values()].filter((c) => c.cancelling).map((c) => c.work)
      pending.push(...running)
      if (!pending.length) return
      let timer: NodeJS.Timeout
      const deadline = new Promise((resolve) => {
        timer = setTimeout(resolve, 3000)
      })
      return Promise.race([Promise.allSettled(pending), deadline]).finally(() => {
        clearTimeout(timer)
        localCliCalls.clear()
      })
    },
  }
}
