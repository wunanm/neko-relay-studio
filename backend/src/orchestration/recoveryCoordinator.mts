import type { StoreHandle, JobRecord } from '../contracts.mjs'
import { errorInfo } from '../errorInfo.mjs'
import { recoverWrite } from './writeback.mjs'
import { restore } from './recovery.mjs'
import { interrupted } from './graph.mjs'

export function createRecoveryCoordinator({
  store,
  pending,
  get,
  options,
  onWriteback,
  route,
  update,
  engine,
  checkCheckpoint,
  isClosed,
  isOnline,
}: {
  store: StoreHandle
  pending: Map<string, string>
  get: (id: string) => JobRecord
  options: object
  onWriteback?: Parameters<typeof recoverWrite>[4]
  route: ReturnType<typeof import('./routes/index.mjs').createRoutes>
  update: import('./engine/services.mjs').EngineServices['update']
  engine: ReturnType<typeof import('./taskRuntime.mjs').createTaskRuntime>['engine']
  checkCheckpoint: (task: JobRecord) => unknown
  isClosed: () => boolean
  isOnline?: () => boolean
}) {
  async function recoverDeliveries() {
    for (const row of store.pendingWrites?.() ?? []) {
      const { id, actor, input } = row
      if (!store.claimWrite(row)) {
        pending.set(id, '另一进程正在写回此项目，请等它结束后重新打开。')
        continue
      }
      try {
        if (!(await recoverWrite(get(id), row, store, options, onWriteback))) continue
        // A permission callback belongs to the original session. A phone
        // approval must be re-authorized after reverting the partial batch.
        if (!['desktop', 'engine', 'local-user'].includes(actor)) {
          store.dropWrite(row)
          continue
        }
        await route('POST', `/api/orchestration/tasks/${id}/approval`, input, actor, undefined, row)
      } catch (e) {
        const outstanding = store.pendingWrites().find((r: { id: string }) => r.id === id)
        if (outstanding?.mode === 'ready' && outstanding.token === row.token) {
          // The rollback finished but baseline, evidence or authority has
          // changed. Leave the task unapproved for normal review/replanning.
          store.dropWrite(outstanding)
        } else if (outstanding) pending.set(id, errorInfo(e).message)
      }
    }
  }
  const wakes = new Map()
  let opened: Promise<void> | undefined

  function open() {
    opened ??= store
      .open()
      .then(async () => {
        await recoverDeliveries()
        for (const row of store.list()) {
          if (row.status === 'reconnecting') schedule(get(row.id))
          if (
            ['planning', 'queued', 'running', 'verifying', 'testing', 'cancelling', 'paused'].includes(
              row.status
            )
          ) {
            const calls = store.flights ? store.flights.take(get(row.id)) : []
            if (calls === null) continue // A live host already monitors the original turn.
            const complete = () =>
              update(row.id, 'recovery', (task: JobRecord, now: string) => {
                if (
                  !['planning', 'queued', 'running', 'verifying', 'testing', 'cancelling', 'paused'].includes(
                    task.orchestration.status
                  )
                )
                  return
                store.terminal?.restore(task)
                const state = task.orchestration
                if (state.status === 'planning' && !state.planning) return
                if (
                  state.status === 'paused' &&
                  !state.invocations.some((c) => ['pending', 'running'].includes(c.status))
                )
                  return
                return interrupted(state, now)
              })
            await engine.finishReceived(get(row.id))
            const current = get(row.id)
            const active = calls.filter((c: { id: string }) =>
              current.orchestration.invocations.some(
                (a: { id: string; status: string }) => a.id === c.id && a.status === 'running'
              )
            )
            if (active.length) engine.rejoin(current, active, complete)
            else complete()
          }
        }
      })
      .catch((e: unknown) => {
        opened = undefined
        throw e
      })
    return opened
  }

  // The database owns the checkpoint. A timer only wakes it and is disposable on shutdown.
  function schedule(task: JobRecord) {
    const { id, orchestration: state } = task
    clearTimeout(wakes.get(id))
    wakes.delete(id)
    if (isClosed() || state.status !== 'reconnecting' || !state.checkpoint) return
    const { cause, retryAt, at } = state.checkpoint
    const offline = () => cause !== 'restart' && isOnline && !isOnline()
    const wake = async () => {
      const active = () => !isClosed() && wakes.get(id) === timer
      if (!active()) return
      const elapsed = Date.now() - Date.parse(state.startedAt ?? at)
      if (offline() && elapsed < state.policy.budgets.maxWallMs) return schedule(task)
      let reason: string
      try {
        if (offline()) reason = 'BUDGET_EXCEEDED'
        else await checkCheckpoint(task)
      } catch (error) {
        reason = String(errorInfo(error).code ?? 'WORKSPACE_CHANGED')
      }
      if (!active()) return
      const resumed = update(id, 'checkpointResume', (current: JobRecord, now: string) => {
        const s = current.orchestration
        if (s.status !== 'reconnecting' || current.updatedAt !== task.updatedAt) return
        return reason
          ? { ...s, status: 'blocked', blockedReason: reason, checkpoint: undefined }
          : restore(s, 'engine', now)
      })
      if (resumed) engine.dispatch(resumed)
    }
    const timer = setTimeout(
      () => wake().catch((e) => console.error('Recovery failed', id, e.code)),
      Math.max(offline() ? 1500 : 0, (retryAt ?? 0) - Date.now())
    )
    wakes.set(id, timer)
  }

  function stop() {
    for (const timer of wakes.values()) clearTimeout(timer)
    wakes.clear()

    return opened
  }

  return { open, schedule, stop }
}
