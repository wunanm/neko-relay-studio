import { memo } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { ApprovalAction, ApprovalCard, StepProgress } from '../shared/TaskCards'
import { keyedRows } from '../viewValues'
import { $ } from './dom'
import { diffLines, label, member, renderRequest } from './phoneTask.js'
import type { Clock, Rights, Snapshot, Task, TaskActions } from './types'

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

function Progress({ task, time }: { task: Task; time: Clock }) {
  const total = task.nodes.length
  const count = task.nodes.filter((node) => done(node.status)).length
  const names = ['输入', '输出', '缓存命中']
  return (
    <>
      <div className="hero">
        <div className="row">
          <span>计划 v{task.version}</span>
          <span className={task.gate ? 'badge waiting' : 'badge'}>{label(task.status)}</span>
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
            {label(item.status)}
          </p>
          <small>{time(item.at)}</small>
        </div>
      ))}
    </>
  )
}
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
const Approval = memo(function Approval({ task, rights, disabled, actions }: ApprovalProps) {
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
  const canAccept = canDecide && !gate.reason && (!gate.write || !!rights.write)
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
        <small className="approval-digest">
          {plan ? '计划' : '候选'}摘要 · {gate.digest.slice(0, 12)}
        </small>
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
      {canDecide && (
        <div className="row">
          <ApprovalAction
            compact
            accept={false}
            label={reject}
            disabled={disabled}
            onClick={() => decide('reject')}
          />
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
      )}
    </ApprovalCard>
  )
})

function Diff({ task }: { task: Task }) {
  return (
    <>
      <p className="kicker">Diff · 计划 v{task.version}</p>
      <h1>候选变更</h1>
      {task.partial && <p>内容较大，请在桌面查看完整版本。</p>}
      {!task.files.length && !task.partial && <p>生成交付候选后，这里会显示变更。</p>}
      {task.files.map(({ file, before, content }) => {
        const { start, end, old, next } = diffLines(before, content)
        return (
          <details key={file} open={task.files.length === 1}>
            <summary>{file}</summary>
            {!old.length && !next.length && <p>无变化</p>}
            {!!start && <small>前 {start} 行相同</small>}
            {!!old.length && <pre className="del">{old.map((line) => `− ${line}`).join('\n')}</pre>}
            {!!next.length && <pre className="add">{next.map((line) => `+ ${line}`).join('\n')}</pre>}
            {!!end && <small>后 {end} 行相同</small>}
          </details>
        )
      })}
    </>
  )
}

const pending = (task: { status: string }) =>
  ['awaiting_approval', 'awaiting_merge_approval'].includes(task.status)
export function phoneTask(actions: TaskActions) {
  const progress = createRoot($('#progress')),
    approval = createRoot($('#approval')),
    diff = createRoot($('#diff'))
  let mode: { task: Task; rights: Rights } | undefined
  let disabled = true
  function showApproval() {
    approval.render(
      mode ? <Approval {...mode} key={mode.task.id} actions={actions} disabled={disabled} /> : null
    )
  }
  return {
    clear() {
      mode = undefined
      disabled = true
      flushSync(() => {
        progress.render(null)
        approval.render(null)
        diff.render(null)
      })
    },
    controls(value: boolean) {
      if (value === disabled) return
      disabled = value
      if (mode) flushSync(showApproval)
    },
    render(task: Task, next: Snapshot, previous: Snapshot | null) {
      const { rights, tasks } = next
      mode = { task, rights }
      $('#tasks').replaceChildren(
        ...tasks.map(
          (item) =>
            new Option(
              pending(item) ? `待审批 · ${item.title}` : item.title,
              item.id,
              false,
              item.id === task.id
            )
        )
      )
      if (previous?.task?.id !== task.id) $('#order textarea').value = ''
      flushSync(() => {
        progress.render(<Progress key={task.id} task={task} time={actions.time} />)
        showApproval()
        diff.render(<Diff key={task.id} task={task} />)
      })
      $('[data-page=approval]').classList.toggle('pending', tasks.some(pending))
      renderRequest(task, rights)
      for (const item of tasks) {
        const last = previous?.tasks.find((old) => old.id === item.id)
        if (last?.status !== item.status && (last || !previous))
          actions.notice(`${item.title} · ${label(item.status)}`)
      }
    },
  }
}
