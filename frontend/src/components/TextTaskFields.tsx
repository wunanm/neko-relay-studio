import { lazy, Suspense } from 'react'
import { nameOf } from '../services/core'
import { useTaskPlan } from './taskSetup/useTaskPlan'
import { MemberStrategyPicker } from './taskSetup/MemberStrategyPicker'
import { BudgetSummary } from './taskSetup/BudgetSummary'
import { createSubmission, submissionBudget } from './taskSetup/createSubmission'
import './CoreDesk.css'
const AdaptivePanel = lazy(() => import('./AdaptivePanel'))

export function useTaskSetup(
  enabled: boolean,
  type: 'smartText' | 'smart' | 'project' | 'single' | 'dual',
  workspace: string,
  command: string,
  firstMember?: string,
  firstImage?: string,
  firstPage = false,
  remoteWorker = false,
  channelId?: string,
  channelAgents?: string[],
  channelRevision?: number,
  channelLabels?: Record<string, string>
) {
  const plan = useTaskPlan({
    enabled,
    type,
    workspace,
    command,
    firstMember,
    firstImage,
    firstPage,
    remoteWorker,
    channelId,
    channelAgents,
    channelRevision,
    channelLabels,
  })
  const {
    textOnly,
    smart,
    project,
    strategy,
    files,
    engineering,
    exploring,
    native,
    selectedOps,
    hasTest,
    memory,
    context,
    runtime,
    python,
    projectTests,
    generateTests,
    selectTarget,
    visual,
    adapterProblem,
    automation,
    dual,
  } = plan.projectPlan
  const {
    agents,
    coreOnly,
    cost,
    costLabel,
    unpriced,
    mcp,
    primary,
    team,
    external,
    permitted,
    confirm,
    binding,
    hasFish,
    warning,
    direct,
    chosen,
  } = plan.membership
  const { launchAvailable, launch, reviewFirst, setReviewFirst } = plan.membership
  const { ready } = plan
  const create = createSubmission(plan)
  const fields = <MemberStrategyPicker plan={plan} />
  const { maxCalls, maxWallMs } = submissionBudget(plan).budgets
  const summary = <BudgetSummary plan={plan} maxCalls={maxCalls} />
  const renderNsReferences = () => (
    <div className="ns-references">
      {firstPage && project && files === 'neko-todo.html' && strategy === 'single' && (
        <small>
          建议选择空文件夹。计划仅交付 neko-todo.html。确认计划后，可以先预览网页，再确认写入项目。
        </small>
      )}
      {smart && !python && !projectTests && firstImage && (
        <label className="ns-visual">
          <input
            type="checkbox"
            checked={visual}
            disabled={!generateTests}
            onChange={(e) => selectTarget(e.target.checked ? firstImage : undefined)}
          />
          <span>
            按首图验收网页
            <small>
              {generateTests
                ? '将目标图与首个场景的桌面、手机截图交给能看图的审查成员，无合适人选时由规划成员对照。每轮计一次调用，发现差异自动返工。'
                : '清空指定的测试文件即可使用自动生成的页面用例。'}
            </small>
          </span>
        </label>
      )}
      {smart && automation && <small>在原任务内自动修订、复测。需要追加预算时先交给你确认。</small>}
      {type === 'smart' && !exploring && context.panel}
      {smart && firstImage && hasFish && (
        <small className="ns-vision-note">大肥鱼 · 百炼直连 1214 · 附图计入输入用量</small>
      )}
      {memory.panel}
      {(smart || project || dual) && (
        <Suspense fallback={null}>
          <AdaptivePanel />
        </Suspense>
      )}
    </div>
  )
  const quick = enabled && renderNsReferences()
  const matchesAlert = () =>
    warning ||
    (costLabel && (!Number.isFinite(Number(cost)) || Number(cost) <= 0)
      ? `请在「成员与预算」中填写${costLabel}费用上限。`
      : '') ||
    adapterProblem ||
    (smart &&
      (team.problem || (engineering && !runtime.ready ? '请在「成员与预算」中检查项目脚本。' : ''))) ||
    (project && !ready && !external.length ? '请在「成员与预算」中填写交付文件和分工。' : '')
  const alert = matchesAlert()
  const renderCoreOptionNs = () => (
    <>
      {external.length > 0 && (
        <label className="core-option ns-consent">
          <input
            type="checkbox"
            checked={permitted === binding}
            onChange={(e) => confirm(e.target.checked ? binding : '')}
          />
          本次允许将需求、勾选的项目约定和授权文件发送给{' '}
          {external.map((a) => a.displayName || nameOf(a.agentId)).join('、')}。
          {external.some((a) => !a.priced) ? '未定价接口可能另行收费。' : `本次费用上限 ¥${cost}。`}
          {smart ? '规划也会调用模型。' : ''}
        </label>
      )}
    </>
  )
  const consent = renderCoreOptionNs()
  const resolveDelivery = () => (automation?.autoDeliver ? '验收通过后可自动写入' : '写入前由你确认')
  const delivery = textOnly ? '仅交付文本' : resolveDelivery()
  const recipient = chosen
    .map((a) => channelLabels?.[a.agentId] ?? `${nameOf(a.agentId)}（${a.modelId}）`)
    .join('、')
  const resolveConfirmReason = () =>
    external.length
      ? '外部连接'
      : remoteWorker
        ? '远程执行'
        : memory.selection
          ? '已附记忆'
          : dual
            ? '多人协作'
            : '需授权'
  const price = [
    costLabel && ` · ${costLabel}最多 ¥${cost || '待填'}`,
    unpriced && ' · 未定价接口可能另行收费',
  ]
    .filter(Boolean)
    .join('')
  const confirmReason = resolveConfirmReason() + price
  const launchScope = [
    exploring ? '检索项目快照' : native ? '原生工作区' : '隔离副本',
    selectedOps.length && `${selectedOps.length} 项删除或重命名`,
    mcp.value?.queries?.length && `MCP 只读查询 ${mcp.value.queries.length} 项`,
    !exploring && hasTest && (automation ? '自动运行 Node 测试' : '手动运行 Node 测试'),
  ]
    .filter(Boolean)
    .join(' · ')
  return {
    coreOnly,
    maxCalls,
    launchScope,
    launchBudget: `最多 ${maxCalls} 次 · ${maxWallMs / 60000} 分钟${price}`,
    memoryCount: memory.selection?.ids.length,
    recipient,
    confirmReason,
    fields,
    create,
    quick,
    consent,
    summary,
    delivery,
    alert,
    ready,
    noMember: !!agents && !primary,
    launch,
    launchAvailable,
    reviewFirst,
    setReviewFirst,
    price,
    direct,
    model: primary?.modelId,
  }
}
