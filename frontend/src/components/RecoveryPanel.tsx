import { ensureValue } from '../viewValues'
import { createContext, useContext, useState } from 'react'
import { History, WifiOff, CircleHelp, CircleCheck, GitPullRequest, FileWarning } from 'lucide-react'
import { nameOf, reasons, revisionTitle, revisionCause, type Task, type PlanChange } from '../services/core'

type Props = {
  task: Task
  disabled: boolean
  recover: (body: object) => void
  replan: (reviewer?: string) => void
}
const Recovery = createContext<Props | null>(null)
const time = (value?: string) => (value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '')

function Progress({ mode }: { mode: string }) {
  const { task, disabled, recover } = ensureValue(useContext(Recovery), 'Recovery')
  const s = task.orchestration
  const [confirmed, confirm] = useState(false)
  const calls = s.invocations.filter((c) => c.status === 'unknown')
  const nodes = s.plan?.nodes ?? []
  const kept = nodes.filter((n) => s.nodeStates[n.id]?.status === 'succeeded')
  const history = s.decisions?.filter((d) => d.kind === 'recovery') ?? []
  const last = history.at(-1)
  const attached = new Set(
    s.decisions?.filter((d) => d.kind === 'flightReattached').map((d) => d.invocationId)
  )
  const returned = s.invocations.filter((c) => attached.has(c.id) && c.status === 'succeeded').length
  const cancelling = s.status === 'cancelling'
  const pending = s.invocations.some((c) => c.status === 'running')
  const left =
    s.policy.budgets.maxCalls - s.invocations.filter((c) => c.reason !== 'INTENT_INTERRUPTED').length
  if (mode === 'history' || (mode !== 'confirm' && task.replan?.changed.length))
    return last ? (
      <p className="core-restored">
        <History size={15} /> {last.actor === 'engine' ? '已自动恢复' : '已确认续跑'} · {time(last.resumedAt)}
        {last.kept?.length ? ` · 保留 ${last.kept.length} 个已完成步骤` : ''}
        {!!returned && <span>已收回 {returned} 次原调用的结果</span>}
        {s.invocations.some((c) => c.receiptSource === 'codex_thread_read') && (
          <span>已从 Codex 原会话核对最终回复 · 未重新生成</span>
        )}
        {last.phase === 'testing' && ' · 继续验收原候选'}
      </p>
    ) : null
  const manual = mode === 'confirm'
  const renderCoreOption = () => {
    return manual ? (
      <>
        <p>原调用结果无法确认，已暂停自动重试。请先在对应成员的服务中核对执行状态和费用。</p>
        <ul>
          {calls.map((c) => (
            <li key={c.id}>
              <strong>{nameOf(c.agentId)}</strong> ·{' '}
              {nodes.find((n) => n.id === c.nodeId)?.goal ?? '生成计划'}
              <small>
                {time(c.startedAt)} · 调用 {c.id}
              </small>
              {c.requestId && <small>供应商请求号 · {c.requestId}</small>}
            </li>
          ))}
        </ul>
        <p>有逐笔凭据时，可先在下方「资源账本」中核对用量和费用。</p>
        <p>
          {cancelling
            ? '确认后结束本地任务，保留待结算记录。'
            : '只补跑未完成的步骤。旧调用仍可能计费，新调用会占用原预算。剩余 ' +
              Math.max(left, 0) +
              ' 次调用。'}
        </p>
        {pending ? (
          <p>正在等待其他调用结束…</p>
        ) : (
          <>
            <label className="core-option">
              <input type="checkbox" checked={confirmed} onChange={(e) => confirm(e.target.checked)} />
              已核对并确认以上调用均已停止
            </label>
            <button
              type="button"
              className="core-primary"
              disabled={disabled || !confirmed || (!cancelling && left < calls.length)}
              onClick={() =>
                recover({
                  decision: cancelling ? 'stop' : 'retry',
                  confirmedStopped: true,
                  invocationIds: calls.map((c) => c.id),
                })
              }
            >
              {cancelling ? '确认结束任务' : '从断点继续'}
            </button>
          </>
        )}
      </>
    ) : mode === 'confirmed' ? (
      <>
        <p>已核对旧调用，未收到可交付的结果。继续会使用剩余预算发起新调用。</p>
        <button
          type="button"
          className="core-primary"
          disabled={disabled || left < 1}
          onClick={() => recover({ decision: 'retry' })}
        >
          从断点继续
        </button>
      </>
    ) : mode === 'retry' ? (
      <>
        <p>
          {s.checkpoint?.cause === 'busy'
            ? '原会话仍有写入者，本次没有提交模型请求。等占用结束后可续接。'
            : '自动重连仍未成功，确认网络可用后可继续当前步骤。'}
        </p>
        <button
          type="button"
          className="core-primary"
          disabled={disabled}
          onClick={() => recover({ decision: 'retry' })}
        >
          重新连接并继续
        </button>
      </>
    ) : (
      <p aria-live="polite" aria-atomic="true">
        恢复后会核对原计划和文件，只继续未完成的部分。
      </p>
    )
  }
  return (
    <section className="core-automation core-recovery" aria-label="断点恢复">
      <h3>
        <span>
          {manual ? (
            <CircleHelp size={17} />
          ) : mode === 'confirmed' ? (
            <CircleCheck size={17} />
          ) : (
            <WifiOff size={17} />
          )}
          {manual
            ? '需要核对上次调用'
            : mode === 'confirmed'
              ? '调用已核对'
              : mode === 'retry'
                ? '进度已保存'
                : s.checkpoint?.cause === 'restart'
                  ? '正在恢复进度'
                  : '正在等待网络恢复'}
        </span>
        {nodes.length > 0 && (
          <small>
            已完成 {kept.length} / {nodes.length} 步
          </small>
        )}
      </h3>
      {!!kept.length && <p>已保留 · {kept.map((n) => n.writeScope.join('、') || n.goal).join('、')}</p>}
      {renderCoreOption()}
    </section>
  )
}

function RevisionTrail() {
  const { task } = ensureValue(useContext(Recovery), 'Recovery')
  const s = task.orchestration
  const history = s.revisionHistory ?? []
  if (!history.length) return null
  const describe = (id: string) => {
    if (id === 'planning') return '规划与验收用例'
    const n = s.plan?.nodes.find((n) => n.id === id)
    const owner = s.handoffs?.[id]?.to ?? s.assignments?.[id]
    return (owner ? `${nameOf(owner)} · ` : '') + (n?.writeScope.join('、') || n?.goal || id)
  }
  return (
    <section className="core-automation core-recovery" aria-label="原任务修订记录">
      <h3>
        <span>
          <History size={17} /> 自动修订
        </span>
        <small>本任务内 · {history.length} 次</small>
      </h3>
      {[...history].reverse().map((r, i) => (
        <details key={r.at} open={i === 0 && s.status !== 'completed'}>
          <summary>
            {history.length - i} ·{' '}
            {r.kind === 'proposal' && s.status !== 'awaiting_approval' ? '生成续作方案' : revisionTitle(r)} ·{' '}
            {revisionCause(r.reason)}
          </summary>
          <small>
            {time(r.at)} · {r.planVersion ? `计划 v${r.planVersion}` : '首次规划'}
          </small>
          {!!r.kept.length && <p>保留 · {r.kept.map(describe).join('，')}</p>}
          <p>{r.rerun.length ? `重新执行 · ${r.rerun.map(describe).join('，')}` : '仅重新验收'}</p>
          {r.feedback && <p>{r.feedback}</p>}
          {r.checkpoint && (
            <details>
              <summary>
                检查点 {r.checkpointRound} · {r.kind === 'rollback' ? '已恢复候选文件' : '返工前的候选文件'}
              </summary>
              {Object.values(r.checkpoint).map((id) =>
                Object.entries(s.attempts.find((a) => a.id === id)?.files ?? {}).map(([file, content]) => (
                  <details key={id + file}>
                    <summary>{file}</summary>
                    <pre>{content}</pre>
                  </details>
                ))
              )}
            </details>
          )}
        </details>
      ))}
    </section>
  )
}

function PlanUpdate() {
  const { task, disabled, replan } = ensureValue(useContext(Recovery), 'Recovery')
  const s = task.orchestration
  const hint = task.replan
  const history = s.replans ?? []
  const last = history.at(-1)
  const change = hint ?? last
  if (!change) return null
  if (hint?.rebuildPlan)
    return (
      <section className="core-automation core-recovery" aria-label="重新规划">
        <h3>
          <span>
            <FileWarning size={17} /> 规划需要修订
          </span>
        </h3>
        <p>{revisionCause(hint.reason)}。保留当前任务、原需求、附件和调用记录。</p>
        {hint.limit ? (
          <p>{reasons[hint.limit]}</p>
        ) : (
          <>
            <p>
              使用剩余预算调用一次规划成员
              {hint.renewal?.resetClock
                ? `，重新计时 ${Math.round(hint.renewal.maxWallMs / 60000)} 分钟`
                : ''}
              。新计划仍需确认。
            </p>
            <button type="button" className="core-primary" onClick={() => replan()} disabled={disabled}>
              在本任务重新规划
            </button>
          </>
        )}
      </section>
    )
  const name = (id: string) => {
    const node = s.plan?.nodes.find((n) => n.id === id)
    return node?.writeScope.join('、') || node?.goal || (id === 'contract' ? '统一接口约定' : id)
  }
  const currentFiles = [...new Set(history.flatMap((item) => item.changed))]
  const changedTest = s.project?.test && currentFiles.includes(s.project.test)
  const description = (item: PlanChange) => (
    <>
      {item.strategy === 'hybrid' && (
        <p>
          两项实现未通过联合验收。先由一位成员统一接口和数据格式，再按原分工并行开发。新增的设计步骤占用一次调用。
        </p>
      )}
      {!!item.changed.length && <p>文件变动 · {item.changed.join('、')}</p>}
      {item.renewal && (
        <p>
          保留已完成步骤，累计调用上限调整为 {item.renewal.maxCalls} 次
          {item.renewal.resetClock
            ? `，确认后重新计时 ${Math.round(item.renewal.maxWallMs / 60000)} 分钟`
            : ''}
          。金额和 Token 上限保持不变。
        </p>
      )}
      {item.from && item.to && (
        <p>
          负责人 · {nameOf(item.from)} → {nameOf(item.to)}
        </p>
      )}
      <ul>
        {!!item.kept.length && <li>保留 · {item.kept.map(name).join('、')}</li>}
        <li>
          {item.rerun.length
            ? `重新执行 · ${item.rerun.map(name).join('、')}`
            : '只重新验收，无需再次调用成员'}
        </li>
      </ul>
    </>
  )
  const reviewing = !hint && s.status === 'awaiting_approval'
  const renderH3HintFileWarning = () => {
    return (
      <h3>
        <span>
          {hint ? <FileWarning size={17} /> : <GitPullRequest size={17} />}
          {hint
            ? change.reviewOnly
              ? '候选已保留 · 仅重试审查'
              : change.renewal
                ? '继续未完成的工作'
                : change.strategy
                  ? '需要调整步骤'
                  : change.replace
                    ? '需要调整分工'
                    : '需要重新核对文件'
            : reviewing
              ? '请确认修订计划'
              : '计划调整记录'}
        </span>
        <small>
          {hint
            ? `已调整 ${history.filter((item) => item.reason !== 'USER_AMENDMENT').length} / 2 次`
            : `v${last?.fromVersion} → v${s.planVersion}`}
        </small>
      </h3>
    )
  }
  const renderCorePrimary = () => {
    return (
      <>
        {change.replace && <p>{reasons[change.reason] ?? change.reason}</p>}
        {hint && !!change.changed.length && (
          <p>先核对下列文件变化，写入已暂停。再核对修订计划中的保留步骤和剩余预算，确认后才执行。</p>
        )}
        {hint && !!change.changed.length && s.failureReason === 'OUTPUT_LIMIT' && (
          <p>上次输出达到上限。更新文件后请缩小单步交付范围，避免再次超限。</p>
        )}
        {change.reason === 'USER_AMENDMENT' && (
          <p>补充需求 · {change.feedback}。原验收测试继续执行，请人工核对新增要求。</p>
        )}
        {description(change)}
        {hint ? (
          hint.limit ? (
            <p role="alert">{reasons[hint.limit]}</p>
          ) : (
            <>
              <p>生成修订不会调用模型或写入项目，确认计划后才执行。</p>
              <button className="core-primary" type="button" onClick={() => replan()} disabled={disabled}>
                {hint.reviewOnly ? '重试审查 · 查看计划' : '生成修订计划'}
              </button>
              {hint.reviewers?.map((id) => (
                <button type="button" key={id} disabled={disabled} onClick={() => replan(id)}>
                  改请{nameOf(id)}审查
                </button>
              ))}
            </>
          )
        ) : (
          <>
            <p>
              {change.automatic && s.policy.automation?.autoDeliver
                ? '确认后在当前任务继续，所有验收通过后自动交付。'
                : s.project
                  ? '确认后按新计划验收，写入项目前仍需你确认。'
                  : '确认后按新分工执行，完成后由你核对交付内容。'}
            </p>
            {changedTest && <p role="alert">测试脚本已改变。运行前请核对下方的最新内容。</p>}
            {currentFiles.map((file) => (
              <details key={file}>
                <summary>核对当前文件 · {file}</summary>
                <pre>{s.project?.source?.[file] ?? '文件已移除，确认后将按原范围重新生成。'}</pre>
              </details>
            ))}
          </>
        )}
      </>
    )
  }
  return (
    <section className="core-automation core-recovery core-replan" aria-label="计划调整">
      {renderH3HintFileWarning()}
      {(hint || reviewing) && renderCorePrimary()}
      {history
        .slice()
        .reverse()
        .map((item) => (
          <details key={item.fromVersion}>
            <summary>
              v{item.fromVersion} → v{item.fromVersion + 1} ·{' '}
              {item.reason === 'USER_AMENDMENT'
                ? '补充需求'
                : item.renewal
                  ? '续作与预算'
                  : item.strategy
                    ? '增加接口设计'
                    : item.replace
                      ? '调整分工'
                      : '更新项目文件'}
            </summary>
            {item.previousPlan && (
              <details>
                <summary>原计划 · v{item.fromVersion}</summary>
                <ol>
                  {item.previousPlan.nodes.map((n) => (
                    <li key={n.id}>
                      {n.goal} {n.writeScope?.join(' · ')}
                    </li>
                  ))}
                </ol>
              </details>
            )}
            {description(item)}
            {item.feedback && <p>{item.feedback}</p>}
            {Object.entries(item.previous ?? {}).map(([path, content]) => (
              <details key={path}>
                <summary>上一版候选 · {path}</summary>
                <pre>{content}</pre>
              </details>
            ))}
          </details>
        ))}
    </section>
  )
}

// Only the display mode enters OpenUI. Commands and invocation IDs come from the current task.

export default function RecoveryPanel(props: Props) {
  const { status, invocations, checkpoint } = props.task.orchestration
  const mode =
    status === 'reconnecting'
      ? 'waiting'
      : ['blocked', 'cancelling'].includes(status) && invocations.some((c) => c.status === 'unknown')
        ? 'confirm'
        : status === 'blocked' && checkpoint?.cause === 'confirmed'
          ? 'confirmed'
          : status === 'blocked' && (checkpoint?.cause === 'network' || checkpoint?.cause === 'busy')
            ? 'retry'
            : 'history'
  return (
    <Recovery.Provider value={props}>
      {props.task.replan || props.task.orchestration.replans?.length ? <PlanUpdate /> : null}
      <Progress key={mode === 'confirm' ? props.task.updatedAt : mode} mode={mode} />
      {!!props.task.orchestration.revisionHistory?.length && (
        <details>
          <summary>查看修订历史 · {props.task.orchestration.revisionHistory.length} 条</summary>
          <RevisionTrail />
        </details>
      )}
    </Recovery.Provider>
  )
}
