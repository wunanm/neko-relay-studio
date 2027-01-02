import { memo, useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import type { PhoneChatStore } from './chatStore'
import { PhoneComposer } from './PhoneComposer'
import { ChannelIcon, ChannelList, History, Live } from './PhoneFeed'
import type { TaskRef } from './types'

export const PhoneChat = memo(function PhoneChat({
  chat,
  visible,
  readOnly = false,
  tasks,
}: {
  readOnly?: boolean
  tasks: TaskRef[]
  chat: PhoneChatStore
  visible: boolean
}) {
  const { open, actions, send, cancel } = chat
  const state = useSyncExternalStore(chat.subscribe, chat.read, chat.read)
  const {
    channel,
    roster,
    conversation,
    draft,
    live,
    stops,
    writable,
    loaded,
    quote,
    author,
    pending,
    disabled: blocked,
    locked: pendingSend,
    hint,
    options,
    canRelay,
  } = state
  const disabled = readOnly || blocked
  const locked = readOnly || pendingSend
  const feed = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  useLayoutEffect(() => {
    if (state.follow) follow.current = true
    const el = feed.current
    if (el && visible && follow.current) el.scrollTop = el.scrollHeight
  }, [state, visible])
  if (!channel)
    return roster.length ? <ChannelList readOnly={readOnly} channels={roster} open={open} /> : null
  return (
    <div id="channelView" key={channel.id}>
      <div className="chat-top">
        <button
          type="button"
          id="channelBack"
          disabled={readOnly}
          aria-label="返回会话列表"
          onClick={() => open()}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M15 5 8 12l7 7" />
          </svg>
        </button>
        <span id="chatPortrait" aria-hidden="true">
          <ChannelIcon channel={channel} />
        </span>
        <div>
          <h1 id="chatTitle">{channel.title}</h1>
          <small id="chatInfo">{channel.members.map((item) => item.name).join('、') || '暂无工友'}</small>
        </div>
        <span id="chatBadge" className="badge">
          {channel.kind === 'direct' ? '私聊' : `${channel.members.length} 人群`}
        </span>
      </div>
      <div
        ref={feed}
        onScroll={(event) => {
          const el = event.currentTarget
          follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 55
        }}
        id="feed"
        role="log"
        aria-label="会话消息"
      >
        {!loaded && !conversation.messages.length && <small>正在同步消息…</small>}
        <History
          offline={readOnly}
          tasks={tasks}
          channel={channel}
          conversation={conversation}
          actions={actions}
          writable={writable}
          disabled={disabled}
        />
        {live.map((job) => (
          <Live
            key={job.key}
            job={job}
            member={channel.members.find((item) => item.id === job.target)}
            offline={readOnly}
          />
        ))}
      </div>
      <div id="chatRun" hidden={readOnly || !stops.size}>
        {[...stops].map(([key, job]) => (
          <button
            type="button"
            key={key}
            className="chat-stop"
            disabled={disabled}
            onClick={() => chat.stop(channel.id, key)}
          >
            {job.relay
              ? '停止接力'
              : `停止${channel.members.find((item) => item.id === job.target)?.name ?? '工友'}`}
          </button>
        ))}
      </div>
      {writable ? (
        <PhoneComposer
          channel={channel}
          draft={draft}
          options={options}
          quote={quote}
          author={author}
          readOnly={readOnly}
          disabled={disabled}
          locked={locked}
          hint={readOnly ? '连接恢复后可继续编辑，草稿不会自动发送。' : hint}
          pending={pending}
          canRelay={canRelay}
          send={send}
          cancel={cancel}
          select={chat.select}
          update={chat.update}
        />
      ) : (
        <small id="chatReadOnly">当前仅可查看。请在电脑上授权群聊咨询。</small>
      )}
    </div>
  )
})
