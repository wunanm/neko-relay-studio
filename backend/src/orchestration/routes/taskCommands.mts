import path from 'node:path'
import { commandNames } from '../../../../packages/protocol/index.mts'
import type { JobRecord, JobState, SqlStore } from '../../contracts.mjs'
import { errorInfo } from '../../errorInfo.mts'
import { required } from '../../required.mts'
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
    if (prepared && firstPlan)
      await firstPlan.prepare(
        prepared,
        input.channelId
          ? Object.freeze({
              channelId: input.channelId,
              channelRevision: input.channelRevision,
              binding: input.conversation?.binding,
            })
          : undefined
      )
    const { prepareTaskAction, modifyExistingTask } = taskActions(services, command, applyTaskTransition)

    let task: ReturnType<typeof get>, replay: boolean | undefined

    let ownsWrite = false
    function checkWriter() {
      if (!id) return
      if (pending.has(id)) fail(409, 'WRITEBACK_PENDING', required(pending.get(id), 'pending'))
      if (!ownsWrite && writing.has(id)) fail(409, 'ORCHESTRATION_CONFLICT', '正在确认交付，请稍后刷新')
    }
    checkWriter()
    function releaseWriter() {
      if (!ownsWrite) return
      writing.delete(id)
      const waiting = afterWrite.get(id) ?? []
      afterWrite.delete(id)
      if (task && !replay) {
        for (const { kind, step } of waiting) update(id, kind, step)
        if (waiting.length) task = get(id)
        return
      }
      // The callback observed an uncommitted write. Keep only audit metadata,
      // even when restoring the original workspace succeeded.
      for (const { kind } of waiting) {
        try {
          store.defer(id, kind, pending.get(id) ?? '本次审批未写入新的任务版本')
        } catch (error) {
          console.warn('记录延迟事件失败', errorInfo(error).code)
        }
      }
    }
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
        // A stale request or an idempotent replay must never capture a live
        // engine's updates. The transition still checks all approval evidence.
        if (action === 'approval' && input.decision === 'approve') {
          const expected = input.gate === 'plan' ? 'awaiting_approval' : 'awaiting_merge_approval'
          if (header.orchestration.status !== expected)
            fail(409, 'INVALID_TRANSITION', '任务当前不在此审批阶段')
          writing.add(id)
          ownsWrite = true
        }
      }
      checkRevision()
      await prepareTaskAction()

      async function checkApproval() {
        if (ownsWrite && !store.hasCommand(scope)) {
          await approveProject()
        }
      }
      await checkApproval()

      checkAccess?.()
      // Another command may have entered approval or failed rollback during preparation.
      checkWriter()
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
          function grantPlanningBudget(job: JobRecord) {
            const s = job.orchestration
            // A paid L0 plan has no planning invocation. Pin its existing desktop
            // consent while waiting for separate companion-test approval.
            const waitsForTests =
              s.status === 'awaiting_approval' && (s.planning?.runCompanion || s.planning?.projectTypes)
            if (
              s.planning?.conversationExecution &&
              (s.status === 'planning' || waitsForTests) &&
              s.launch?.billing?.length
            ) {
              const { maxCalls, maxWallMs } = s.policy.budgets
              for (const item of s.launch.billing) {
                changeGrant(
                  job,
                  'grants',
                  {
                    kind: 'unknown_quota',
                    providerId: item.providerId,
                    connection: item.connection,
                    resourceKeys: [item.modelId],
                    reason: '会话已授权本次规划与执行的共同预算',
                    limits: { maxCalls, maxWallMs },
                    expiresAt: new Date(Date.parse(now) + maxWallMs).toISOString(),
                  },
                  { ...ctx, actor: 'desktop-launch' },
                  resources,
                  db
                )
              }
              s.launch.grantDigest = hash(s.grants)
            }
          }
          grantPlanningBudget(current)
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
      releaseWriter()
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
