import { commandNames } from '../../../../packages/protocol/index.mts'
import path from 'node:path'
import type { JobRecord, JobState, SqlStore } from '../../contracts.mjs'
import { required } from '../../required.mts'
import { errorInfo } from '../../errorInfo.mts'
import { collaborationRecords } from '../consultation.mts'
import { changeGrant, fail, hash, publicTask } from '../taskDefinition.mts'
import type { RouteRequest, TransactionEntry } from './services.mjs'
import { taskActions } from './taskActions.mts'
import { taskApproval } from './taskApproval.mts'
import { taskCreation } from './taskCreation.mts'

export function createTaskCommands(services: import('./services.mjs').RouteServices) {
  const {
    host: { env, writeScopes, requiredGates, browser, resources },
    session: { get, pending, store, writing, record, afterWrite, update, publish },
    team: { engine },
  } = services

  return async function commitCommand(request: RouteRequest, id: string, action: string) {
    const { actor, retryWrite, checkAccess } = request

    const { ensureWorkspace, workspaceInput, prepareNewTask, createBoundTask } = taskCreation(services, {
      id,
      actor,
      input: request.read(...commandNames),
      retryWrite,
    })

    await ensureWorkspace()
    const input = workspaceInput()

    const scope = JSON.stringify([
      actor,
      id ?? path.resolve(required(input.workspacePath, 'workspace')),
      action ?? 'create',
      input.idempotencyKey,
    ])
    const digest = hash(input)

    const prepared = await prepareNewTask(scope)

    const transaction: TransactionEntry[] = []
    const command = { id, actor, action, input, read: request.read, scope, retryWrite, checkAccess }
    const { approveProject, applyTaskTransition, checked, firstPlan } = taskApproval(
      services,
      command,
      transaction
    )
    if (prepared && firstPlan) await firstPlan.prepare(prepared)
    const { prepareTaskAction, modifyExistingTask } = taskActions(services, command, applyTaskTransition)

    let task: ReturnType<typeof get>, replay: boolean | undefined

    const approving = id && action === 'approval' && input.decision === 'approve'
    if (id && writing.has(id)) fail(409, 'ORCHESTRATION_CONFLICT', '正在确认交付，请稍后刷新')
    if (approving) writing.add(id)
    async function rollbackCommand() {
      const failures: unknown[] = []
      async function rollbackEntry(entry: { rollback: () => unknown }) {
        try {
          await entry.rollback()
        } catch (error) {
          failures.push(error)
        }
      }
      for (const entry of transaction.reverse()) {
        await rollbackEntry(entry)
      }
      const [failure] = failures
      if (failure) {
        pending.set(id, errorInfo(failure).message)
        throw failure
      }
    }
    try {
      // Reject stale commands before hydration or permission-sensitive I/O.
      // The write transaction still verifies the current task after any awaits.
      function checkRevision() {
        if (!id || store.hasCommand(scope)) return
        const header = store.readHeader(id)
        if (!header) fail(404, 'TASK_NOT_FOUND', '找不到编排任务')
        verifyCurrentTask(header, header.orchestration)
      }
      checkRevision()
      await prepareTaskAction()

      async function checkApproval() {
        if (approving && !store.hasCommand(scope)) {
          await approveProject()
        }
      }
      await checkApproval()

      checkAccess?.()
      function recordWritebackRecovery(current: JobRecord, now: string) {
        if (retryWrite) {
          current.orchestration.decisions ??= []
          current.orchestration.decisions.push({
            kind: 'writebackRecovery',
            at: now,
            subjectHash: input.subjectHash,
            actor: 'engine',
          })
        }
      }
      function verifyCurrentTask(
        current: { updatedAt?: string },
        prev: Partial<Pick<JobState, 'planVersion'>>
      ) {
        if (
          id &&
          (current.updatedAt !== input.expectedUpdatedAt ||
            (action === 'resume' &&
              input.planVersion !== undefined &&
              input.planVersion !== prev.planVersion))
        ) {
          fail(409, 'ORCHESTRATION_CONFLICT', '任务已更新，请刷新')
        }
      }

      const result = store.commit(scope, digest, (db: SqlStore) => {
        let current = id ? get(id) : undefined
        const prev = current?.orchestration
        if (current && prev) verifyCurrentTask(current, prev)

        const now = new Date(
          Math.max(Date.now(), current ? Date.parse(current.updatedAt) + 1 : 0)
        ).toISOString()
        const ctx = {
          env,
          actor,
          now,
          writeScopes,
          requiredGates,
          browser: !!browser,
          allowedKinds: resources?.allowedKinds ?? [],
        }

        if (!id || !current || !prev) {
          current = createBoundTask(ctx)
          if (firstPlan) current.orchestration = firstPlan.approve(current, now, db)
        } else if (action.startsWith('grants')) {
          changeGrant(current, action, request.read('grants', 'revoke'), ctx, resources, db)
        } else {
          const modifyExistingTaskResult = modifyExistingTask(current, prev, ctx, now, db)
          if (modifyExistingTaskResult) return modifyExistingTaskResult
        }
        for (const entry of transaction) entry.commit?.(db)
        recordWritebackRecovery(current, now)

        return record(current, action ?? 'create', actor, now)
      })
      if (!result.task) fail(409, 'ORCHESTRATION_CONFLICT', '任务已更新，请刷新')
      task = result.task
      replay = result.replay
    } catch (e) {
      await rollbackCommand()
      throw e
    } finally {
      function applyApproving() {
        writing.delete(id)
        const waiting = afterWrite.get(id) ?? []
        afterWrite.delete(id)
        for (const { kind, step } of waiting) update(id, kind, step)
        if (waiting.length && task) task = get(id)
      }
      if (approving) {
        applyApproving()
      }
    }
    for (const entry of transaction) {
      try {
        await entry.cleanup()
      } catch (error) {
        console.warn('写回临时文件清理失败', errorInfo(error).code)
      }
    }
    if (!replay) {
      publish(task)
      if (action !== 'reconcile') engine.dispatch(task, checked(), firstPlan)
    }
    return {
      status: id ? 200 : 201,
      body: {
        task: { ...publicTask(task), collaborationRecords: collaborationRecords(task.orchestration) },
      },
    }
  }
}
