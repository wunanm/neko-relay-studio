import { Check, Pause, Play, RefreshCw, Square } from 'lucide-react'
import { canTransition } from '../../../../packages/protocol/index.mts'
import { strength } from '../../channels/api'
import { companionSummary } from '../../channels/companionSummary'
import { core, nameOf } from '../../services/core'
import { Button } from '../../shared/Button'
import { ApprovalAction } from '../../shared/TaskCards'
import { ask } from '../interaction'
import { MergePanel } from '../MergePanel'
import { ScopeReview } from '../ScopeReview'
import { TaskSection } from '../TaskSections'
import { ExtraFiles, RevisionEditor } from './ReviewControls'

import type { DeskModel } from './useDesk'
import { mergeNotice } from './useWriteback'
import { TypePreview, VerificationReview } from './VerificationReview'

export function DeskActions({ model, inline = false }: { model: DeskModel; inline?: boolean }) {
  const {
    approvalKey,
    writeback,
    online,
    current,
    state,
    status,
    pending,
    stopReport,
    reportStops,
    setChange,
    shortApproval,
    toggleApproval,
    setLocalOnly,
    editing,
    setEditing,
    busy,
    upcoming,
    fishPlan,
    project,
    pinned,
    setConfirmed,
    needsConsent,
    needsExtras,
    needsBatches,
    automation,
    maxFish,
    needsRevision,
    reason,
    participants,
    conflict,
    perform,
    act,
    projectAction,
    approve,
  } = model
  if (!current || !state) return null
  const renderFileOperations = () => {
    if (!state || !current) return null
    return (
      !current.writebackIssue &&
      project?.fileOps?.length &&
      canTransition(status, 'approval') && (
        <div className="core-file-ops">
          <strong>{status === 'awaiting_approval' ? '拟在成员副本中执行' : '即将写入项目'}</strong>
          {project.directoryOps?.map((move) => (
            <details key={move.from}>
              <summary>
                移动目录 <code>{move.from}/</code> → <code>{move.to}/</code> · {move.files.length} 个文件
              </summary>
              <small>含 {move.dirs.length - 1} 个子目录。将移除旧目录，保留原目录结构。</small>
              {move.files.map((file) => (
                <div key={file}>
                  <code>{file}</code>
                </div>
              ))}
            </details>
          ))}
          {project.fileOps
            .filter((op) => !project.directoryOps?.some((d) => op.from.startsWith(`${d.from}/`)))
            .map((op) => (
              <div key={op.from}>
                {op.to
                  ? '重命名'
                  : status === 'awaiting_merge_approval' && writeback.display?.documents?.[op.from] !== null
                    ? '裁决后保留'
                    : '删除'}{' '}
                <code>{op.from}</code>
                {op.to && (
                  <>
                    {' '}
                    → <code>{op.to}</code>
                  </>
                )}
              </div>
            ))}
          <label className="core-option">
            <input
              type="checkbox"
              checked={!needsConsent}
              onChange={(e) => setConfirmed(e.target.checked ? approvalKey : '')}
            />
            我已核对上述文件操作
          </label>
        </div>
      )
    )
  }
  const renderApprovalToggle = () =>
    pinned && (
      <button
        type="button"
        className="approval-size"
        aria-expanded={!shortApproval}
        onClick={() => toggleApproval(!shortApproval)}
      >
        {shortApproval ? '展开审批' : '收起审批'}
      </button>
    )
  const renderResume = () =>
    !conflict &&
    canTransition(status, 'resume') && (
      <button type="button" disabled={busy || !online} className="core-primary" onClick={() => act('resume')}>
        <Play size={14} />
        继续
      </button>
    )
  const renderTestAction = () => {
    if (!state || !current) return null
    return (
      !conflict &&
      status === 'awaiting_test' && (
        <button
          type="button"
          disabled={busy || !online}
          className="core-primary"
          onClick={() =>
            project?.live
              ? perform(() =>
                  projectAction('test', {
                    expectedUpdatedAt: current.updatedAt,
                    subjectHash: state.subjectHash,
                  })
                )
              : act('test', { subjectHash: state.subjectHash })
          }
        >
          <Play size={14} />
          运行本地测试
        </button>
      )
    )
  }
  const renderCandidateRecovery = () => {
    if (!state || !current) return null
    return (
      !conflict &&
      !project?.live &&
      state.planning?.native &&
      state.planning.generateTests &&
      reason === 'ENGINE_ERROR' &&
      status === 'blocked' &&
      state.subjectHash &&
      !state.testResult && (
        <button
          type="button"
          disabled={busy || !online}
          title="从当前候选恢复，后续自动返工和视觉复核会使用剩余预算"
          onClick={() =>
            perform(() =>
              projectAction('test', {
                expectedUpdatedAt: current.updatedAt,
                subjectHash: state.subjectHash,
              })
            )
          }
        >
          <RefreshCw size={14} />
          恢复自动验收
        </button>
      )
    )
  }
  const renderPendingActions = () =>
    pending &&
    status !== 'planning' &&
    canTransition(status, 'pause') && (
      <button type="button" disabled={busy || !online} onClick={() => act('pause')}>
        <Pause size={14} />
        暂停
      </button>
    )
  const renderActiveControls = () => {
    if (!current) return null
    return (
      ['running', 'testing', 'reconnecting', 'queued', 'planning'].includes(status) && (
        <button
          type="button"
          disabled={!online || busy}
          onClick={async () => {
            if (!(await ask('停止所有未完成的编排任务？执行中的调用将等待退出回执，已发生的费用仍需核对。')))
              return
            void perform(async () => {
              const result = await core.stopAll()
              reportStops(
                '已请求停止 ' +
                  result.stopped.length +
                  ' 项，待确认 ' +
                  result.stopped.filter((s) => s.status === 'cancelling').length +
                  ' 项，写回中或待恢复 ' +
                  result.pendingWrites.length +
                  ' 项。'
              )
              return (await core.task(current.id)).task
            })
          }}
        >
          停止全部
        </button>
      )
    )
  }
  const renderNeedsRevision = () => {
    if (!current) return null
    return (
      !needsRevision &&
      !['awaiting_merge_approval', 'completed', 'rejected', 'failed', 'cancelled', 'cancelling'].includes(
        status
      ) && (
        <button
          type="button"
          disabled={busy || !online || !!current.writebackIssue}
          onClick={() => act('cancel')}
        >
          <Square size={13} />
          取消任务
        </button>
      )
    )
  }
  const renderScopeReview = () =>
    current &&
    state &&
    reason === 'SCOPE_REVIEW' && (
      <ScopeReview
        key={current.updatedAt}
        id={current.id}
        busy={busy || !online}
        submit={(fields) =>
          perform(() =>
            projectAction('scope', {
              ...fields,
              expectedUpdatedAt: current.updatedAt,
              planVersion: state.planVersion,
            })
          )
        }
      />
    )
  const renderRevisionActions = () => {
    if (!current) return null
    return (
      <>
        <Button
          type="button"
          disabled={busy || !online || !!current.writebackIssue}
          onClick={() => {
            setChange('')
            setLocalOnly(false)
            setEditing(current.updatedAt)
          }}
        >
          需要修改
        </Button>
        <Button
          variant="danger"
          busy={busy}
          type="button"
          disabled={busy || !online || !!current.writebackIssue}
          onClick={async () => {
            if (await ask('结束且不采纳这次交付？保留历史，不写入项目。')) await perform(() => approve(false))
          }}
        >
          结束且不采纳
        </Button>
      </>
    )
  }
  const renderRetest = () => {
    if (!state || !current) return null
    return (
      !conflict &&
      (project?.live || project?.projectTests || project?.pytest) &&
      (status === 'awaiting_merge_approval' ||
        (needsRevision &&
          ['PROJECT_INCOMPLETE', 'TEST_INCOMPLETE', 'BUILD_UNAVAILABLE'].includes(reason ?? ''))) && (
        <button
          type="button"
          title="只复测当前候选，重新构建并运行已选测试，不调用模型"
          disabled={busy || !online}
          onClick={() =>
            perform(() =>
              projectAction('test', {
                expectedUpdatedAt: current.updatedAt,
                subjectHash: state.subjectHash,
              })
            )
          }
        >
          <RefreshCw size={14} />
          仅重新验收
        </button>
      )
    )
  }
  const renderApprovalRoutes = () => {
    if (!state || !current) return null
    return (
      <>
        {!!current.channelSeats?.length && (
          <div className="approval-routes">
            {[...new Set(upcoming)].map((agent) => {
              const seat = current.channelSeats?.find((m) => m.agentId === agent)
              if (!seat) return <span key={agent}>{nameOf(agent)}</span>
              const model = seat.modelId ?? (agent.startsWith('neko:') ? agent.slice(5) : '')
              const effort = seat.reasoningEffort || model.match(/-(low|medium|high|xhigh)$/)?.[1]
              return (
                <span key={agent}>
                  <b>{seat.name ?? nameOf(agent)}</b> · {seat.driverId && `${seat.driverId} · `}
                  {model ? (seat.modelLabel ?? model) : '旧记录未保存型号'} ·{' '}
                  {effort ? strength(effort) : seat.modelId ? '默认档' : '旧记录未保存档位'}
                </span>
              )
            })}
            <span>
              计划最多 {state.policy.budgets.maxCalls} 次 ·{' '}
              {Math.ceil(state.policy.budgets.maxWallMs / 60000)} 分钟
            </span>
          </div>
        )}
        {fishPlan && (
          <p>
            百炼预算 {state.policy.budgets.maxCost ? `¥${state.policy.budgets.maxCost.amount}` : '未知'}
            ，授权最多 {maxFish} 次，{Math.ceil(state.policy.budgets.maxWallMs / 60000)}{' '}
            分钟内有效。实际扣费以账单为准。
          </p>
        )}
        {participants.some((id) => id.startsWith('neko:gemini-')) && (
          <p>猫猫使用本机 Antigravity 的 Gemini 额度。</p>
        )}
        {participants.includes('codex') && <p>Codex 使用本机 ChatGPT 订阅额度。</p>}
      </>
    )
  }
  const renderApprovalButton = () => {
    if (!state) return null
    const approvalCaption = () => {
      if (writeback.view?.review) return '确认最终差异并写入'
      if (status !== 'awaiting_approval') return project ? '确认并写入项目' : '确认交付'
      if (state.planning?.native) return '授权原生执行'
      if (project?.live) return '授权执行项目脚本'
      if (state.replans?.length) return '确认修订并继续'
      if (automation?.autoDeliver) return '授权执行与自动写入'
      return fishPlan ? '授权并执行' : '确认执行'
    }
    return (
      <ApprovalAction
        accept
        label={approvalCaption()}
        icon={<Check size={15} />}
        disabled={
          busy ||
          !online ||
          needsConsent ||
          needsExtras ||
          needsBatches ||
          model.verification.pending ||
          model.typePreview?.pending ||
          writeback.blocked
        }
        onClick={() => perform(() => approve(true))}
      />
    )
  }
  if (inline) {
    const checks =
      state.evidence
        .slice()
        .reverse()
        .find(
          (e) =>
            e.validity === 'valid' &&
            e.gateId === 'targeted' &&
            (e.planVersion === undefined || e.planVersion === state.planVersion) &&
            e.subject?.treeHash === state.subjectHash
        )?.checks ?? []
    const tests = companionSummary(checks)
    const limited =
      checks.some((c) => c.kind !== 'companion' && (c.status === 'partial' || c.status === 'unavailable')) ||
      checks.some(
        (c) =>
          c.kind === 'text' &&
          !checks.some(
            (other) =>
              other.file === c.file && other.kind !== 'text' && other.kind !== 'companion' && other.passed
          )
      )
    return (
      <section className="n-merge-actions" aria-label="审阅并写入">
        <div>
          <strong>待写入 {project?.files.length} 个文件</strong>
          <span>
            {tests || '未运行行为测试'}
            {limited && ' · 静态检查范围有限'}
          </span>
        </div>
        <TypePreview model={model} />
        {model.error && <p role="alert">{model.error}</p>}
        <div className="core-actions">
          {editing !== current.updatedAt && renderRevisionActions()}
          <RevisionEditor model={model} />
          {editing !== current.updatedAt && renderApprovalButton()}
        </div>
      </section>
    )
  }
  return (
    <div
      tabIndex={-1}
      data-step="actions"
      className={pinned ? 'pinned-approval' : undefined}
      data-collapsed={pinned && shortApproval}
    >
      {renderApprovalToggle()}
      <TaskSection task={current} part="Approval">
        {status === 'awaiting_approval' && renderApprovalRoutes()}
        {renderScopeReview()}
        <VerificationReview model={model} />
        {writeback.loading && <p role="status">正在核对写入文件…</p>}
        {writeback.error && <p role="alert">{writeback.error}</p>}
        {writeback.view?.pending && (
          <MergePanel
            key={writeback.view.diskHash}
            state={state}
            external={writeback.view.pending}
            disabled={busy || !online}
            resolve={writeback.resolve}
          />
        )}
        {writeback.view?.review && (
          <div className="core-file-ops" role="status">
            <strong>{mergeNotice(writeback.view)}</strong>
            <p>原验收只覆盖任务候选。请在差异面板核对磁盘版本和最终版本，合并后未重新运行测试。</p>
            <code>最终版本 {writeback.view.review.subjectHash.slice(0, 12)}</code>
          </div>
        )}
        {(writeback.view?.diskHash || writeback.error) && (
          <button type="button" disabled={busy || !online} onClick={writeback.refresh}>
            <RefreshCw size={14} /> 重新核对磁盘文件
          </button>
        )}
        <div className="core-actions">
          {renderNeedsRevision()}
          {renderActiveControls()}
          {stopReport && (
            <small aria-live="polite" aria-atomic="true">
              {stopReport}
            </small>
          )}
          {renderPendingActions()}
          {renderRetest()}
          {renderCandidateRecovery()}
          {renderTestAction()}
          {renderResume()}
          <ExtraFiles model={model} />
          {renderFileOperations()}
          {status === 'awaiting_merge_approval' && editing !== current.updatedAt && renderRevisionActions()}
          {status === 'awaiting_merge_approval' && <RevisionEditor model={model} />}
          {!conflict &&
            editing !== current.updatedAt &&
            canTransition(status, 'approval') &&
            renderApprovalButton()}
        </div>
      </TaskSection>
    </div>
  )
}
