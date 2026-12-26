import { useCallback } from 'react'
import { useLayoutOnChange } from '../useOnChange'
import { scrollByKey, useScrollRegion } from '../services/scrollRegion'
import { ensureValue } from '../viewValues'
import { useRef, useState } from 'react'
import {
  ArrowDown,
  ArrowUpRight,
  Check,
  Columns2,
  Expand,
  FileDiff,
  Pause,
  Play,
  TerminalSquare,
} from 'lucide-react'
import {
  clock,
  operation,
  lastCall,
  latestSubmission,
  liveCall,
  person,
  workspaceOf,
  graphPoints,
  type Call,
} from '../services/observe'
import { coreLabel, reasons, stepTitle, toolTitle, type Task } from '../services/core'
import { SpeakerAvatar } from './NekoIcons'
import './Watch.css'

type StreamProps = {
  history: (id: string) => void
  task: Task
  online: boolean
  previews: Record<string, string>
  openDiff: (file: string, attempt?: string) => void
}
const channels = {
  stream: '接收',
  message: '回复',
  stdout: '输出',
  command: '执行',
  exit: '返回',
  tool: '函数',
  limit: '限流',
}
type Row = {
  channel?: keyof typeof channels
  callId?: string
  seq?: number
  at: string
  tag: string
  message: string
  status: string
}
const stages: Record<string, string> = {
  planner: '规划',
  plan_repair: '修正规划',
  review: '审查',
  visual_review: '视觉验收',
}
function rowsFor(calls: Call[], previews: StreamProps['previews']) {
  const rows: Row[] = []
  for (const c of calls) {
    const tag = stages[c.kind] ?? stepTitle(c.nodeId)
    const resolveMessage2 = () => {
      return [c.repairRound ? `返工 ${c.repairRound}` : '开始', c.modelId]
    }
    if (c.startedAt)
      rows.push({
        at: c.startedAt,
        tag,
        message: resolveMessage2().filter(Boolean).join(' · '),
        status: 'start',
      })
    // Rich native receipts already include the operation, keep lifecycle events and
    // fall back to the original timeline for older or capped invocations.
    const detailed =
      c.terminal?.some((r) => ['command', 'exit', 'tool'].includes(r.channel)) &&
      !c.terminal.some((r) => r.channel === 'limit')
    for (const e of c.activity ?? []) {
      if (
        detailed &&
        ['read', 'list', 'command', 'test', 'search', 'build', 'mcp', 'edit'].includes(e.kind) &&
        !e.file
      )
        continue
      rows.push({ at: e.at, tag, message: operation(e), status: e.status })
    }
    let seq = 0
    for (const r of c.terminal ?? []) {
      const resolveMessage = () => {
        return seq ? '正在核对缺失记录' : `已折叠较早的 ${r.seq - 1} 条输出，可在终端历史中查询`
      }
      if (r.seq > seq + 1)
        rows.push({
          channel: 'limit',
          at: r.at,
          tag: seq ? '同步' : '历史',
          message: resolveMessage(),
          status: 'limit',
        })
      seq = r.seq
      rows.push({
        callId: c.id,
        seq: r.seq,
        channel: r.channel,
        at: r.at,
        tag: channels[r.channel],
        message: r.text,
        status: r.channel,
      })
    }
    const appendCompletedCall = (endedAt: string) => {
      const why = c.validationError ?? c.reason
      const message = why ? (reasons[why] ?? why) : c.tool ? toolTitle(c.tool) : coreLabel(c.status)
      const total =
        c.usage?.input != null && c.usage.output != null
          ? `${(c.usage.input + c.usage.output).toLocaleString('zh-CN')} Token`
          : ''
      rows.push({
        at: endedAt,
        tag,
        message: [message, total].filter(Boolean).join(' · '),
        status: c.status,
      })
    }
    if (c.endedAt) {
      appendCompletedCall(c.endedAt)
    } else if (c.startedAt && liveCall(c) && (previews[c.id] || c.publicSummary)) {
      rows.push({
        at: c.activity?.at(-1)?.at ?? c.startedAt,
        tag,
        message: previews[c.id] || ensureValue(c.publicSummary, 'c.publicSummary'),
        status: 'running',
      })
    }
  }
  return rows.sort((a, b) => a.at.localeCompare(b.at))
}

function Channel({
  id,
  history,
  task,
  online,
  previews,
  openDiff,
  focus,
  toggle,
  initialStep,
}: StreamProps & { id: string; focus: boolean; toggle: () => void; initialStep: string }) {
  const s = task.orchestration
  const all = s.invocations.filter((c) => c.agentId === id)
  const [filter, set] = useState(initialStep ? `n:${initialStep}` : '')
  const [limit, more] = useState(150)
  const [paused, pause] = useState(false)
  const pane = useRef<HTMLDivElement>(null)
  useScrollRegion(pane)
  const scopes = new Map<string, string>()
  for (const c of all) {
    scopes.set(`n:${c.nodeId}`, stepTitle(c.nodeId))
    const key = workspaceOf(c)
    if (key) scopes.set(`w:${key}`, `${stepTitle(c.nodeId)} · 副本 ${key.slice(-7)}`)
  }
  if (initialStep && !scopes.has(`n:${initialStep}`)) scopes.set(`n:${initialStep}`, stepTitle(initialStep))
  const calls = all.filter((c) => !filter || filter === `n:${c.nodeId}` || filter === `w:${workspaceOf(c)}`)
  const last = lastCall(calls)
  const [only, filterOutput] = useState(false)
  const [query, search] = useState('')
  const raw = rowsFor(calls, previews)
  const count = raw.filter((r) => r.seq).length
  const rows = raw.filter(
    (r) =>
      (!only || r.channel) &&
      (!query || `${r.tag} ${r.message}`.toLowerCase().includes(query.trim().toLowerCase()))
  )
  const attempt = last && latestSubmission(s.attempts.filter((a) => calls.some((c) => c.attemptId === a.id)))
  const path = attempt && Object.keys(attempt.files ?? {})[0]
  const owned = graphPoints(task).filter((p) => p.owner === id && (!filter || filter === `n:${p.id}`))
  const point =
    owned.find((p) => p.state === 'running') ?? owned.find((p) => p.state === 'pending') ?? owned.at(-1)
  const status = last && liveCall(last) ? 'running' : (point?.state ?? last?.status ?? 'pending')
  const workspace = last && workspaceOf(last)
  const active = online && last && liveCall(last)
  const resolveTone = () => {
    return active
      ? 'live'
      : status === 'succeeded'
        ? 'done'
        : ['failed', 'unknown', 'blocked'].includes(status)
          ? 'bad'
          : 'idle'
  }
  const tone = !online ? 'idle' : resolveTone()
  const end = rows.at(-1)
  useLayoutOnChange(
    [end?.at, end?.seq, end?.message, filter, focus],
    useCallback(() => {
      const el = pane.current
      if (el && !paused) el.scrollTop = el.scrollHeight
    }, [paused])
  )
  const renderWc = () => {
    return (
      <div
        ref={pane}
        onKeyDown={scrollByKey}
        className="wc-body"
        role="log"
        aria-live={focus && !paused ? 'polite' : 'off'}
        onScroll={({ currentTarget: el }) => {
          if (el.scrollHeight - el.scrollTop - el.clientHeight > 28) pause(true)
        }}
      >
        {rows.length > limit && (
          <button
            type="button"
            onClick={() => {
              more(limit + 150)
              pause(true)
            }}
          >
            更早记录 · {rows.length - limit}
          </button>
        )}
        {!rows.length && (
          <p>{query ? '无匹配记录' : only ? '尚无公开输出' : (point?.detail ?? '等待成员开始执行')}</p>
        )}
        {rows.slice(-limit).map((r, i) => (
          <div
            key={r.callId ? `${r.callId}-${r.seq}` : r.at + i}
            data-state={r.status}
            data-call={r.callId}
            data-seq={r.seq}
            data-channel={r.channel}
          >
            <time>{clock(r.at)}</time>
            <span>
              <strong>{r.tag}</strong>
              <span className="wc-message">{r.message}</span>
              {['completed', 'succeeded'].includes(r.status) ? (
                <Check size={12} />
              ) : r.status === 'failed' ? (
                ' · 失败'
              ) : r.status === 'running' ? (
                ' …'
              ) : (
                ''
              )}
            </span>
          </div>
        ))}
        {!only && !query && rows.length > 0 && point?.state === 'pending' && !active && <p>{point.detail}</p>}
        {!!active && <i className="wc-cursor" />}
      </div>
    )
  }
  return (
    <section
      className="wc"
      data-member={id}
      data-workspace={workspace}
      aria-label={`${person(id)}的观测终端`}
      data-tone={tone}
    >
      <header>
        <SpeakerAvatar speaker={id} interactive={false} size={28} working={!!active} />
        <b>{person(id)}</b>
        <em>
          <i />
          {online ? coreLabel(status) : '离线'}
        </em>
        <button
          type="button"
          title={focus ? '并排查看' : '单独查看'}
          aria-label={focus ? '并排查看' : `单独查看 ${person(id)}`}
          onClick={toggle}
        >
          {focus ? <Columns2 size={15} /> : <Expand size={15} />}
        </button>
      </header>
      <div className="wc-scope">
        <select
          aria-label={`${person(id)}步骤与工作区`}
          value={filter}
          onChange={(e) => {
            set(e.target.value)
            more(150)
            pause(false)
          }}
        >
          <option value="">所有步骤与副本</option>
          {[...scopes].map(([value, title]) => (
            <option key={value} value={value}>
              {title}
            </option>
          ))}
        </select>
        <button
          type="button"
          title={paused ? '跟随最新' : '暂停跟随'}
          aria-label={paused ? '跟随最新' : '暂停跟随'}
          onClick={() => pause(!paused)}
        >
          {paused ? <Play size={14} /> : <Pause size={14} />}
        </button>
      </div>
      <div className="wc-filter">
        <button
          type="button"
          aria-pressed={only}
          onClick={() => {
            filterOutput(!only)
            more(150)
            pause(false)
          }}
          title="只看公开回复、命令结果和函数回执"
        >
          仅输出 · {count}
        </button>
        <input
          aria-label={`${person(id)}筛选记录`}
          value={query}
          type="search"
          placeholder="筛选记录…"
          onChange={(e) => {
            search(e.target.value)
            more(150)
          }}
        />
      </div>
      {renderWc()}
      <footer>
        {paused ? (
          <button type="button" onClick={() => pause(false)}>
            <ArrowDown size={13} />
            跟随最新
          </button>
        ) : (
          <span title={workspace}>
            {workspace ? `副本 ${workspace.slice(-7)}` : `${calls.length} 次调用`}
          </span>
        )}
        {last?.native && (
          <button type="button" onClick={() => history(last.id)} aria-label={`${person(id)}终端历史`}>
            历史
          </button>
        )}
        {path && attempt && (
          <button type="button" title={path} onClick={() => openDiff(path, attempt.id)}>
            <FileDiff size={13} />
            Diff
            <ArrowUpRight size={12} />
          </button>
        )}
      </footer>
    </section>
  )
}

export function Watch(props: StreamProps & { members: string[]; member: string; step?: string }) {
  const { members, member, step } = props
  const [focus, set] = useState(member)
  const active = members.includes(focus) ? focus : ''
  const ordered = active ? [active] : members
  return (
    <div className="watch">
      <div className="watch-head">
        <TerminalSquare size={16} />
        成员观测 <small>只读 · {props.online ? '实时输出与回执' : '上次记录'}</small>
        <select aria-label="切换观测成员" value={active} onChange={(e) => set(e.target.value)}>
          <option value="">全部成员 · {members.length}</option>
          {members.map((m) => (
            <option key={m} value={m}>
              {person(m)}
            </option>
          ))}
        </select>
      </div>
      <div className="watch-grid" data-count={ordered.length}>
        {!ordered.length && <p>等待任务分配成员</p>}
        {ordered.map((m) => (
          <Channel
            {...props}
            key={m}
            id={m}
            focus={!!active}
            initialStep={m === member && active ? (step ?? '') : ''}
            toggle={() => set(active ? '' : m)}
          />
        ))}
      </div>
    </div>
  )
}
