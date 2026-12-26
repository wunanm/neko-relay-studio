import path from 'node:path'
import type { JobRecord, JobState } from '../../contracts.mjs'
import { required } from '../../required.mjs'
import { checkLaunchBudget, firstPlanApproval } from '../desktopLaunch.mjs'
import { verifyDirectories } from '../directoryOps.mjs'
import { documentContext } from '../engine.mjs'
import { requireEnvironment } from '../environment.mjs'
import { checkDiscovery, discoveryAccess } from '../exploration.mjs'
import { checkOperations, checkOpsBase } from '../fileOps.mjs'
import { integratedFiles, verifyContributors } from '../merge.mjs'
import { authorizeNative, verifyNativeProject } from '../native.mjs'
import { planDigest } from '../planner.mjs'
import { applyProject, snapshot } from '../project.mjs'
import { projectTree } from '../projectScripts.mjs'
import { verifyReview } from '../reviewBatches.mjs'
import { checkExtras, includeExtras } from '../reviewedChanges.mjs'
import { fail, hash, text } from '../taskDefinition.mjs'
import { transition } from '../workflow.mjs'
import { loadBaseline } from '../workspace/baseline.mjs'
import type { RunContext, TaskCommand, TransactionEntry } from './services.mjs'

// Baseline, native authorization and environment are bound to one approval transaction.

export function taskApproval(
  services: import('./services.mjs').RouteServices,
  { id, action, actor, input, retryWrite, checkAccess }: TaskCommand,
  transaction: TransactionEntry[]
) {
  const {
    host: { mcp, nativeHome, integrationContext, onWriteback, options },
    session: { get, store },
    project: { environment, checkCheckpoint },
    runtime: { agents },
  } = services
  type ApprovedSources = Awaited<ReturnType<typeof snapshot>> & {
    nativeBase?: Awaited<ReturnType<typeof authorizeNative>>
    tree?: Pick<Awaited<ReturnType<typeof projectTree>>, 'fingerprint' | 'count' | 'bytes'>
  }
  let sources: ApprovedSources | undefined,
    approvedEnvironment: Awaited<ReturnType<typeof environment>> | undefined

  function applyTaskTransition(current: JobRecord, prev: JobState, ctx: RunContext, now: string) {
    if (action === 'pause' && prev.status === 'planning' && prev.planning)
      fail(409, 'INVALID_TRANSITION', '规划中可取消任务')
    function validateApprovalInput() {
      function attachSubject() {
        if (!text(input.subjectHash)) fail(400, 'INVALID_APPROVAL', '缺少集成版本')
        if (!prev.documents && !integrationContext)
          fail(503, 'INTEGRATION_UNAVAILABLE', '集成版本核验尚未接入')
        const { subjectHash, acceptanceDefHash } = prev.documents
          ? documentContext(prev, hash)
          : required(integrationContext, 'integrationContext')(current)
        Object.assign(ctx, { subjectHash, acceptanceDefHash })
      }
      if (input.gate === 'merge') {
        attachSubject()
      } else {
        if (input.gate !== 'plan' || !input.planVersion || !text(input.planHash)) {
          fail(400, 'INVALID_APPROVAL', '计划审批需要版本和哈希')
        }
        if (!prev.plan) fail(409, 'INVALID_TRANSITION', '尚未生成计划')
        if (
          input.decision === 'approve' &&
          prev.planVersion === 1 &&
          prev.launch?.reason === 'BUDGET_EXCEEDED'
        )
          checkLaunchBudget(prev)
        ctx.planHash = planDigest(prev, hash)
      }
    }
    if (action === 'approval') {
      validateApprovalInput()
    }
    const { gate, planVersion, planHash, subjectHash, decision, note, reason } = input
    if ([note, reason].some((v) => v != null && typeof v !== 'string'))
      fail(400, 'INVALID_REQUEST', '说明必须是文本')
    current.orchestration = transition(
      prev,
      { type: action, gate, planVersion, planHash, subjectHash, decision, note, reason },
      ctx
    )
    function recordApprovalDecisions() {
      if (action === 'approval' && decision === 'approve' && prev.project?.reviewedExtras) {
        current.orchestration.decisions.push({
          kind: 'reviewedExtras',
          gate,
          actor,
          at: now,
          planVersion: prev.planVersion,
          files: prev.project.reviewedExtras.map(
            ({ path, hash, kind }: { path: string; hash: string; kind: string }) => ({ path, hash, kind })
          ),
        })
      }
      if (
        action === 'approval' &&
        gate === 'merge' &&
        decision === 'approve' &&
        prev.planning?.batchReview &&
        !retryWrite
      ) {
        current.orchestration.decisions.push({
          kind: 'batchReview',
          subjectHash,
          planVersion: prev.planVersion,
          batches: input.reviewedBatches,
          actor,
          at: now,
        })
      }
    }
    recordApprovalDecisions()

    applyPrepared(current.orchestration)
  }

  function applyPrepared(state: JobState) {
    if (sources) Object.assign(state.project, sources)
    if (approvedEnvironment) state.environment = approvedEnvironment
  }

  async function applyStatePlanningNative(state: JobState, current: JobRecord) {
    if (
      !state.plan.nodes.some(
        (n) => n.writeScope.length && agents.some((a) => a.agentId === state.assignments[n.id] && a.runNative)
      )
    )
      fail(400, 'NATIVE_UNAVAILABLE', '请给 Codex、猫猫或百炼直连大肥鱼分配开发步骤。')
    if (
      (state.project.shared || state.project.fileOps) &&
      state.plan.nodes.some(
        (n) =>
          n.writeScope.length && !agents.some((a) => a.agentId === state.assignments[n.id] && a.runNative)
      )
    )
      fail(400, 'NATIVE_UNAVAILABLE', '同文件协作的全部写入者都需要原生工作区。')
    const source = required(sources, 'sources')
    source.nativeBase = await authorizeNative(nativeHome, current, source, options)
    async function applyStateProjectPytest() {
      const base = await loadBaseline(
        path.join(nativeHome, 'base'),
        required(required(sources, 'sources').nativeBase, 'nativeBase')
      )
      for (const [name, digest] of Object.entries(
        (state.project.pytest ?? state.project.projectTests).hashes
      ))
        if ((base.files[name]?.sha256 ?? null) !== digest)
          fail(409, 'WORKSPACE_CHANGED', '工程清单或测试文件已变化。')
    }
    if (state.project.pytest || state.project.projectTests) {
      await applyStateProjectPytest()
    }
  }

  async function preparePlanApproval(state: JobState, current: JobRecord, submitted = false) {
    function checkDesktopConsent() {
      if (state.planning?.native && actor !== 'desktop')
        fail(403, 'PROJECT_CONSENT', '请在桌面端授权原生工程执行。')
      if (state.project.live && actor !== 'desktop')
        fail(403, 'PROJECT_CONSENT', '请在 Neko 主窗口授权运行项目脚本。')
    }
    checkDesktopConsent()

    async function applyStatePlanningMcp() {
      if (!mcp) fail(409, 'MCP_OFFLINE', 'MCP 服务未连接。')
      await required(mcp, 'mcp').verifyTask(state.planning.mcp)
    }
    if (state.planning?.mcp) {
      await applyStatePlanningMcp()
    }
    if (state.planning?.discovery)
      await checkDiscovery(current.workspacePath, state.planning.discovery, options)
    await verifyDirectories(current.workspacePath, state.project, options)
    if (state.replans?.at(-1)?.reason === 'SCOPE_REVIEW') await checkCheckpoint(current)
    sources = await snapshot(current, options, submitted)
    if (state.planning?.discovery)
      await required(discoveryAccess(nativeHome, state), 'discoveryAccess').verify(sources)
    checkOpsBase(state.project, sources.baseline)
    if (state.project.engineering) {
      approvedEnvironment = await environment(
        current.workspacePath,
        { ...state.project, ...sources },
        state.planning?.native
      )
      requireEnvironment(approvedEnvironment)
    }

    if (state.planning?.native) {
      await applyStatePlanningNative(state, current)
    }
    if (state.project.live) {
      const { fingerprint, count, bytes } = await projectTree(
        current.workspacePath,
        state.project.live,
        options
      )
      sources.tree = { fingerprint, count, bytes }
    }
    function validateRevisionBaseline() {
      if (
        state.project.engineering &&
        !state.project.baseline &&
        state.context?.refs.some(
          (ref) =>
            ref.full &&
            state.project.references.includes(ref.file) &&
            required(sources, 'sources').baseline[ref.file] !== ref.hash
        )
      ) {
        fail(409, 'WORKSPACE_CHANGED', '引用文件已变化，请重新选择并核对内容。')
      }
      if (
        state.replans &&
        state.project.baseline &&
        hash(required(sources, 'sources').baseline) !== hash(state.project.baseline)
      ) {
        fail(409, 'WORKSPACE_CHANGED', '修订后文件又有变化，请核对新版本。')
      }
    }
    validateRevisionBaseline()
  }

  async function applyMergeApproval(state: JobState, current: JobRecord) {
    if (
      state.project.live &&
      (await projectTree(current.workspacePath, state.project.live, options)).fingerprint !==
        state.project.tree.fingerprint
    )
      fail(409, 'WORKSPACE_CHANGED', '项目内容在验收后发生变化，请重新验收。')
    if (state.planning?.native) await verifyNativeProject(nativeHome, current)
    if (state.planning?.discovery)
      await checkDiscovery(current.workspacePath, state.planning.discovery, options)
    function applyStatePlanningBatchReview() {
      if (actor !== 'desktop') fail(403, 'PROJECT_CONSENT', '请在桌面端分批核对文件。')
      verifyReview(state, input)
    }
    if (state.planning?.batchReview && !retryWrite) {
      applyStatePlanningBatchReview()
    }
    if (state.project.fileOps) checkOperations(state.project, state.documents)
    function applyStateProjectShared() {
      verifyContributors(state, hash)
      const final = includeExtras(state, integratedFiles(state, new Set(state.plan.nodes.map((n) => n.id))))
      if (state.mergePending || hash(final) !== state.subjectHash)
        fail(409, 'ORCHESTRATION_CONFLICT', '合并结果与验收版本不符。')
    }
    if (state.project.shared || state.project.fileOps) {
      applyStateProjectShared()
    }
    checkAccess?.()
    await applyProject(current, options, transaction, {
      store,
      actor,
      input,
      retry: retryWrite,
      onWriteback,
    })
  }

  async function approveProject() {
    const current = get(id)
    const state = current.orchestration
    if (!state.project) return
    if (current.updatedAt !== input.expectedUpdatedAt)
      fail(409, 'ORCHESTRATION_CONFLICT', '任务已更新，请刷新')
    // Validate the exact gate before reading or modifying any workspace file.
    const context = {
      ...(state.documents && documentContext(state, hash)),
      planHash: planDigest(state, hash),
      actor,
    }
    transition(state, { ...input, type: 'approval' }, context)
    checkExtras(state, input.reviewedExtras, actor, input.gate === 'plan')
    if (state.project.reviewedExtras && state.planHash !== context.planHash)
      fail(409, 'ORCHESTRATION_CONFLICT', '补充文件授权已变化。')
    function applyStateProjectFileOps() {
      if (actor !== 'desktop' || input.confirmFileOps !== true)
        fail(403, 'FILE_OPERATION_CONSENT', '请在桌面端核对删除和重命名范围。')
      if (state.planHash !== context.planHash) fail(409, 'ORCHESTRATION_CONFLICT', '文件操作授权已变化。')
    }
    if (state.project.fileOps) {
      applyStateProjectFileOps()
    }

    if (input.gate === 'plan') {
      await preparePlanApproval(state, current)
    } else {
      await applyMergeApproval(state, current)
    }
  }

  const firstPlan =
    !id && actor === 'desktop' && input.launch === 'first-plan'
      ? firstPlanApproval({
          store,
          resources: services.host.resources,
          members: services.team.participants,
          async prepareProject(draft) {
            await preparePlanApproval(draft.orchestration, draft, true)
            return applyPrepared
          },
        })
      : undefined
  return { approveProject, applyTaskTransition, checked: () => !!approvedEnvironment, firstPlan }
}
