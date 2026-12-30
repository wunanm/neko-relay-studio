import { Square } from 'lucide-react'
import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
} from 'react'
import { ChatText } from '../components/ChatText'
import { SceneArt, SpeakerAvatar } from '../components/NekoIcons'
import { type Activity, avatar, option } from './api'
import { stage } from './ChannelHeader'
import { sessionDisplay, tableStage } from './collaboration'
import { pairedQuestions } from './composer'
import { timeline } from './executionGraph'
import { HistoryRow } from './HistoryRow'
import { MessageBubble } from './MessageBubble'
import type { StreamModel } from './useStreamModel'

const ExecutionCard = lazy(() => import('./ExecutionCard'))
// Tick only the waiting row, even when the provider has not sent a single byte.
function ReplyStatus({ job, label }: { job: Activity; label: string }) {
  const [now, tick] = useState(Date.now)
  useEffect(() => {
    const timer = window.setInterval(() => tick(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])
  const elapsed = Math.max(0, Math.floor((now - job.started) / 1000))
  return (
    <output>
      {job.relay &&
        `${job.relay.mode === 'roundtable' ? tableStage(job.relay.stage) : '接力'} ${job.relay.index}/${job.relay.limit} · `}
      {label} {stage(job)} ·{' '}
      <span aria-hidden="true" className="n-live-time">
        {elapsed} 秒
      </span>
    </output>
  )
}
function StreamingMessageBubble({ chat, job }: { chat: StreamModel; job: Activity }) {
  const { replies, follow, log, thread, topic, stop, name } = chat
  const visible = (job.thread ?? '') === thread
  const subscribe = useCallback(
    (notify: () => void) => replies.subscribe(job.key, notify),
    [replies, job.key]
  )
  const text = useSyncExternalStore(subscribe, () => replies.read(job.key))
  useLayoutEffect(() => {
    if (visible && text && log.current && follow.current) log.current.scrollTop = log.current.scrollHeight
  }, [text, log, follow, visible])
  return (
    <article className="n-busy">
      <SpeakerAvatar speaker={avatar(job.target)} size={39} interactive={false} />
      <div className="n-content">
        <div className="n-row">
          <ReplyStatus job={{ ...job, partial: text }} label={name(job.target)} />
          {!visible && (
            <button type="button" onClick={() => topic(job.thread ?? '')}>
              查看对话
            </button>
          )}
          {!job.relay && (
            <button type="button" aria-label={`停止${name(job.target)}回复`} onClick={() => stop(job.key)}>
              <Square size={12} />
              停止回复
            </button>
          )}
        </div>
        {visible && text && <div className="n-bubble n-stream">{text}</div>}
      </div>
    </article>
  )
}
export const MessageStream = memo(function MessageStream({ chat }: { chat: StreamModel }) {
  const {
    messages,
    thread,
    log,
    height,
    follow,
    pending,
    room,
    direct,
    channel: roomChannel,
    at,
    person,
    name,
    manage,
    byId,
    running,
  } = chat
  const visible = messages.filter((message) => (message.thread ?? '') === thread)
  const rows = timeline(visible, roomChannel.tasks, thread)
  const { sibling, hidden } = pairedQuestions(visible)
  const { phases, skip, auditsOnReply } = sessionDisplay(visible, room?.receipts ?? [])
  const displayedBatches = new Set(visible.map((message) => message.batch).filter(Boolean))
  const refs = messages.reduce(
    (map, message) => (message.thread ? map.set(message.thread, (map.get(message.thread) ?? 0) + 1) : map),
    new Map<string, number>()
  )
  return (
    <div
      className="n-log"
      ref={log}
      role="log"
      onScroll={(event) => {
        const el = event.currentTarget
        if (height.current !== el.clientHeight && follow.current) el.scrollTop = el.scrollHeight
        height.current = el.clientHeight
        follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 45
      }}
    >
      {!rows.length && !pending.some((outgoing) => outgoing.thread === thread) && (
        <div className="n-empty">
          <SceneArt scene="welcome" />
          <h2>
            {!room
              ? '正在读取会话…'
              : thread
                ? '开始这个话题'
                : direct
                  ? `和${roomChannel.title}聊聊`
                  : '和工友一起解决问题'}
          </h2>
          <span>
            {direct
              ? '仅附带本私聊的有限历史'
              : thread
                ? '话题回复不会刷到主群'
                : roomChannel.members.length
                  ? '回车发送给当前工友，@ 可点名多人。只想记下来时选择备忘。'
                  : '历史记录已保留，邀请工友后可以点名。'}
          </span>
          {!thread && !direct && (
            <div className="n-row">
              {roomChannel.members.slice(0, 4).map((seat) => (
                <button type="button" key={seat.id} onClick={() => at(seat.id)}>
                  <SpeakerAvatar
                    interactive={false}
                    speaker={avatar(seat.id, option(person(seat.id), seat))}
                    size={32}
                  />
                  {name(seat.id)}
                </button>
              ))}
              {!roomChannel.members.length && (
                <button type="button" className="n-btn" onClick={() => manage()}>
                  邀请工友
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {rows.map((row, index) => {
        if ('task' in row)
          return (
            <Suspense key={`task:${row.task.id}`} fallback={<p role="status">正在同步任务…</p>}>
              <ExecutionCard job={row.task} chat={chat} delivery={row.delivery} />
            </Suspense>
          )
        const { message } = row
        if (hidden.has(message.id) || skip.has(message.id)) return null
        const bubble = (
          <MessageBubble
            key={message.id}
            chat={chat}
            message={message}
            showAudit={!auditsOnReply.has(message.id)}
            phase={message.quote ? phases.get(message.quote) : undefined}
            paired={sibling.get(message.id)}
            replyCount={refs.get(message.id)}
          />
        )
        if (
          rows.length <= 120 ||
          index >= rows.length - 40 ||
          message.cards ||
          message.delivery ||
          message.relay ||
          sibling.has(message.id) ||
          chat.hit?.id === message.id
        )
          return bubble
        return (
          <HistoryRow key={message.id} id={message.id}>
            {bubble}
          </HistoryRow>
        )
      })}
      {pending
        .filter(
          (outgoing, index, all) =>
            outgoing.thread === thread &&
            !byId.has(outgoing.key) &&
            (!outgoing.batch ||
              (!displayedBatches.has(outgoing.batch) &&
                all.findIndex((row) => row.batch === outgoing.batch) === index))
        )
        .map((outgoing) => (
          <article key={outgoing.key} className="n-own">
            <div className="n-content">
              <div className="n-meta">
                你{' '}
                {outgoing.batch
                  ? pending
                      .filter((row) => row.batch === outgoing.batch)
                      .map((row) => `@${name(row.target ?? '')}`)
                      .join(' ')
                  : outgoing.target && `@${name(outgoing.target)}`}
              </div>
              <div className="n-bubble">
                <ChatText text={outgoing.text} />
              </div>
            </div>
          </article>
        ))}
      {running.map((job) => (
        <StreamingMessageBubble key={job.key} job={job} chat={chat} />
      ))}
    </div>
  )
})
