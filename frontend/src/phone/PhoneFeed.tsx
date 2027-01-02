import { memo, useState } from 'react'
import { ChatText } from '../components/ChatText'
import { AvatarFrame, MoonBadge } from '../shared/Avatar'
import { Bubble, DecisionOptions, TransferAction } from '../shared/ConversationView'
import { StatusBadge } from '../shared/StatusBadge'
import { Delivery, StepProgress } from '../shared/TaskCards'
import { label as statusLabel } from './phoneValues'
import type { Activity, Channel, Clock, Message, Seat, TaskRef } from './types'

const portraits = new Set(['gpt', 'claude', 'carbon', 'neon', 'hydrogen', 'helium', 'fish', 'star'])
const initial = (text: string) => Array.from(text)[0] || '✦'
// The phone gateway only exposes the allowlisted, static versions of the
// desktop artwork. Never turn a display name or model reply into a URL.
export function Portrait({ member, title }: { member: Seat; title?: string }) {
  const avatar = member.avatar
  const [loaded, show] = useState<string>()
  const [failed, hide] = useState<string>()
  if (avatar === 'kimi')
    return (
      <AvatarFrame interactive={false} className="portrait" portrait="kimi">
        <MoonBadge />
      </AvatarFrame>
    )
  const key = avatar && portraits.has(avatar) ? avatar : undefined
  const image =
    key && failed !== key ? (
      <img
        src={`/portraits/${key}.webp`}
        alt=""
        draggable={false}
        hidden={loaded !== key}
        onLoad={() => show(key)}
        onError={() => hide(key)}
      />
    ) : null
  return (
    <AvatarFrame interactive={false} className="portrait" portrait={key}>
      {(!image || loaded !== key) && <span>{initial(title || member.name)}</span>}
      {key === 'helium' || key === 'fish' ? <span className="portrait-cell">{image}</span> : image}
    </AvatarFrame>
  )
}
export const ChannelIcon = memo(function ChannelIcon({ channel }: { channel: Channel }) {
  const direct = channel.kind === 'direct'
  const members = channel.members.slice(0, direct ? 1 : 4)
  const artwork = members.some(({ avatar }) => avatar === 'kimi' || (avatar && portraits.has(avatar)))
  return (
    <span
      className={direct ? 'channel-icon direct' : 'channel-icon'}
      aria-hidden="true"
      data-count={artwork ? members.length : undefined}
    >
      {artwork
        ? members.map((member) => (
            <Portrait key={member.id} member={member} title={direct ? channel.title : undefined} />
          ))
        : initial(channel.title || '群')}
    </span>
  )
})
export function ChannelList({
  channels,
  open,
  readOnly = false,
}: {
  readOnly?: boolean
  channels: Channel[]
  open: (channel: Channel) => void
}) {
  return (
    <div id="channelIndex">
      <p className="kicker">同桌面实时同步</p>
      <div className="row">
        <h1>工友群</h1>
        <small id="channelCount">{channels.length} 个会话</small>
      </div>
      <div id="channels">
        {channels.map((channel) => (
          <button
            type="button"
            key={channel.id}
            disabled={readOnly}
            className="channel-link"
            data-id={channel.id}
            data-pin={String(!!channel.pin)}
            onClick={() => open(channel)}
          >
            <ChannelIcon channel={channel} />
            <span>
              <strong>{channel.title}</strong>
              <small>
                {channel.kind === 'direct' ? '私聊' : `${channel.members.length} 位工友`} ·{' '}
                {channel.members.map((item) => item.name).join('、')}
              </small>
            </span>
            <b>{channel.pin ? '置顶' : '›'}</b>
          </button>
        ))}
      </div>
    </div>
  )
}

export type FeedActions = {
  time: Clock
  openTask: (id: string) => void
  choose: (message: Message, answer: string) => void
  transfer: (message: Message) => void
}
type LineProps = {
  offline: boolean
  task?: TaskRef
  message: Message
  actions: FeedActions
  member?: Seat
  sender: string
  mention: string
  transferred?: Message
  ended: boolean
  writable: boolean
  disabled: boolean
  canTransfer: boolean
}
function MessageBody({ message, ended, writable, actions, disabled, task, offline }: LineProps) {
  const { relay, delivery } = message
  if (message.collapsed) return <p>已隐藏这条回复</p>
  if (delivery) {
    const id = delivery.id
    return (
      <Delivery
        compact
        title={delivery.title}
        files={delivery.files}
        open={id && task?.id === id && !offline ? () => actions.openTask(id) : undefined}
      >
        {task && task.id === id && (
          <div className="phone-delivery-progress">
            <StatusBadge className="badge" status={task.status} label={statusLabel(task.status)} />
            {task.progress && (
              <>
                <StepProgress compact done={task.progress.done} total={task.progress.total} />
                <small>
                  {task.progress.done} / {task.progress.total} 步
                </small>
              </>
            )}
          </div>
        )}
        <ChatText text={message.text} />
      </Delivery>
    )
  }
  if (relay?.kind === 'decision' && !ended)
    return (
      <div className="chat-card chat-question">
        <strong>待你拍板</strong>
        <p>{relay.question?.prompt ?? relay.reason}</p>
        {writable && (
          <DecisionOptions
            compact
            options={[...(relay.question?.options ?? []), '']}
            disabled={disabled}
            choose={(value) => actions.choose(message, value)}
          />
        )}
      </div>
    )
  return <ChatText text={message.text} />
}

const Line = memo(function Line(props: LineProps) {
  const { message, member, sender, mention, actions, canTransfer, disabled } = props
  return (
    <Bubble
      id={message.id}
      mine={message.sender === 'user'}
      compact
      unconfirmed={message.unconfirmed}
      avatar={member && !message.collapsed && <Portrait member={member} />}
      metadata={
        <>
          {sender}
          {mention} · {actions.time(message.at)}
        </>
      }
      actions={
        <TransferAction
          compact
          message={message}
          available={canTransfer}
          disabled={disabled}
          select={() => actions.transfer(message)}
        />
      }
    >
      {props.transferred && (
        <small className="quote-text">
          引用 · {props.transferred.collapsed ? '已隐藏这条回复' : props.transferred.text.slice(0, 100)}
        </small>
      )}
      <MessageBody {...props} />
    </Bubble>
  )
})

export type ConversationData = { messages: Message[]; ended: Set<string> }
type Props = {
  offline?: boolean
  tasks?: TaskRef[]
  conversation: ConversationData
  channel: Channel
  writable: boolean
  disabled: boolean
  actions: FeedActions
}
export const History = memo(function History({
  conversation,
  channel,
  writable,
  disabled,
  actions,
  tasks,
  offline = false,
}: Props) {
  const shared = new Map(tasks?.map((item) => [item.id, item]))
  const byMessage = new Map(conversation.messages.map((row) => [row.id, row]))
  const byId = new Map(channel.members.map((member) => [member.id, member]))
  const label = (id?: string) =>
    id === 'user' ? '你' : id === 'system' ? 'Neko' : (id && byId.get(id)?.name) || '工友'
  return (
    <>
      {conversation.messages.map((message) => (
        <Line
          key={message.id}
          offline={offline}
          task={message.delivery?.id ? shared.get(message.delivery.id) : undefined}
          actions={actions}
          message={message}
          member={message.sender ? byId.get(message.sender) : undefined}
          sender={label(message.sender)}
          transferred={message.kind === 'handoff' && message.quote ? byMessage.get(message.quote) : undefined}
          mention={
            message.target ? (message.kind === 'handoff' ? ' 交接给 ' : ' → ') + label(message.target) : ''
          }
          ended={!!message.relay && conversation.ended.has(message.relay.root)}
          canTransfer={
            writable &&
            channel.kind === 'group' &&
            !!message.transferable &&
            !!message.quote &&
            byMessage.get(message.quote)?.kind !== 'withdrawn' &&
            channel.members.some((seat) => seat.ready && seat.id !== message.sender)
          }
          writable={writable}
          disabled={disabled}
        />
      ))}
    </>
  )
})

export function Live({ job, member, offline }: { job: Activity; member?: Seat; offline: boolean }) {
  return (
    <Bubble
      compact
      live
      mine={false}
      avatar={member && <Portrait member={member} />}
      metadata={
        <>
          {member?.name ?? '工友'} · {offline ? '上次同步' : '正在回复'}
        </>
      }
    >
      <p>{job.partial || (offline ? '连接恢复后继续同步' : '等待回复…')}</p>
    </Bubble>
  )
}
