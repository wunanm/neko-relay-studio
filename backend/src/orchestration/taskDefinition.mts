import { createHash, randomUUID } from 'node:crypto'
import type {
  BillingResources,
  DraftInput,
  JobRecord,
  JobState,
  PlanningSettings,
  ProjectSettings,
  ResourceGrant,
  SqlStore,
} from '../contracts.mjs'
import { required } from '../required.mts'
import { projectTargets, requestedAdapter, usesProjectTests } from './adapterCatalog.mts'
import { reviewPlan, singlePlan } from './engine.mts'
import { requestedOps, retainedPaths } from './fileOps.mts'
import { planDigest } from './planner.mts'
import { names, projectPlan } from './project.mts'
import { reviewSettings } from './reviewBatches.mts'
import { subtaskGrant } from './taskOperations.mts'
import { teamSettings } from './team.mts'
import { transition } from './workflow.mts'

const text = (s: unknown): s is string => typeof s === 'string' && s.trim().length > 0
const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0
const hash = (value: unknown) =>
  createHash('sha256')
    .update(
      JSON.stringify(value, (_, v) =>
        v && typeof v === 'object' && !Array.isArray(v)
          ? Object.fromEntries(
              Object.keys(v)
                .sort()
                .map((k) => [k, v[k]])
            )
          : v
      )
    )
    .digest('hex')

function fail(status: number, code: string, message: string): never {
  throw Object.assign(new Error(message), { status, code })
}

function stage(status: string) {
  if (['draft', 'planning', 'awaiting_approval', 'queued'].includes(status)) return 'CREATED'
  if (['running', 'reconnecting'].includes(status)) return 'GPT_WORKING'
  if (
    [
      'verifying',
      'testing',
      'awaiting_test',
      'awaiting_selection',
      'awaiting_merge_approval',
      'needs_revision',
    ].includes(status)
  )
    return 'IN_REVIEW'
  return status === 'rejected' ? 'REJECTED' : status === 'completed' ? 'APPROVED' : 'FAILED'
}

// Tool replies may contain source excerpts and test output. Keep them in the scheduler store.
function publicTask(task: JobRecord) {
  if (
    task.orchestration?.nodeStates &&
    !task.orchestration.acpBindings &&
    !task.orchestration.functionHistory &&
    !task.orchestration.localReceipts
  )
    return task
  const { acpBindings, functionHistory, localReceipts, nodeStates = {}, ...rest } = task.orchestration
  // A draft can predate its first plan. Keep the stored snapshot and its digest intact.
  return {
    ...task,
    orchestration: { ...rest, nodeStates, ...(acpBindings && { acpFileMembers: Object.keys(acpBindings) }) },
  }
}

import { catSeat } from '../storage.mts'

function createTask(
  input: DraftInput,
  ctx: {
    actor?: string
    conversationExecution?: boolean
    inlineBilling?: boolean
    allowedKinds: string[]
    requiredGates: string[]
    memory?: JobState['memory']
    browser?: boolean
    env: NodeJS.ProcessEnv
    pythonAvailable: boolean
    agents: import('../contracts.mjs').RuntimeMember[]
    writeScopes: string[]
    now: string
  }
) {
  const {
    title,
    command,
    workspacePath,
    mode,
    customPlan,
    collaboration,
    singleAgent,
    selection = {},
    approvalPolicy = {},
    preference = 'balanced',
    budgets = {},
  } = input
  if (
    !text(title) ||
    !text(command) ||
    command.length > 65536 ||
    !['smart', 'single', 'custom'].includes(mode) ||
    (customPlan !== undefined && mode !== 'custom') ||
    !['balanced', 'quality', 'economy', 'speed'].includes(preference)
  ) {
    fail(400, 'INVALID_TASK', '请检查标题、需求、任务模式和偏好')
  }
  function matchesSelectionArrayIsArr() {
    return (
      !selection ||
      typeof selection !== 'object' ||
      Array.isArray(selection) ||
      (selection.autoHandoff !== undefined &&
        (typeof selection.autoHandoff !== 'boolean' ||
          mode !== 'smart' ||
          (selection.autoHandoff && !selection.candidates?.length))) ||
      [selection.candidates, selection.preferred].some(
        (list) => list != null && (!Array.isArray(list) || !list.every(text))
      ) ||
      (mode === 'single'
        ? !text(singleAgent) ||
          selection.candidates?.length === 0 ||
          [...(selection.candidates ?? []), ...(selection.preferred ?? [])].some((id) => id !== singleAgent)
        : singleAgent !== undefined)
    )
  }
  if (matchesSelectionArrayIsArr()) {
    fail(400, 'INVALID_SELECTION', '成员选择与任务模式冲突')
  }
  function applyPlanningExploration() {
    const p = required(input.planning, 'planning')
    if (
      mode !== 'smart' ||
      p.engineering !== true ||
      p.proposeFiles !== true ||
      p.generateTests !== true ||
      p.files?.length ||
      p.references?.length ||
      p.test ||
      p.native ||
      p.fileOps ||
      p.directoryOps ||
      p.mcp ||
      p.live ||
      p.adapter ||
      p.visual ||
      p.pytest ||
      p.python ||
      p.targets ||
      input.automation?.autoDeliver ||
      input.context
    )
      fail(400, 'INVALID_EXPLORATION', '开放检索只在智能工程隔离快照中可用，写入需另行确认。')
  }
  if (input.planning?.exploration !== undefined) {
    applyPlanningExploration()
  }
  function applyPlanningTextOnly() {
    const p = required(input.planning, 'planning')
    if (
      mode !== 'smart' ||
      !input.team ||
      p.textOnly !== true ||
      p.proposeFiles !== false ||
      p.generateTests !== false ||
      p.files?.length ||
      p.references?.length ||
      p.test ||
      input.context ||
      input.automation ||
      Object.keys(p).some(
        (k) =>
          ![
            'tiered',
            'textOnly',
            'proposeFiles',
            'generateTests',
            'files',
            'references',
            'test',
            'subtasks',
          ].includes(k)
      )
    )
      fail(400, 'TEXT_ONLY', '文本任务不能包含文件、测试或工程授权。')
    if (input.team.mode !== 'auto' && (input.team.size ?? 0) < 2)
      fail(400, 'TEAM_SIZE', '指定智能文本团队至少需要两位成员。')
  }
  if (input.planning?.textOnly !== undefined) {
    applyPlanningTextOnly()
  }
  function applyCollaboration() {
    const { author, reviewer, maxReworks = 0 } = collaboration ?? {}
    if (
      mode !== 'custom' ||
      customPlan !== undefined ||
      !text(author) ||
      !text(reviewer) ||
      catSeat(author) === catSeat(reviewer) ||
      ![0, 1].includes(maxReworks) ||
      (selection.candidates && ![author, reviewer].every((id) => selection.candidates?.includes(id)))
    ) {
      fail(400, 'INVALID_COLLABORATION', '协作需要两位不同的授权成员，最多返工一次')
    }
  }
  if (collaboration !== undefined) {
    applyCollaboration()
  }
  const approval = { plan: approvalPolicy?.plan ?? 'required', merge: approvalPolicy?.merge ?? 'required' }
  if (!Object.values(approval).every((v) => ['required', 'auto'].includes(v))) {
    fail(400, 'INVALID_APPROVAL_POLICY', '审批方式无效')
  }
  const { maxCalls = 12, maxWallMs = 900000, maxTokens, maxIntegrationTokens, maxCost } = budgets ?? {}
  function matchesMaxIntegrationTokensPositiveMaxIntegra() {
    return (
      (maxIntegrationTokens !== undefined && !positive(maxIntegrationTokens)) ||
      !positive(maxCalls) ||
      !positive(maxWallMs) ||
      (maxTokens !== undefined && !positive(maxTokens)) ||
      (maxCost !== undefined &&
        !(Number.isFinite(maxCost?.amount) && maxCost.amount >= 0 && text(maxCost.currency)))
    )
  }
  if (matchesMaxIntegrationTokensPositiveMaxIntegra()) {
    fail(400, 'INVALID_BUDGET', '预算上限无效')
  }
  const grantsAllowed = input.unknownResources?.grantsAllowed === true
  const allowedKinds = grantsAllowed
    ? required(input.unknownResources, 'input.unknownResources').allowedKinds
    : []
  if (
    grantsAllowed &&
    (!Array.isArray(allowedKinds) ||
      !allowedKinds.length ||
      !allowedKinds.every(
        (k) => ['unknown_quota', 'unknown_cost'].includes(k) && ctx.allowedKinds.includes(k)
      ))
  ) {
    fail(403, 'UNKNOWN_RESOURCE_BLOCKED', '该授权类型未启用')
  }
  if (input.planning?.adapter !== undefined && (mode !== 'smart' || input.planning.engineering !== true))
    fail(400, 'INVALID_ADAPTER', '工程适配器需要智能工程模式。')
  const pytest = input.planning?.pytest === true
  const projectTests = usesProjectTests(input.planning?.adapter)
  if (input.planning?.targets !== undefined && !projectTests)
    fail(400, 'INVALID_PROJECT_TARGETS', '工程目录必须配合 Go、Rust 或联合验收使用。')
  if (
    input.planning?.pytest !== undefined &&
    (!pytest ||
      mode !== 'smart' ||
      input.planning.engineering !== true ||
      !input.planning.native ||
      input.planning.adapter !== 'python' ||
      input.planning.generateTests ||
      input.planning.test ||
      input.planning.live ||
      input.planning.visual)
  )
    fail(400, 'INVALID_PYTEST', 'pytest 需要独立的原生 Python 工程及项目自带测试。')
  const generateTests = mode === 'smart' && !input.planning?.test && input.planning?.generateTests === true
  function matchesAutomation() {
    return input.automation ?? (pytest || projectTests ? { maxReworks: 2, autoDeliver: false } : undefined)
  }
  const automation = matchesAutomation()
  function applyAutomation(automation: NonNullable<DraftInput['automation']>) {
    const test = mode === 'smart' ? input.planning?.test : input.project?.test
    if (
      (!pytest &&
        !projectTests &&
        !generateTests &&
        (!text(test) || !/\.(?:test|spec)\.[cm]?js$/i.test(test))) ||
      (automation?.visualReserve !== undefined &&
        (![1, 2].includes(automation.visualReserve) || !generateTests || input.planning?.visual !== true)) ||
      ![1, 2].includes(automation?.maxReworks ?? 0) ||
      typeof automation.autoDeliver !== 'boolean'
    ) {
      fail(400, 'INVALID_AUTOMATION', '自主验收需要指定测试或启用生成用例，并设置返工上限和交付方式')
    }
  }
  if (automation !== undefined) {
    applyAutomation(automation)
  }
  function resolveDraft() {
    return {
      schemaVersion: 1,
      mode,
      status: 'draft',
      planVersion: 0,
      selection: {
        candidates: mode === 'single' ? [singleAgent] : (selection.candidates ?? null),
        preferred: selection.preferred ?? [],
        ...(selection.autoHandoff && { autoHandoff: true }),
      },
      policy: {
        preference,
        approval,
        ...(automation && {
          automation: {
            maxReworks: automation.maxReworks,
            ...(automation.visualReserve && { visualReserve: automation.visualReserve }),
            autoDeliver: automation.autoDeliver,
          },
        }),
        budgets: {
          maxCalls,
          maxWallMs,
          maxTokens,
          maxIntegrationTokens,
          maxCost: maxCost && { amount: maxCost.amount, currency: maxCost.currency },
        },
        requiredGates: ctx.requiredGates,
        unknownResources: { grantsAllowed, allowedKinds },
      },
      grants: [],
      attempts: [],
      invocations: [],
      approvals: [],
      acceptance: [],
      evidence: [],
      decisions: [],
      events: [],
    }
  }
  // A new draft receives its plan, project and per-node state during subsequent transitions.
  const draft = resolveDraft()
  const initial: Partial<JobState> = {
    ...draft,
    selection: draft.selection as JobState['selection'],
    policy: draft.policy as JobState['policy'],
  }
  let state = transition(initial as JobState, { type: 'plan' })
  if (ctx.memory) state.memory = ctx.memory
  function handleSmart() {
    const { files = [], references = [], test, proposeFiles = false } = input.planning ?? {}
    if (approval.plan !== 'required' || approval.merge !== 'required' || typeof proposeFiles !== 'boolean') {
      fail(400, 'INVALID_APPROVAL_POLICY', '智能编排需要确认计划和交付')
    }
    const batchReview = reviewSettings(input.planning)
    function resolveBatchReviewPlann() {
      return {
        ...(batchReview && { batchReview }),
        ...(input.planning?.textOnly && { textOnly: true }),
        files: names(files, batchReview, ctx.conversationExecution),
        references: names(references, false, ctx.conversationExecution),
        test: test ? names([test])[0] : null,
        proposeFiles,
        generateTests,
        browser: generateTests && !input.planning?.exploration && ctx.browser,
      }
    }
    state.planning = resolveBatchReviewPlann() as PlanningSettings
    function applyPlanningSubtasks(settings: NonNullable<DraftInput['planning']>) {
      state.planning.subtasks = required(
        subtaskGrant(settings.subtasks, state.selection.candidates ?? [], ctx.env),
        'subtasks'
      )
      if (
        state.planning.subtasks.fileDrafts &&
        (settings.engineering !== true ||
          settings.textOnly ||
          automation?.autoDeliver ||
          settings.fileOps ||
          settings.live ||
          !(generateTests || test || pytest || projectTests))
      )
        fail(
          400,
          'INVALID_SUBTASK_GRANT',
          '文件提案需要独立验收和手动交付的工程，不能同时授权删除、重命名或本机脚本。'
        )
    }
    if (input.planning?.subtasks) {
      applyPlanningSubtasks(input.planning)
    }
    function applyPlanningVisual() {
      if (!state.planning.browser || !input.context?.images?.length)
        fail(400, 'VISUAL_TARGET_REQUIRED', '按图验收需要第一张目标图和桌面端自动生成的页面用例。')
      state.planning.visual = true
    }
    if (input.planning?.visual === true) {
      applyPlanningVisual()
    }
    function applyPlanningEngineering(settingsInput: NonNullable<DraftInput['planning']>) {
      if (!input.team) fail(400, 'INVALID_TEAM', '自主工程需要使用团队安排，可选一人。')
      state.planning.engineering = true
      if (settingsInput.native === true) {
        state.planning.native = true
        if (state.policy.automation) state.policy.automation.autoDeliver = false
      }
      if (settingsInput.fileOps !== undefined)
        state.planning.fileOps = requestedOps(settingsInput.fileOps, state.planning)
      if (pytest) state.planning.pytest = true
      const settings = {
        ...state.planning,
        adapter: settingsInput.adapter,
        targets: settingsInput.targets,
        python: settingsInput.python,
        live: !!settingsInput.live,
      }
      const adapter = ctx.conversationExecution ? 'node' : requestedAdapter(settings, ctx.pythonAvailable)
      if (adapter === 'python') state.planning.python = true
      if (projectTests) state.planning.projectTests = projectTargets(settings)
      const min = settingsInput.minFunctionCases
      if (min !== undefined) {
        const targets = retainedPaths(state.planning)
        if (
          !generateTests ||
          !Number.isInteger(min) ||
          min < 1 ||
          !targets.length ||
          targets.length * min > 12 ||
          settingsInput.live ||
          settingsInput.visual ||
          !targets.every((f: string) =>
            state.planning.python ? /\.py$/.test(f) : /\.(?:[cm]?js|m?ts)$/i.test(f)
          )
        )
          fail(
            400,
            'INVALID_TEST_POLICY',
            '函数验收必须指定可执行的模块和每个模块的最少用例数，合计最多 12 项。'
          )
        state.planning.minFunctionCases = min
      }
    }
    if (input.planning?.engineering === true) {
      applyPlanningEngineering(input.planning)
    } else if (input.planning?.fileOps !== undefined) {
      fail(400, 'INVALID_FILE_OPERATION', '删除和重命名需要原生工程。')
    }
    if (input.team !== undefined) {
      state.planning.team = teamSettings(input.team, state.selection, maxCalls, ctx.agents, ctx.inlineBilling)
      state.selection.autoHandoff = (state.planning.team.alternates?.length ?? 0) > 0
    }
    state.nodeStates = { planning: { status: 'pending' } }
  }
  if (mode === 'smart') {
    handleSmart()
  }
  const spec = input.project
  function applySpec(spec: NonNullable<DraftInput['project']>) {
    if (
      mode !== 'custom' ||
      collaboration ||
      customPlan ||
      approval.plan !== 'required' ||
      approval.merge !== 'required'
    ) {
      fail(400, 'INVALID_PROJECT', '项目任务需要分别确认计划和文件交付')
    }
    const { plan, project } = projectPlan(command, spec)
    if (new Set(spec.members.map(catSeat)).size !== spec.members.length)
      fail(400, 'INVALID_TEAM', '同一角色不能占用多个席位。')
    if (selection.candidates && spec.members.some((id: string) => !selection.candidates?.includes(id))) {
      fail(400, 'INVALID_SELECTION', '成员不在候选范围')
    }
    state.selection.candidates = spec.members
    state.project = project as ProjectSettings
    state.workflow = plan.strategy === 'review_loop' ? 'independent_review' : 'project'
    ctx.writeScopes = project.files
    state = transition(
      state,
      { type: 'planReady', plan },
      { ...ctx, planHash: planDigest({ ...state, plan }, hash) }
    )
  }
  if (spec !== undefined) {
    applySpec(spec)
  }
  function resolvePlan() {
    return collaboration
      ? reviewPlan(command, collaboration)
      : mode === 'single'
        ? singlePlan(command)
        : customPlan
  }
  const plan = resolvePlan()
  if (collaboration) state.workflow = 'independent_review'
  if (plan !== undefined) {
    if (customPlan?.nodes?.some?.((n) => n?.writeScope?.length)) {
      fail(400, 'INVALID_PROJECT', '文件任务请使用有明确写入范围的开发模板')
    }
    state = transition(
      state,
      { type: 'planReady', plan },
      { ...ctx, planHash: planDigest({ ...state, plan }, hash) }
    )
  }
  return {
    id: `core-${randomUUID()}`,
    title,
    command,
    workspacePath,
    createdAt: ctx.now,
    updatedAt: ctx.now,
    stage: stage(state.status),
    stateAuthority: 'orchestration',
    orchestration: state,
  }
}

// The ledger adapter verifies account binding and caps and releases unused holds
// on revoke. Both operations must be synchronous in the task's transaction.
function changeGrant(
  task: JobRecord,
  action: string,
  input: Partial<ResourceGrant['scope'] & Pick<ResourceGrant, 'kind' | 'limits' | 'expiresAt'>> & {
    reason: string
    capId?: string
  },
  ctx: { now: string; actor: string; allowedKinds: string[] },
  resources: BillingResources | undefined,
  db: SqlStore
) {
  const { grants, policy, status } = task.orchestration
  if (!resources) fail(503, 'GRANTS_UNAVAILABLE', '资源授权服务尚未接入')
  if (!text(input.reason)) fail(400, 'INVALID_GRANT', '需要说明原因')
  if (action !== 'grants') {
    const grant = grants.find((g: { id: string }) => g.id === action.split('/')[1])
    if (!grant) fail(404, 'GRANT_NOT_FOUND', '授权不存在')
    if (grant.revokedAt) fail(409, 'GRANT_REVOKED', '授权已经撤销')
    if (resources.releaseUnused?.(db, task.id, grant.id) !== true) {
      fail(409, 'REVOKE_PENDING', '未能释放尚未开始的预留')
    }
    Object.assign(grant, { revokedAt: ctx.now, revokedBy: ctx.actor, revokeReason: input.reason })
    return
  }

  const { kind, providerId, connection, resourceKeys, limits, expiresAt, capId } = input
  if (
    !kind ||
    !policy.unknownResources.allowedKinds.includes(kind) ||
    !ctx.allowedKinds.includes(kind) ||
    ['completed', 'failed', 'cancelled', 'rejected', 'cancelling', 'needs_revision'].includes(status)
  ) {
    fail(403, 'UNKNOWN_RESOURCE_BLOCKED', '任务不允许该授权')
  }
  if (
    !text(providerId) ||
    !text(connection?.connectionId) ||
    !text(connection.accountKey) ||
    !(text(connection.configVersion) || Number.isSafeInteger(connection.configVersion)) ||
    !Array.isArray(resourceKeys) ||
    !resourceKeys.length ||
    !resourceKeys.every(text) ||
    !positive(limits?.maxCalls) ||
    !positive(limits.maxWallMs) ||
    (limits.maxTokens !== undefined && !positive(limits.maxTokens)) ||
    !text(expiresAt) ||
    !(Date.parse(expiresAt) > Date.parse(ctx.now))
  ) {
    fail(400, 'INVALID_GRANT', '请检查连接、资源、上限和到期时间')
  }
  const { connectionId, configVersion, accountKey } = connection
  const scope = {
    taskId: task.id,
    providerId,
    resourceKeys,
    connection: { connectionId, configVersion, accountKey },
  }
  const verified = resources.verifyGrant?.(db, scope, kind, capId, policy.budgets)
  if (verified?.authorized !== true) fail(403, 'UNKNOWN_RESOURCE_BLOCKED', '资源账户未通过核验')
  const cap = verified.providerSpendCap
  if (
    kind === 'unknown_cost' &&
    (!text(capId) ||
      cap?.capId !== capId ||
      !Number.isFinite(cap.amount) ||
      cap.amount <= 0 ||
      !text(cap.currency) ||
      !['provider', 'gateway'].includes(cap.enforcement) ||
      !text(cap.verificationMethod) ||
      !text(cap.source) ||
      !(Date.parse(cap.verifiedAt) <= Date.parse(ctx.now)) ||
      !(Date.parse(cap.expiresAt) >= Date.parse(expiresAt)))
  ) {
    fail(403, 'UNKNOWN_COST_UNENFORCEABLE', '缺少有效费用上限')
  }
  const { maxCalls, maxWallMs, maxTokens } = limits
  grants.push({
    id: `grant-${randomUUID()}`,
    kind,
    scope,
    limits: { maxCalls, maxWallMs, maxTokens },
    providerSpendCap:
      kind === 'unknown_cost' && cap && capId
        ? {
            capId,
            amount: cap.amount,
            currency: cap.currency,
            source: cap.source,
            enforcement: cap.enforcement,
            verifiedAt: cap.verifiedAt,
            verificationMethod: cap.verificationMethod,
            expiresAt: cap.expiresAt,
          }
        : null,
    approvedBy: ctx.actor,
    approvedAt: ctx.now,
    expiresAt,
    reason: input.reason,
  })
}

export { changeGrant, createTask, fail, hash, publicTask, stage, text }
