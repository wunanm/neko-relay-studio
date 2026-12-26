import { LiveBoard } from '../LiveBoard'
import type { Jump } from '../../services/observe'
import { lazy, Suspense } from 'react'
import { Copy, RefreshCw } from 'lucide-react'
import { reasons, nameOf } from '../../services/core'

import type { DeskModel } from './useDesk'
import { RevisionEditor } from './ReviewControls'
const RecoveryPanel = lazy(() => import('../RecoveryPanel'))
export function DeskSummary({ model, jump }: { model: DeskModel; jump: Jump }) {
  const {
    online,
    onPreview,
    current,
    state,
    status,
    observation,
    camera,
    boardKey,
    setError,
    setChange,
    setLocalOnly,
    editing,
    setEditing,
    busy,
    copied,
    setCopied,
    nodes,
    project,
    needsRevision,
    reason,
    recovering,
    recovered,
    waiting,
    conflict,
    act,
    nextCap,
    lastReview,
    oldTextCheck,
  } = model
  if (!current || !state) return null
  const renderDeliverySnapshot = () =>
    status === 'completed' &&
    project &&
    state.documents && (
      <section className="text-result">
        <strong>交付快照 · 已写入项目 · {Object.keys(state.documents).length} 个文件</strong>
        <p>{Object.keys(state.documents).slice(0, 6).join(' · ')}</p>
        <button
          type="button"
          onClick={(e) =>
            e.currentTarget
              .closest('.core-content')
              ?.querySelector<HTMLElement>('[data-step="report"]')
              ?.focus()
          }
        >
          查看验收
        </button>
        {Object.keys(state.documents).some((f) => /\.html?$/i.test(f)) && (
          <button type="button" onClick={onPreview}>
            打开工作区网页
          </button>
        )}
      </section>
    )
  const renderRecoveryStatus = () => {
    if (!state || !current) return null
    return recovering ||
      recovered ||
      current.replan ||
      state.replans?.length ||
      state.revisionHistory?.length ? (
      <Suspense fallback={<p>读取恢复进度…</p>}>
        <RecoveryPanel
          task={current}
          disabled={busy || !online || !!current.writebackIssue}
          recover={(body) => act('recover', body)}
          replan={(reviewer) => act('replan', reviewer ? { reviewer } : {})}
        />
      </Suspense>
    ) : null
  }
  const renderFailureAdvice = () => {
    if (!state || !reason) return null
    return (
      <section className="core-automation">
        <strong>{reasons[reason] ?? reason}</strong>
        {reason === 'OUTPUT_LIMIT' && <p>新建任务时先指定一个文件或一段正文。原任务和已发生的费用会保留。</p>}
      </section>
    )
  }
  const renderInFlightCalls = () => (
    <div className="core-flight" aria-live="polite" aria-atomic="true">
      <RefreshCw size={15} aria-hidden />
      <div>
        <strong>
          {observation !== 'live'
            ? '上次接回的调用'
            : status === 'cancelling'
              ? '正在等待停止确认'
              : '已接回原调用'}
        </strong>
        <span>{waiting.map((c) => `${nameOf(c.agentId)} · ${c.id.slice(-6)}`).join('、')}</span>
      </div>
      <small>{observation !== 'live' ? '连接恢复后核对状态' : '等待原执行结果，未重新派单'}</small>
    </div>
  )
  const renderReviewerFeedback = () => {
    if (!state || !current) return null
    return (
      <section className="text-result">
        <strong>{lastReview?.passed === false ? '审查已完成 · 原稿未通过' : '需要修改'}</strong>
        {lastReview?.reason && lastReview.reason.length > 160 ? (
          <details>
            <summary>查看审查意见 · {lastReview.reason.length} 字符</summary>
            <p>{lastReview.reason}</p>
          </details>
        ) : (
          <p>
            {lastReview?.reason || (reason && reasons[reason]) || '请核对下方验收记录，再给原成员修改意见。'}
          </p>
        )}
        {editing !== current.updatedAt ? (
          <button
            type="button"
            disabled={busy || !online || state.invocations.some((c) => c.status === 'unknown')}
            onClick={() => {
              setChange('')
              setLocalOnly(false)
              setEditing(current.updatedAt)
            }}
          >
            请原成员修改
          </button>
        ) : (
          <RevisionEditor model={model} />
        )}
        {editing !== current.updatedAt && (
          <small>
            保留原稿，确认新计划后重跑 {nodes.length} 步，调用上限 {state.policy.budgets.maxCalls} → {nextCap}{' '}
            次。
          </small>
        )}
      </section>
    )
  }
  const renderTextResult = () => {
    if (!state?.documents) return null
    return (
      <section className="text-result">
        <small>
          {needsRevision
            ? '退回原稿'
            : status === 'completed'
              ? state.acceptance?.some((a) => a.status === 'received')
                ? '已交付文本 · 待你核对内容'
                : '已采用'
              : status === 'rejected'
                ? '已结束，未采纳'
                : state.acceptance?.some((a) => a.status === 'awaiting_human')
                  ? '已收到回复 · 内容待核对'
                  : '待确认交付'}{' '}
          · v{state.planVersion}
        </small>
        {oldTextCheck && <p>旧版交付检查记录 · 未找到独立审查，请自行核对内容。</p>}
        <h3>
          交付内容
          <button
            type="button"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(state.documents?.['result.md'] ?? '')
                setCopied(true)
              } catch {
                setError('复制失败，请手动选择文本。')
              }
            }}
          >
            <Copy size={14} />
            {copied ? '已复制' : '复制'}
          </button>
        </h3>
        <article>{state.documents['result.md']}</article>
        {state.replans?.map(
          (r) =>
            r.previous?.['result.md'] && (
              <details key={r.fromVersion}>
                <summary>查看原稿 v{r.fromVersion}</summary>
                <article>{r.previous['result.md']}</article>
              </details>
            )
        )}
        {status === 'awaiting_merge_approval' && (
          <button
            type="button"
            onClick={(e) =>
              e.currentTarget
                .closest('.core-content')
                ?.querySelector<HTMLElement>('[data-step="actions"]')
                ?.focus()
            }
          >
            采用或修改
          </button>
        )}
      </section>
    )
  }
  return (
    <>
      {' '}
      {!!waiting.length && renderInFlightCalls()}
      {needsRevision && state.plan && !conflict && renderReviewerFeedback()}
      {['completed', 'awaiting_merge_approval', 'rejected', 'needs_revision'].includes(status) &&
        !project &&
        state.documents &&
        renderTextResult()}
      {renderDeliverySnapshot()}
      {renderRecoveryStatus()}
      {status === 'failed' && !current.replan && reason && renderFailureAdvice()}
      {nodes.length > 1 && !recovering && status !== 'completed' && (
        <LiveBoard
          camera={camera.current}
          key={`${state.planVersion}-${boardKey}`}
          task={current}
          online={observation === 'live'}
          jump={jump}
        />
      )}
    </>
  )
}
