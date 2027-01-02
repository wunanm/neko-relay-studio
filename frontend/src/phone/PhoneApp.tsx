import { useEffect, useState, useSyncExternalStore } from 'react'
import { DialogShell } from '../shared/DialogShell'
import { Approval, Diff, Progress } from './PhoneTaskPanels'
import { PhoneChat } from './phoneChat'
import { createPhoneSession, type PhoneSession, type PhoneState } from './phoneSession'
import { orderOptions, pending, time } from './phoneValues'
import type { Rights, Task } from './types'

type Props = { state: PhoneState; session: PhoneSession }
const sections = [
  { page: 'chat', icon: 'M3 5h18v12H9l-6 4zM7 11h.1M12 11h.1M17 11h.1', title: '工友群' },
  { page: 'progress', icon: 'M3 4h7l2 3h9v13H3zM7 12h10M7 16h5', title: '进度' },
  { page: 'approval', icon: 'M12 2 3 6v6q0 6 9 10 9-4 9-10V6zM8 12l3 3 5-6', title: '审批' },
  { page: 'request', icon: 'M3 4h18v13H9l-6 4zM8 9h8M8 13h5', title: '需求' },
  { page: 'diff', icon: 'M9 4 2 12l7 8M15 4l7 8-7 8', title: 'Diff' },
] as const

function currentView(state: PhoneState) {
  if (state.phase === 'ready') return state.view
  if (
    (state.phase === 'offline' || state.phase === 'retrying') &&
    state.retainedUntil &&
    state.retainedUntil > Date.now() &&
    state.retainedUntil === state.view?.until
  )
    return state.view
}

function Connection({ state, session }: Props) {
  const { phase, check, busy, reading } = state
  const offline = phase === 'offline' || phase === 'retrying'
  return (
    <>
      <section id="login" hidden={phase !== 'login'}>
        <p className="kicker">局域网配对</p>
        <h1>连接到你的工作台</h1>
        <p id="code-hint">输入 Neko 桌面上显示的六位配对码。</p>
        <form
          key={state.reset}
          id="pair"
          onSubmit={(event) => {
            event.preventDefault()
            session.pair(String(new FormData(event.currentTarget).get('code') ?? ''))
          }}
        >
          <input
            name="code"
            id="code"
            aria-label="配对码"
            aria-describedby="code-hint"
            placeholder="000000"
            inputMode="numeric"
            enterKeyHint="go"
            readOnly={busy || reading}
            autoComplete="off"
            pattern="[0-9]{6}"
            maxLength={6}
            required
          />
          <button type="submit" className="primary" disabled={busy || reading}>
            {busy ? '正在申请…' : '申请配对'}
          </button>
        </form>
        <small>桌面确认后，可查看已共享的会话和任务。</small>
      </section>
      {phase === 'restoring' && <p role="status">正在核对设备权限…</p>}
      <section id="wait" hidden={phase !== 'pairing'}>
        <p className="kicker">等待桌面确认</p>
        <h1>请核对两边的数字</h1>
        <strong id="check">{check}</strong>
        <p>请在电脑的「手机协作」中核对并选择权限，2 分钟内有效。</p>
        <button type="button" id="cancel" disabled={busy || reading} onClick={session.cancel}>
          取消配对
        </button>
      </section>
      <section
        id="offline"
        role="status"
        hidden={!offline}
        className={offline && currentView(state) ? 'retained' : undefined}
      >
        {offline && currentView(state) ? (
          <span>连接中断，以下为上次同步内容。恢复前只可查看。</span>
        ) : (
          <>
            <h1>正在重新连接</h1>
            <p>请检查网络或确认桌面仍在共享。</p>
          </>
        )}
        <button type="button" id="forget" onClick={session.forget}>
          清除此页的配对信息
        </button>
      </section>
    </>
  )
}

function Request({ task, rights, state, session }: Props & { task: Task; rights: Rights }) {
  const { modes, permission } = orderOptions(task, rights)
  const active = modes.find((row) => row.value === state.order.mode) ?? modes[0]
  const locked = state.busy || state.phase !== 'ready'
  return (
    <>
      <p className="kicker">需求</p>
      <h1>告诉团队接下来做什么</h1>
      <p id="permission">{permission}</p>
      <form
        id="order"
        hidden={!active}
        onSubmit={(event) => {
          event.preventDefault()
          session.submitOrder()
        }}
      >
        <label htmlFor="mode">发送方式</label>
        <select
          id="mode"
          value={active?.value ?? ''}
          disabled={locked}
          onChange={(event) => {
            const mode = modes.find((row) => row.value === event.currentTarget.value)
            if (mode) session.edit({ mode: mode.value })
          }}
        >
          {modes.map((entry) => (
            <option key={entry.value} value={entry.value}>
              {entry.title}
            </option>
          ))}
        </select>
        <textarea
          aria-label="需求内容"
          aria-describedby="hint"
          rows={6}
          maxLength={2000}
          placeholder="描述期望的效果和验收标准…"
          required
          disabled={locked}
          value={state.order.text}
          onChange={(event) => session.edit({ text: event.currentTarget.value })}
        />
        <p id="hint" role="status">
          {state.requestUnconfirmed
            ? '尚未收到回执，请先核对任务列表。原样重试会沿用上次的提交编号。'
            : active?.hint}
        </p>
        <button
          type="submit"
          className="primary"
          aria-describedby="hint"
          disabled={locked || !active || !state.order.text.trim()}
        >
          {state.requestUnconfirmed ? '重试提交' : '提交需求'}
        </button>
      </form>
      <div id="result">
        {!task.targets && task.files.length > 0 && (
          <>
            <h2>当前答复</h2>
            <p>{task.files[0].content}</p>
          </>
        )}
      </div>
    </>
  )
}

function Workspace({ state, session }: Props) {
  const { page, busy, phase } = state
  const view = currentView(state)
  const readOnly = phase !== 'ready'
  const task = view?.task
  const tasks = view?.tasks ?? []
  const chat = !!view?.channels?.length
  return (
    <div hidden={!view} id="work">
      <div id="picker" hidden={page === 'chat' || tasks.length < 2}>
        <label htmlFor="tasks">当前任务</label>
        <select
          id="tasks"
          disabled={readOnly || busy || !view}
          value={task?.id ?? ''}
          onChange={(event) => session.select(event.target.value)}
        >
          {tasks.map((item) => (
            <option key={item.id} value={item.id}>
              {pending(item) ? '待审批 · ' : ''}
              {item.title}
            </option>
          ))}
        </select>
      </div>
      <section id="progress" hidden={page !== 'progress'}>
        {task && <Progress key={task.id} task={task} time={time} />}
      </section>
      <section id="approval" hidden={page !== 'approval'}>
        {view && task && (
          <Approval
            key={JSON.stringify([task.id, task.version, task.gate?.digest])}
            task={task}
            rights={view.rights}
            actions={session.actions}
            disabled={readOnly || busy}
          />
        )}
      </section>
      <section id="request" hidden={page !== 'request'}>
        {view && task && (
          <Request key={task.id} task={task} rights={view.rights} state={state} session={session} />
        )}
      </section>
      <section id="diff" hidden={page !== 'diff'}>
        {task && <Diff key={task.id} task={task} />}
      </section>
      <section id="chat" hidden={page !== 'chat' || !chat}>
        {chat && (
          <PhoneChat tasks={tasks} readOnly={readOnly} chat={session.chat} visible={page === 'chat'} />
        )}
      </section>
      <div id="session">
        <button type="button" id="leave" disabled={readOnly || !view || busy} onClick={session.leave}>
          断开本机
        </button>
        <small id="expires">{view && `共享至 ${time(view.until)}`}</small>
      </div>
    </div>
  )
}

function Dialogs({ state, session }: Props) {
  const { prompt, inbox, notify } = state
  return (
    <>
      <DialogShell
        id="inbox"
        aria-labelledby="inbox-title"
        shown={inbox}
        dismissOnBackdrop
        onDismiss={() => session.inbox(false)}
      >
        <h2 id="inbox-title">任务通知</h2>
        <div id="notes">
          {inbox &&
            (state.notes.length ? (
              state.notes.map((row) => <p key={row.id}>{row.text}</p>)
            ) : (
              <p>暂无任务通知</p>
            ))}
        </div>
        <button type="button" id="notify" hidden={!notify} onClick={session.requestAlerts}>
          启用浏览器通知
        </button>
        <button type="button" className="primary" id="back" onClick={() => session.inbox(false)}>
          返回任务
        </button>
      </DialogShell>
      <DialogShell
        id="confirm"
        aria-labelledby="decision-title"
        aria-describedby="decision-detail"
        shown={!!prompt}
        onDismiss={() => session.answer(prompt, false)}
      >
        <h2 id="decision-title">{prompt?.title}</h2>
        <p id="decision-detail">{prompt?.description}</p>
        <div className="row">
          <button type="button" id="no" onClick={() => session.answer(prompt, false)}>
            返回
          </button>
          <button
            type="button"
            id="yes"
            className="primary"
            disabled={!prompt || state.busy}
            onClick={() => session.answer(prompt, true)}
          >
            确认
          </button>
        </div>
      </DialogShell>
    </>
  )
}
function status(phase: PhoneState['phase']) {
  switch (phase) {
    case 'ready':
      return '● 已连接'
    case 'restoring':
      return '正在验证'
    case 'pairing':
      return '等待确认'
    case 'retrying':
      return '连接中断 · 自动重试'
    case 'offline':
      return '设备离线 · 禁止提交'
    default:
      return '手机协作'
  }
}

export function PhoneApp() {
  const [session] = useState(createPhoneSession)
  useEffect(() => session.start(), [session])
  const state = useSyncExternalStore(session.subscribe, session.read, session.read)
  return <PhoneScreen session={session} state={state} />
}
export function PhoneScreen({ state, session }: Props) {
  const ready = state.phase === 'ready'
  const view = currentView(state)
  const waiting = !!view?.tasks.some(pending)
  return (
    <>
      <header>
        <span className="logo">
          <svg viewBox="0 0 32 32" aria-hidden="true">
            <path fill="#c2adff" d="M16 0Q20 12 32 16Q20 20 16 32Q12 20 0 16Q12 12 16 0" />
            <path fill="#f8c5e0" d="M16 0 22 16 16 32 10 16Z" />
            <path fill="white" d="m16 10 3 6-3 6-3-6Z" />
          </svg>
          neko
        </span>
        <span id="link" role="status" className={ready ? 'ok' : ''}>
          {status(state.phase)}
        </span>
        <button
          type="button"
          id="alerts"
          hidden={!ready}
          aria-label="通知"
          aria-haspopup="dialog"
          aria-controls="inbox"
          disabled={state.busy}
          onClick={() => session.inbox(true)}
        >
          通知{state.unread > 0 ? ` ${state.unread}` : ''}
        </button>
      </header>
      <main>
        <Connection state={state} session={session} />
        <Workspace state={state} session={session} />
        <output id="message" aria-live="polite">
          {state.message}
        </output>
      </main>
      <nav hidden={!view} aria-label="手机协作">
        {sections.map(({ page, icon, title }) => (
          <button
            type="button"
            key={page}
            data-page={page}
            aria-controls={page}
            hidden={page === 'chat' ? !view?.channels?.length : !view?.task}
            aria-current={state.page === page ? 'page' : undefined}
            className={page === 'approval' && waiting ? 'pending' : undefined}
            onClick={() => session.tab(page)}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d={icon} />
            </svg>
            {title}
          </button>
        ))}
      </nav>
      <Dialogs session={session} state={state} />
    </>
  )
}
