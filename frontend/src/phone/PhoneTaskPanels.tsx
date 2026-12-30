import { memo, useMemo, useState } from 'react'
import { StatusBadge } from '../shared/StatusBadge'
import { ApprovalAction, ApprovalCard, StepProgress } from '../shared/TaskCards'
import { keyedRows } from '../viewValues'
import { fileDiff, label, member } from './phoneValues'
import type { Clock, Rights, Task, TaskActions } from './types'

const done = (status: string) => ['succeeded', 'completed', 'passed'].includes(status)
function Plan({ task }: { task: Task }) {
  if (!task.nodes.length) return null
  return (
    <>
      <h2>成员分工</h2>
      <div>
        {keyedRows(task.nodes).map(({ item, rowKey }) => (
          <div
            key={rowKey}
            className={done(item.status) ? 'step done' : item.status === 'running' ? 'step live' : 'step'}
          >
            <div className="row">
              <strong>{member(task, item.member)}</strong>
              <small>{label(item.status)}</small>
            </div>
            <p>{item.goal}</p>
            {!!item.files?.length && <small>{item.files.join(' · ')}</small>}
          </div>
        ))}
      </div>
    </>
  )
}

export const Progress = memo(function Progress({ task, time }: { task: Task; time: Clock }) {
  const total = task.nodes.length
  const count = task.nodes.filter((node) => done(node.status)).length
  const names = ['输入', '输出', '缓存命中']
  return (
    <>
      <div className="hero">
        <div className="row">
          <span>计划 v{task.version}</span>
          <StatusBadge
            className="badge"
            status={task.status}
            label={label(task.status)}
            attention={!!task.gate}
          />
        </div>
        <h1>{task.title}</h1>
        <StepProgress compact done={count} total={total} />
        <div className="row">
          <span>{total ? `${count} / ${total} 步已完成` : '生成计划中'}</span>
          <span>{time(task.updatedAt)} 更新</span>
        </div>
      </div>
      <details>
        <summary>任务需求</summary>
        <p>{task.command}</p>
      </details>
      <Plan task={task} />
      <h2>用量 · Token</h2>
      <div className="stats">
        {task.usage.map((value, index) => (
          <div key={names[index]}>
            <small>{names[index]}</small>
            <strong>{value?.toLocaleString('zh-CN') ?? '—'}</strong>
          </div>
        ))}
      </div>
      <small>
        调用 {task.calls} / {task.maxCalls} 次　·　— 表示未上报
      </small>
      {!!task.activity.length && <h2>成员动态</h2>}
      {keyedRows(task.activity).map(({ item, rowKey }) => (
        <div className="log" key={rowKey}>
          <div className="row">
            <strong>{member(task, item.member)}</strong>
            <small>
              {label(item.status)} · {time(item.at)}
            </small>
          </div>
          {item.summary && <p>{item.summary}</p>}
          {item.quota != null && <small>剩余额度 {item.quota}%</small>}
        </div>
      ))}
      {!!task.events.length && <h2>最近进展</h2>}
      {keyedRows(
        task.events.filter(
          (event, index, rows) => !index || event.phone || rows[index - 1].status !== event.status
        )
      ).map(({ item, rowKey }) => (
        <div className="row" key={rowKey}>
          <p>
            {item.phone ? '手机 · ' : ''}
            {item.status ? label(item.status) : '进度更新'}
          </p>
          <small>{time(item.at)}</small>
        </div>
      ))}
    </>
  )
})
const checks: Record<string, string> = {
  delivery: '交付检查',
  node_test: 'Node 测试',
  browser_test: '浏览器验收',
  build: '构建',
  project_test: '项目测试',
  python_test: 'Python 测试',
  review: '独立审查',
}
type ApprovalProps = { task: Task; rights: Rights; disabled: boolean; actions: TaskActions }
function Revise({ task, disabled, actions, close }: Omit<ApprovalProps, 'rights'> & { close: () => void }) {
  const [text, edit] = useState('')
  const [local, narrow] = useState(!!task.amendFinal)
  const final = !!task.amendFinal && (!task.amend || local)
  const note = text.trim()
  const detail = final ? '仅重做最终文字，保留上游结果。' : '按原有范围重新核对整份计划。'
  const submit = () => {
    const gate = task.gate
    if (
      disabled ||
      !gate?.digest ||
      gate.gate !== 'merge' ||
      !note ||
      note.length > 2000 ||
      !(final ? task.amendFinal : task.amend)
    )
      return
    actions.ask(
      '退回修改？',
      `${task.title} · v${task.version}\n${detail}调用上限保持不变。新计划仍须确认。\n\n${note}`,
      () => {
        void actions.perform('/amend', {
          id: task.id,
          version: task.version,
          updatedAt: task.updatedAt,
          digest: gate.digest,
          scope: final ? 'final' : 'all',
          note,
          nonce: actions.nonce(),
        })
      }
    )
  }
  return (
    <div className="revision-phone">
      <label htmlFor="revise-note">修改意见</label>
      <textarea
        id="revise-note"
        disabled={disabled}
        required
        rows={4}
        maxLength={2000}
        placeholder="说明要修改的地方和需要保留的内容"
        value={text}
        onChange={(e) => edit(e.currentTarget.value)}
      />
      {task.amend && task.amendFinal && (
        <label>
          <input
            type="checkbox"
            checked={final}
            disabled={disabled}
            onChange={(e) => narrow(e.currentTarget.checked)}
          />
          只修改最终文字
        </label>
      )}
      <small>{detail}保留原稿和调用上限，确认新计划后再执行。</small>
      <div className="review-actions">
        <button type="button" disabled={disabled} onClick={close}>
          返回核对
        </button>
        <button type="button" className="primary" disabled={disabled || !note} onClick={submit}>
          提交修改意见
        </button>
      </div>
    </div>
  )
}

export const Approval = memo(function Approval({ task, rights, disabled, actions }: ApprovalProps) {
  const [editing, setEditing] = useState(false)
  const gate = task.gate
  if (!gate)
    return (
      <>
        <p className="kicker">审批 · 计划 v{task.version}</p>
        <h1>暂时没有待审批的事项</h1>
        <p>
          {task.title} · {label(task.status)}
        </p>
      </>
    )
  const { ask, nonce, perform } = actions
  const plan = gate.gate === 'plan'
  const accept = plan ? '确认执行' : gate.write ? '写入项目文件' : '确认交付'
  const reject = plan ? '取消计划' : '结束且不采纳'
  const effect = plan
    ? `按当前分工发送需求和相关文件，任务最多调用 ${task.maxCalls} 次。`
    : gate.write
      ? '将候选写入项目。请先在 Diff 核对文件。'
      : '确认当前文字结果并完成任务。'
  const canDecide = !!rights.approve && (!rights.planOnly || (plan && !gate.reason))
  const canAccept = canDecide && !!gate.digest && !gate.reason && (!gate.write || !!rights.write)
  const canRevise =
    !plan && !!gate.digest && !!rights.amend && !rights.planOnly && (task.amend || !!task.amendFinal)
  function decide(decision: 'approve' | 'reject') {
    if (disabled || !gate || !canDecide || (decision === 'approve' && !canAccept)) return
    const title = decision === 'approve' ? accept : reject
    ask(
      `${title}？`,
      task.title +
        ' · v' +
        task.version +
        '\n' +
        (decision === 'approve' ? effect : '任务将结束，不会写入项目。'),
      () =>
        perform('/approve', {
          id: task.id,
          gate: gate.gate,
          version: task.version,
          digest: gate.digest,
          updatedAt: task.updatedAt,
          decision,
          nonce: nonce(),
        })
    )
  }
  return (
    <ApprovalCard
      compact
      plan={plan}
      version={task.version}
      status={label(task.status)}
      effect={gate.reason || effect}
    >
      <strong>{task.title}</strong>
      <p>{task.command}</p>
      {gate.digest && (
        <details className="approval-meta">
          <summary>版本核对信息</summary>
          <small className="approval-digest">
            {plan ? '计划' : '候选'}摘要 · {gate.digest.slice(0, 12)}
          </small>
        </details>
      )}
      {plan && <Plan task={task} />}
      {!!task.targets?.length && <p>目标文件　{task.targets.join('、')}</p>}
      {!!task.references?.length && <p>只读参考　{task.references.join('、')}</p>}
      {!!task.checks.length && (
        <div className="approval-checks">
          {keyedRows(task.checks).map(({ item, rowKey }) => (
            <small key={rowKey} className={item.status === 'passed' ? 'ok' : ''}>
              {checks[item.name] || item.name} · {label(item.status)}
            </small>
          ))}
        </div>
      )}
      {!plan && !task.targets && !!task.files.length && <p>{task.files[0].content}</p>}
      {canRevise && editing ? (
        <Revise task={task} disabled={disabled} actions={actions} close={() => setEditing(false)} />
      ) : (
        (canDecide || canRevise) && (
          <div className="review-actions">
            {canDecide && (
              <ApprovalAction
                compact
                accept={false}
                label={reject}
                disabled={disabled}
                onClick={() => decide('reject')}
              />
            )}
            {canRevise && (
              <button type="button" disabled={disabled} onClick={() => setEditing(true)}>
                需要修改
              </button>
            )}
            {canAccept && (
              <ApprovalAction
                compact
                accept
                label={accept}
                disabled={disabled}
                onClick={() => decide('approve')}
              />
            )}
          </div>
        )
      )}
    </ApprovalCard>
  )
})

type FilePair = Task['files'][number]

function Changes({ before, content }: FilePair) {
  const hunks = useMemo(() => fileDiff(before, content), [before, content])
  if (!hunks)
    return (
      <>
        <p>改动较多，已切换到原文与候选对照。</p>
        <details>
          <summary>原文件</summary>
          <pre>{before}</pre>
        </details>
        <details>
          <summary>候选文件</summary>
          <pre>{content}</pre>
        </details>
      </>
    )
  if (!hunks.length) return <p>无变化</p>
  return hunks.map(({ oldStart, oldLines, newStart, newLines, lines }) => {
    const groups: { kind: string; text: string[] }[] = []
    for (const line of lines) {
      const kind = line[0] === '+' ? 'add' : line[0] === '-' ? 'del' : 'context'
      let current = groups.at(-1)
      if (!current || current.kind !== kind) {
        current = { kind, text: [] }
        groups.push(current)
      }
      current.text.push(
        kind === 'del'
          ? `− ${line.slice(1)}`
          : kind === 'add'
            ? `+ ${line.slice(1)}`
            : line.startsWith('\\')
              ? '  末行无换行符'
              : line
      )
    }
    return (
      <details className="patch-block" key={`${oldStart}-${newStart}`} open={hunks.length <= 2}>
        <summary>
          原文 {oldStart} 行起（{oldLines} 行） → 候选 {newStart} 行起（{newLines} 行）
        </summary>
        {keyedRows(groups, (g) => g.kind).map(({ item, rowKey }) => (
          <pre key={rowKey} className={item.kind}>
            {item.text.join('\n')}
          </pre>
        ))}
      </details>
    )
  })
}
function FileReview({ item, single }: { item: FilePair; single: boolean }) {
  const [expanded, expand] = useState(single)
  return (
    <details open={expanded} onToggle={(event) => expand(event.currentTarget.open)}>
      <summary>{item.file}</summary>
      {expanded && <Changes {...item} />}
    </details>
  )
}
export const Diff = memo(function Diff({ task }: { task: Task }) {
  return (
    <>
      <p className="kicker">Diff · 计划 v{task.version}</p>
      <h1>候选变更</h1>
      {task.partial && <p>内容较大，请在桌面查看完整版本。</p>}
      {!task.files.length && !task.partial && <p>生成交付候选后，这里会显示变更。</p>}
      {task.files.map((item) => (
        <FileReview key={item.file} item={item} single={task.files.length === 1} />
      ))}
    </>
  )
})
