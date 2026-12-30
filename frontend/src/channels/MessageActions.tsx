import { useRef, useState } from 'react'
import { Delivery } from '../shared/TaskCards'
import type { Message } from './api'
import { Sheet } from './Members'
import type { StreamModel } from './useStreamModel'

export function MessageActions({
  chat,
  message,
  paired,
}: {
  chat: StreamModel
  message: Message
  paired?: Message[]
}) {
  const [open, show] = useState(false)
  const lock = useRef(false)
  const [busy, working] = useState(false)
  const own = message.sender === 'user'
  const source = own ? message : chat.byId.get(message.quote ?? '')
  if (source?.sender !== 'user') return null
  if (own && !['ask', 'note', 'handoff'].includes(source.kind)) return null
  if (!own && (message.kind !== 'reply' || source.kind !== 'ask')) return null
  const action = own ? '撤回' : '重新生成'
  const seat = chat.channel.members.find((item) => item.id === source.target)
  const files = chat.sentFiles.current.get(source.id)
  const needsLibrary = !own && !!source.profile?.libraryCount
  const unavailable = needsLibrary || (!own && (!seat || (source.text.includes('〔本轮附件 · ') && !files)))
  async function confirm(original: Message) {
    if (lock.current || unavailable) return
    lock.current = true
    working(true)
    try {
      const revision = chat.channel.revision
      if (own) {
        await chat.postMessage({ action: 'withdraw', key: original.id, revision })
        for (const item of [original, ...(paired ?? [])]) chat.sentFiles.current.delete(item.id)
      } else if (seat) {
        const key = crypto.randomUUID()
        chat.rememberFile(key, files ?? [])
        await chat.postMessage({
          key,
          revision,
          regenerate: original.id,
          message: original.text.split('\n〔本轮附件 · ')[0],
          thread: original.thread,
          quote: original.quote,
          target: seat.id,
          optionKey: seat.key,
          attachments: files,
          fresh: true,
        })
      }
    } catch (error) {
      chat.warn((error as Error).message)
    } finally {
      working(false)
      lock.current = false
      show(false)
    }
  }
  return (
    <>
      <button type="button" disabled={busy || chat.active} onClick={() => show(true)}>
        {action}
      </button>
      {open && (
        <Sheet title={action} close={() => show(false)}>
          <p>
            {own
              ? '撤回本机问题和附件标记，保留工友回复和用量记录。已发送给模型的内容无法收回。'
              : '使用当前配置的 ' +
                chat.name(source.target ?? '') +
                ' 单独再答一次，另计用量。保留原回复，不重复接力或附加群历史与任务记录。'}
          </p>
          <p className="n-stream">{source.text}</p>
          {needsLibrary ? (
            <p>原问题使用了资料库，请回到任务会话重新选择资料后发送。</p>
          ) : (
            unavailable && <p>原工友或附件已不可用，请重新选择后发送。</p>
          )}
          <div className="n-row">
            <button type="button" className="n-btn" onClick={() => show(false)}>
              取消
            </button>
            <button
              type="button"
              className="n-primary"
              disabled={busy || unavailable || chat.active}
              onClick={() => void confirm(source)}
            >
              确认{action}
            </button>
          </div>
        </Sheet>
      )}
    </>
  )
}
export function DeliveryCard({ chat, message }: { chat: StreamModel; message: Message }) {
  const delivery = message.delivery
  if (!delivery) return null
  const available = chat.channel.tasks.some((job) => job.id === delivery.id)
  return (
    <article className="n-delivered" data-id={message.id}>
      <Delivery
        title={delivery.title}
        files={delivery.files}
        stamp={new Date(message.at).toLocaleString()}
        open={
          available
            ? () => {
                chat.pin(delivery.id)
                chat.openDrawer('relay')
              }
            : undefined
        }
      >
        {message.text && <p>{message.text}</p>}
      </Delivery>
    </article>
  )
}
