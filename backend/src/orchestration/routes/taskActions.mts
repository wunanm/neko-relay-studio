import type { JobRecord, JobState, SqlStore } from '../../contracts.mjs'
import { errorInfo } from '../../errorInfo.mjs'
import { required } from '../../required.mjs'
import { requireEnvironment } from '../environment.mjs'
import { selectWinner } from '../graph.mjs'
import { resolveMerge } from '../merge.mjs'
import { verifyNativeProject } from '../native.mjs'
import { projectTree } from '../projectScripts.mjs'
import { acknowledge, restore } from '../recovery.mjs'
import { amendTask, prepareReplan, revise } from '../replan.mjs'
import { resolveScope } from '../scopeReview.mjs'
import { reconcile } from '../settlement.mjs'
import { fail, hash } from '../taskDefinition.mjs'
import { transition } from '../workflow.mjs'
import type { RunContext, TaskCommand } from './services.mjs'

export function taskActions(
  services: import('./services.mjs').RouteServices,
  { id, actor, action, input, scope }: TaskCommand,
  applyTaskTransition: ReturnType<typeof import('./taskApproval.mjs').taskApproval>['applyTaskTransition']
) {
  const {
    host: { nativeHome, options },
    session: { get, store },
    project: { environment, checkCheckpoint },
    team: { withProfiles, reviewAlternates },
    runtime: { agents },
  } = services
  let scopeDecision: Awaited<ReturnType<typeof resolveScope>> | undefined,
    proposal: Awaited<ReturnType<typeof prepareReplan>> | undefined,
    changedDuringRecovery: boolean,
    refreshedTree:
      | Pick<Awaited<ReturnType<typeof projectTree>>, 'fingerprint' | 'count' | 'bytes'>
      | undefined,
    retryBrowser = false,
    localEnvironment: Awaited<ReturnType<typeof environment>> | undefined

  function applyRecovery(current: JobRecord, prev: JobState, now: string) {
    if (
      prev.status === 'blocked' &&
      ['network', 'confirmed', 'busy'].includes(prev.checkpoint?.cause ?? '') &&
      input.decision === 'retry'
    ) {
      current.orchestration = restore(prev, actor, now)
    } else {
      acknowledge(prev, input as Parameters<typeof acknowledge>[1], actor, now)
      current.orchestration =
        prev.status === 'cancelling'
          ? transition(prev, { type: 'cancelProgress' })
          : restore(prev, actor, now)
    }
    // The old stop remains confirmed. Require a new plan before resending anything.
    if (changedDuringRecovery)
      Object.assign(current.orchestration, {
        status: 'blocked',
        blockedReason: 'WORKSPACE_CHANGED',
        checkpoint: undefined,
      })
  }

  function restartTest(prev: JobState, now: string) {
    if (
      !localEnvironment &&
      ((!retryBrowser && !refreshedTree && prev.status !== 'awaiting_test') ||
        !prev.project?.test ||
        hash(prev.documents) !== input.subjectHash)
    ) {
      fail(409, 'ORCHESTRATION_CONFLICT', '候选已更新或不可测试')
    }
    function invalidateTestEvidence() {
      if (refreshedTree || localEnvironment) {
        for (const e of prev.evidence) if (e.validity === 'valid') e.validity = 'superseded'
        if (refreshedTree) required(prev.project, 'prev.project').tree = refreshedTree
        if (localEnvironment) prev.environment = localEnvironment
        prev.testResult = prev.buildResult = prev.projectRun = prev.failureReason = undefined
        prev.localCheckAt = now
      }
    }
    invalidateTestEvidence()

    if (retryBrowser) delete prev.blockedReason
    prev.status = 'testing'
  }

  async function handleTest() {
    const current = get(id)
    const s = current.orchestration
    if (
      actor === 'desktop' &&
      s.status === 'blocked' &&
      s.blockedReason === 'ENGINE_ERROR' &&
      !s.project?.live &&
      s.project?.nativeBase &&
      s.planning?.native &&
      s.planning.browser &&
      s.documents &&
      !s.testResult &&
      s.subjectHash === input.subjectHash &&
      current.updatedAt === input.expectedUpdatedAt &&
      !s.invocations.some((c: { status: string }) =>
        ['unknown', 'running', 'pending', 'cancel_requested'].includes(c.status)
      )
    ) {
      await verifyNativeProject(nativeHome, current)
      retryBrowser = true
    }
    if (s.project?.projectTests || s.project?.pytest) {
      if (actor !== 'desktop') fail(403, 'PROJECT_CONSENT', '请从桌面重新运行验收。')
      const retryable =
        s.status === 'needs_revision' &&
        ['BUILD_UNAVAILABLE', 'TEST_INCOMPLETE', 'PROJECT_INCOMPLETE'].includes(s.failureReason ?? '')
      if (
        (!retryable && s.status !== 'awaiting_merge_approval') ||
        !s.documents ||
        !s.project.nativeBase ||
        current.updatedAt !== input.expectedUpdatedAt ||
        !input.subjectHash ||
        hash(s.documents) !== input.subjectHash ||
        s.subjectHash !== input.subjectHash ||
        s.invocations.some((c: { status: string }) =>
          ['unknown', 'running', 'pending', 'cancel_requested'].includes(c.status)
        )
      )
        fail(409, 'ORCHESTRATION_CONFLICT', '验收版本已变化。')
      await checkCheckpoint(current)
      localEnvironment = await environment(current.workspacePath, s.project, true)
      requireEnvironment(localEnvironment)
    }
    async function refreshTestTree() {
      if (actor !== 'desktop') fail(403, 'PROJECT_CONSENT', '请从桌面重新运行验收。')
      const retryable =
        s.status === 'needs_revision' &&
        ['PROJECT_INCOMPLETE', 'TEST_INCOMPLETE'].includes(s.failureReason ?? '')
      if (
        (!retryable && !['awaiting_merge_approval', 'awaiting_test'].includes(s.status)) ||
        current.updatedAt !== input.expectedUpdatedAt ||
        hash(s.documents) !== input.subjectHash
      )
        fail(409, 'ORCHESTRATION_CONFLICT', '验收版本已变化。')
      await checkCheckpoint(current)
      const { fingerprint, count, bytes } = await projectTree(current.workspacePath, s.project.live, options)
      refreshedTree = { fingerprint, count, bytes }
    }
    if (s.project?.live) {
      await refreshTestTree()
    }
  }

  async function prepareTaskAction() {
    function matchesActionRecoverDecision() {
      return (
        ((action === 'recover' && input.decision !== 'stop') ||
          action === 'resume' ||
          action === 'resolve' ||
          action === 'scope') &&
        !store.hasCommand(scope)
      )
    }
    async function handleRecover() {
      const current = get(id)
      if (current.updatedAt !== input.expectedUpdatedAt)
        fail(409, 'ORCHESTRATION_CONFLICT', '任务已更新，请刷新')
      try {
        await checkCheckpoint(current)
      } catch (error) {
        if (action !== 'recover' || errorInfo(error).code !== 'WORKSPACE_CHANGED') throw error
        changedDuringRecovery = true
      }
    }
    if (matchesActionRecoverDecision()) {
      await handleRecover()
    }
    if (action === 'scope' && !store.hasCommand(scope)) {
      scopeDecision = await resolveScope(
        nativeHome,
        get(id),
        input as TaskCommand['input'] & Parameters<typeof resolveScope>[2],
        hash,
        options,
        new Date().toISOString()
      )
    }

    if (action === 'test' && !store.hasCommand(scope)) {
      await handleTest()
    }
    async function handleReplan() {
      const current = get(id)
      if (current.updatedAt !== input.expectedUpdatedAt)
        fail(409, 'ORCHESTRATION_CONFLICT', '任务已更新，请刷新')
      if (input.reviewer !== undefined && !reviewAlternates(current).includes(input.reviewer))
        fail(403, 'INVALID_REVIEWER', '请选择可用且独立的本群审查成员。')
      proposal = await prepareReplan(current, options, agents, hash, withProfiles, input.reviewer)
    }
    if (action === 'replan' && !store.hasCommand(scope)) {
      await handleReplan()
    }
  }

  function modifyExistingTask(
    current: JobRecord,
    prev: JobState,
    ctx: RunContext,
    now: string,
    db: SqlStore
  ) {
    switch (action) {
      case 'reconcile': {
        const revised = reconcile(prev, input as Parameters<typeof reconcile>[1], db, now)
        if (!revised) return current
        current.orchestration = revised
        break
      }
      case 'amend': {
        current.orchestration = amendTask(current, input as Parameters<typeof amendTask>[1], hash, now, actor)
        break
      }
      case 'replan': {
        current.orchestration = revise(prev, required(proposal, 'proposal'), hash, now)
        break
      }
      case 'recover': {
        applyRecovery(current, prev, now)
        break
      }
      case 'scope': {
        if (!scopeDecision || prev.status !== 'blocked' || prev.blockedReason !== 'SCOPE_REVIEW')
          fail(409, 'SCOPE_REVIEW', '任务状态已更新')
        current.orchestration = scopeDecision
        break
      }
      case 'resolve': {
        current.orchestration = resolveMerge(
          prev,
          input as TaskCommand['input'] & Parameters<typeof resolveMerge>[1],
          now
        )
        break
      }
      case 'select': {
        if (prev.status !== 'awaiting_selection') fail(409, 'INVALID_TRANSITION', '当前不能选择方案')
        current.orchestration = selectWinner(prev, input.nodeId)
        break
      }
      case 'test': {
        restartTest(prev, now)
        break
      }
      default: {
        applyTaskTransition(current, prev, ctx, now)
      }
    }
  }

  return { prepareTaskAction, modifyExistingTask }
}
