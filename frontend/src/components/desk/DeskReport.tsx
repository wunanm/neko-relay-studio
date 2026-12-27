import { lazy, Suspense } from 'react'
import { core, nameOf, reasons } from '../../services/core'
import { EngineeringReport } from '../EngineeringReport'
import { EnvironmentPanel } from '../EnvironmentPanel'
import { MergePanel } from '../MergePanel'
import { TaskSection } from '../TaskSections'
import { TestCases } from './Evidence'
import type { DeskModel } from './useDesk'

const BrowserEvidence = lazy(() => import('../BrowserEvidence'))
export function DeskReport({ model }: { model: DeskModel }) {
  const {
    id,
    online,
    current,
    state,
    status,
    busy,
    nodes,
    assigned,
    upcoming,
    project,
    automation,
    webTest,
    repairs,
    reason,
    recovering,
    conflict,
    perform,
    projectAction,
  } = model
  if (!current || !state) return null
  const renderWebTest = () => {
    if (!state) return null
    return (
      webTest &&
      status === 'awaiting_approval' && (
        <p>
          {state.planning?.visualAgent
            ? '按首图验收 · ' +
              nameOf(state.planning.visualAgent) +
              ' 将收到目标图与首个页面场景的桌面、手机截图。每轮对照计一次调用，发现差异会退回对应文件。'
            : '将用桌面和手机尺寸打开候选页面并实际操作。截图保存在本机，返工只发送问题摘要。'}
        </p>
      )
    )
  }
  const renderSubtaskPermissions = () => {
    if (!state) return null
    return (
      state.planning?.subtasks && (
        <section aria-label="子任务授权">
          <strong>
            Codex 可派生子任务 · 最多 {state.planning.subtasks.max} 次 · 并行{' '}
            {state.planning.subtasks.parallel}
          </strong>
          <p>
            {state.planning.subtasks.members.map(nameOf).join('、')} · 仅限一层，执行凭证最长 15
            分钟。每个子任务计入调用预算和费用。
            {state.planning.subtasks.fileDrafts
              ? '每次可向所选成员发送父步骤职责内的一个业务源文件（最多 6 KiB）用于生成提案。不能执行命令或直接写入，需由父步骤采纳并重新验收。'
              : '仅返回文本建议，无项目文件和命令权限。'}
          </p>
        </section>
      )
    )
  }
  const renderDiscoveryPermissions = () => {
    if (!state) return null
    return (
      state.planning?.discovery && (
        <section aria-label="探索授权">
          <h3>
            隔离基线 · 已检索 {state.planning.discovery.visited} / {state.planning.discovery.total} 个文件
          </h3>
          <p>
            已提供 {state.planning.discovery.matched.length} 个片段。确认计划后允许按需读取基线内的 JS、TS 和
            CSS 业务源码，修改仅限计划中的草稿。写回须再次确认。
          </p>
          <p>
            额外排除 · {state.planning.discovery.excluded.join('、') || '无'} ·
            隔离自测不开放系统、网络或外部模块。
          </p>
        </section>
      )
    )
  }
  const renderFailureReason = () => {
    if (!state || !reason) return null
    return (
      <p role="alert">
        {reasons[reason] ?? reason}
        {state.syntaxIssue && ` ${state.syntaxIssue}`}
      </p>
    )
  }
  const renderMergePanel = () => {
    if (!state || !current) return null
    return (
      <MergePanel
        key={state.mergePending?.id ?? id}
        state={state}
        disabled={busy || !online || !window.desktopAPI?.project || !!current.replan}
        resolve={(choices) =>
          perform(() =>
            projectAction('resolve', {
              expectedUpdatedAt: current.updatedAt,
              conflictId: state.mergePending?.id,
              choices,
            })
          )
        }
      />
    )
  }
  const renderEnvironment = () => {
    if (!state) return null
    return (
      <EnvironmentPanel
        key={id + state.planVersion + state.environment?.checkedAt}
        initial={state.environment}
        paused={status === 'paused' && state.environment?.status === 'blocked'}
        disabled={!online || busy}
        check={['awaiting_approval', 'paused'].includes(status) ? () => core.taskEnvironment(id) : undefined}
      />
    )
  }
  function writebackMessage() {
    if (project?.writebackSource) return '已按确认的合并版本写入。下方验收结果只适用于原候选。'
    if (model.writeback.view?.review) return '外部修改已合并。请核对最终差异后手动写入。'
    if (conflict) return '写入已暂停。下方的验收结果只适用于原候选。'
    if (status === 'completed') return '已按通过验收的版本写入项目。'
    return automation?.autoDeliver ? '验收通过后自动写入计划内文件。' : '验收通过后由你确认写入。'
  }
  const renderAcceptanceSettings = () => {
    if (!state || !project || !automation) return null
    return (
      <section className="core-automation" aria-label="自主验收">
        <h3>
          自主验收{' '}
          <small>
            已返工 {repairs.length} / {automation.maxReworks + (automation.visualReserve ?? 0)} 轮
            {automation.visualReserve && <>（含 {automation.visualReserve} 轮视觉专用）</>}
          </small>
        </h3>
        {status === 'awaiting_approval' && (
          <p>仅对可信项目开启。确认后会在本机运行测试与候选代码，并把失败摘要发给修复成员。</p>
        )}
        <p>{writebackMessage()}</p>
        {!state.revisionHistory?.length &&
          repairs
            .filter((r) => r.reason !== 'build')
            .map((r) => (
              <details key={r.round}>
                <summary>
                  第 {r.round} 轮 ·{' '}
                  {
                    {
                      submission: '提交内容无效',
                      project_scripts: '项目脚本未通过',
                      build: '构建未通过',
                      syntax: '语法错误',
                      review: '审查退回',
                      node_test: '测试失败',
                      browser_test: '页面验收失败',
                      visual: '视觉对比退回',
                    }[r.reason]
                  }
                  {' → '}
                  {r.nodeIds.map((id) => nameOf(assigned[nodes.findIndex((n) => n.id === id)])).join('、')}
                </summary>
                <p>
                  {r.nodeIds.flatMap((id) => nodes.find((n) => n.id === id)?.writeScope ?? []).join(' · ')}
                </p>
                <pre>{r.feedback}</pre>
              </details>
            ))}
        {status === 'testing' && (
          <p aria-live="polite" aria-atomic="true">
            {project.live
              ? '正在运行项目验收，步骤记录见上方。'
              : webTest
                ? '正在操作页面并截取桌面和手机画面…'
                : repairs.length
                  ? '正在复测修订版…'
                  : '正在运行本地测试…'}
          </p>
        )}
        {status === 'running' && repairs.length > 0 && (
          <p aria-live="polite" aria-atomic="true">
            正在进行第 {repairs.length} 轮返工…
          </p>
        )}
      </section>
    )
  }
  return (
    <div tabIndex={-1} data-step="report">
      <TaskSection task={current} part="Report">
        {project?.shared && renderMergePanel()}
        {project?.engineering && renderEnvironment()}
        {renderDiscoveryPermissions()}
        {state.planning?.batchReview && status === 'awaiting_approval' && (
          <p>
            大改动分批审阅 · 每批最多 {state.planning.batchReview.paths} 个路径或{' '}
            {state.planning.batchReview.kib} KiB，单个大文件独立成批。桌面逐批确认后统一写入。
          </p>
        )}
        {renderSubtaskPermissions()}
        {project?.engineering && <EngineeringReport state={state} />}
        <TestCases state={state} />
        {!automation && state.plan?.strategy === 'review_loop' && <p>允许退回修改并复审一次。</p>}
        {reason && reason !== 'MERGE_CONFLICT' && !recovering && !current.replan && renderFailureReason()}
        {project && (
          <>
            {status === 'awaiting_approval' && !!upcoming.length && (
              <p>确认后，执行或接手该步骤的成员将收到相关文件和只读参考。文件内容会保存在本机任务记录中。</p>
            )}
            {!!project.references.length && <p>只读参考 · {project.references.join(' · ')}</p>}
            {project.test && !project.suite && <p>本地测试 · {project.test}</p>}
            {renderWebTest()}
            {webTest && state.evidence.some((e) => e.screenshots?.length) && (
              <Suspense fallback={<p>读取页面验收记录…</p>}>
                <BrowserEvidence key={id} task={current} />
              </Suspense>
            )}
            {automation && renderAcceptanceSettings()}
            {state.outputs?.contract?.text && (
              <details>
                <summary>接口约定</summary>
                <article>{state.outputs.contract.text}</article>
              </details>
            )}
          </>
        )}
      </TaskSection>
    </div>
  )
}
