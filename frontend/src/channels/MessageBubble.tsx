import { Bubble, TransferAction } from '../shared/ConversationView'
import { TableMinutes } from './Roundtable'
import { ReadingLog } from './Exploration'
import { tableStage } from './collaboration'
import { channels } from './api'
import { MessageActions, DeliveryCard } from './MessageActions'
import { SpeakerAvatar } from '../components/NekoIcons'
import { CardMessage } from '../components/ChatCards'
import { ChatText } from '../components/ChatText'
import { RoundResult } from './RoundResult'
import { avatar, type Message } from './api'
import type { Chat } from './useChat'
export function MessageBubble({
  chat,
  message,
  paired,
  replyCount,
  phase,
  showAudit,
}: {
  chat: Chat
  message: Message
  paired?: Message[]
  replyCount?: number
  phase?: string
  showAudit: boolean
}) {
  const { byId, hit, name, locate, ended, endRound, warn, promote, reply, topic, pick, direct, person } = chat
  if (message.delivery) return <DeliveryCard chat={chat} message={message} />
  if (message.kind === 'withdrawn')
    return (
      <article className="n-withdrawn" data-id={message.id}>
        <small>{message.text}</small>
      </article>
    )
  async function setHidden(value: boolean) {
    try {
      await channels.preferences(chat.channel.id, { action: 'visibility', key: message.id, value })
    } catch (error) {
      warn((error as Error).message)
    }
  }
  if (message.collapsed)
    return (
      <article className="n-withdrawn" data-id={message.id}>
        <small>已隐藏这条回复</small>
        <button type="button" onClick={() => setHidden(false)}>
          恢复显示
        </button>
      </article>
    )
  const round = message.relay
  const delivery = message.relay && ['candidate', 'reviewed'].includes(message.relay.kind)
  const own = message.sender === 'user',
    quote = message.quote && byId.get(message.quote)
  return (
    <Bubble
      id={message.id}
      mine={own}
      related={paired?.map((other) => other.id).join(' ')}
      hit={hit?.id === message.id || paired?.some((other) => hit?.id === other.id)}
      avatar={
        <SpeakerAvatar
          speaker={avatar(
            message.sender,
            person(message.sender)?.options.find((route) => route.modelId === message.profile?.modelId) ??
              person(message.sender)?.options[0]
          )}
          interactive={false}
          size={39}
        />
      }
      metadata={<MessageMeta message={message} paired={paired} name={name} />}
      unconfirmed={message.unconfirmed}
      actions={
        <>
          {' '}
          {message.kind === 'notice' && round?.mode !== 'roundtable' && quote && quote.kind === 'reply' && (
            <div className="n-links">
              {delivery && round && !ended.has(round.root) && (
                <button type="button" onClick={() => endRound(round.root, true)}>
                  采纳候选稿
                </button>
              )}
              {(!message.relay || delivery) && (
                <button
                  type="button"
                  onClick={() =>
                    navigator.clipboard.writeText(quote.text).catch(() => warn('复制失败，请选中候选稿复制'))
                  }
                >
                  复制候选稿
                </button>
              )}
              <button type="button" title="转任务 · 打开高级自定义编排" onClick={() => promote(quote)}>
                转任务
              </button>
            </div>
          )}
          {message.kind !== 'notice' && (
            <div className="n-links">
              <button type="button" onClick={() => reply(message)}>
                引用
              </button>
              {!message.thread && (
                <button
                  type="button"
                  onClick={() => {
                    topic(message.id)
                    pick(false)
                  }}
                >
                  {replyCount ? `${replyCount} 条回复` : '开话题'}
                </button>
              )}
              <TransferAction
                message={message}
                available={
                  !direct &&
                  chat.channel.members.some(
                    (seat) =>
                      seat.id !== message.sender &&
                      person(seat.id)?.options.some((route) => route.key === seat.key && route.ready)
                  )
                }
                select={() => reply(message, true)}
              />
              {message.kind === 'reply' && (
                <button type="button" onClick={() => setHidden(true)}>
                  隐藏
                </button>
              )}
              <MessageActions chat={chat} message={message} paired={paired} />
              <button type="button" title="转任务 · 打开高级自定义编排" onClick={() => promote(message)}>
                转任务
              </button>
              <MessageProfile message={message} />
            </div>
          )}
        </>
      }
    >
      {phase && message.kind === 'reply' && <small className="n-table-stage">{tableStage(phase)}</small>}
      {quote && !phase && round?.mode !== 'roundtable' && (
        <button type="button" className="n-quote" onClick={() => locate(quote)}>
          {delivery ? (
            <span className="n-delivery">
              <small>定位候选稿 · {name(quote.sender)}</small>
              {quote.text}
            </span>
          ) : (
            <span className="n-cut">
              {message.kind === 'reply'
                ? '回复 '
                : message.kind === 'notice' && quote.kind === 'reply'
                  ? '定位候选稿 · '
                  : '引用 '}
              {name(quote.sender)} · {quote.collapsed ? '已隐藏这条回复' : quote.text.slice(0, 100)}
            </span>
          )}
        </button>
      )}
      {showAudit && message.profile?.exploration && <ReadingLog audit={message.profile.exploration} />}
      <BubbleBody chat={chat} message={message} />
      {message.original && (
        <details className="n-source">
          <summary>查看含署名的原回复</summary>
          <div className="n-stream">{message.original}</div>
        </details>
      )}
    </Bubble>
  )
}

const timestamp = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
})
function MessageMeta({
  message,
  paired,
  name,
}: {
  message: Message
  paired?: Message[]
  name: Chat['name']
}) {
  return (
    <>
      {name(message.sender)}{' '}
      {message.target && (
        <b>
          {message.kind === 'relay' ? '自动交接给 ' : message.kind === 'handoff' ? '交接给 ' : ''}@
          {name(message.target)}
          {paired?.map((other) => other.target && ` @${name(other.target)}`)}
        </b>
      )}{' '}
      <time>{timestamp.format(new Date(message.at))}</time>
    </>
  )
}

function MessageProfile({ message }: { message: Message }) {
  return (
    <>
      {message.profile && (
        <span
          title={
            message.profile.driverId +
            ' · ' +
            message.profile.modelId +
            ' · ' +
            (message.profile.reasoningEffort ?? '默认')
          }
        >
          ⓘ
        </span>
      )}
    </>
  )
}

function BubbleBody({ message, chat }: { message: Message; chat: Chat }) {
  const { name, active, cards, change, draft, byId, locate, prepare, ended, endRound, bill } = chat
  const round = message.relay
  if (round?.mode === 'roundtable') return <TableMinutes round={round} chat={chat} />
  return (
    <>
      {' '}
      {round ? (
        <details className="n-round-notice">
          <summary>
            {message.text.match(/\d+\/\d+ 次/)?.[0] ?? `${round.calls} 次`} · {round.reason}
          </summary>
          <ChatText text={message.text} />
        </details>
      ) : message.kind === 'reply' ? (
        <CardMessage
          scope={message.id}
          busy={!!active}
          text={message.text}
          enabled={!!message.cards && cards}
          onDraft={(text) => {
            if (`\n${draft.text}\n`.includes(`\n${text}\n`)) throw Error('答案已在草稿中。')
            const next = [draft.text, text].filter(Boolean).join('\n')
            if (next.length > 32000) throw Error('草稿超过 32000 字，请先缩短内容。')
            change({ ...draft, text: next })
          }}
        />
      ) : (
        <ChatText
          text={message.kind === 'relay' ? message.text.replace(/\b[\w-]+\b/g, name) : message.text}
        />
      )}
      {round && (
        <RoundResult
          round={round}
          find={(id) => byId.get(id)}
          name={name}
          locate={locate}
          prepare={prepare}
          finished={ended.get(round.root)}
          end={() => endRound(round.root)}
          bills={() => bill(round.root)}
        />
      )}
    </>
  )
}
