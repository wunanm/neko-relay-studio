import { useLayoutEffect, useRef } from 'react'
import { MessageEntry, QuoteStrip } from '../shared/ConversationView'
import type { Channel, Seat } from './types'
export type Draft = {
  text: string
  target: string
  peers: string[]
  limit: number
  relay: boolean
  reply?: string
  transfer?: string
}
type Props = {
  channel: Channel
  draft: Draft
  options: Seat[]
  readOnly: boolean
  disabled: boolean
  pending: boolean
  locked: boolean
  hint: string
  quote?: string
  author?: string
  canRelay: boolean
  send: () => void
  cancel: () => void
  select: (id: string) => void
  update: (patch: Partial<Draft>) => void
}
export function PhoneComposer({
  channel,
  draft,
  readOnly,
  disabled,
  pending,
  locked,
  hint,
  quote,
  author,
  options,
  canRelay,
  send,
  cancel,
  select,
  update,
}: Props) {
  const direct = channel.kind === 'direct'
  const { reply, transfer, target, peers, limit, relay, text } = draft
  const field = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLSelectElement>(null)
  useLayoutEffect(() => {
    if (reply) field.current?.focus()
    else if (transfer) picker.current?.focus()
  }, [reply, transfer])
  const label = reply ? '答复' : transfer ? '交接' : relay ? '接力' : target ? '发送' : '留言'
  return (
    <form
      id="chatForm"
      onSubmit={(event) => {
        event.preventDefault()
        if (!locked) send()
      }}
    >
      {quote !== undefined && (
        <QuoteStrip
          compact
          title={transfer ? '交接' : '答复'}
          text={quote}
          disabled={disabled}
          cancel={cancel}
        />
      )}
      <div className="chat-tools" hidden={direct}>
        <select
          aria-label="发送给"
          id="chatTarget"
          ref={picker}
          value={target}
          disabled={disabled || direct}
          onChange={(event) => select(event.target.value)}
        >
          {!direct && <option value="">{transfer ? '请选择收件人' : '本机留言'}</option>}
          {channel.members
            .filter((item) => !transfer || item.id !== author)
            .map((item) => (
              <option key={item.id} value={item.id} disabled={!item.ready}>
                {`@${item.name}${item.ready ? '' : ' · 暂不可用'}`}
              </option>
            ))}
        </select>
        <label id="relayToggle" hidden={!canRelay}>
          <input
            type="checkbox"
            id="chatRelay"
            checked={relay}
            disabled={disabled || !canRelay}
            onChange={(event) => update({ relay: event.target.checked })}
          />
          本轮接力
        </label>
      </div>
      <fieldset id="chatGrant" hidden={!relay}>
        <legend>谁来接力</legend>
        <div id="chatPeers">
          {options.map((item) => {
            const selected = peers.includes(item.id)
            return (
              <label key={item.id}>
                <input
                  type="checkbox"
                  checked={selected}
                  value={item.id}
                  disabled={disabled || (!selected && peers.length >= 3)}
                  onChange={(event) =>
                    update({
                      peers: event.target.checked
                        ? [...peers, item.id]
                        : peers.filter((id) => id !== item.id),
                    })
                  }
                />
                {item.name}
              </label>
            )
          })}
        </div>
        <label>
          最多调用{' '}
          <select
            id="chatLimit"
            value={limit}
            aria-label="接力调用上限"
            disabled={disabled}
            onChange={(event) => update({ limit: Number(event.target.value) })}
          >
            {[2, 3, 4, 5, 6, 7, 8].map((value) => (
              <option value={value} key={value}>
                {value}
              </option>
            ))}
          </select>{' '}
          次
        </label>
      </fieldset>
      <MessageEntry
        inputRef={field}
        compact
        hint={hint}
        label={label}
        disabled={locked}
        pending={pending}
        input={{
          id: 'chatText',
          'aria-label': transfer ? '交接要求' : reply ? '答复决定' : direct ? '私聊消息' : '群聊消息',
          required: true,
          readOnly,
          value: text,
          disabled: pending,
          placeholder: transfer ? '补充交接要求…' : direct ? '输入私聊消息…' : '输入群聊消息…',
          onChange: (event) => update({ text: event.target.value }),
          onKeyDown: (event) => {
            if (
              (event.ctrlKey || event.metaKey) &&
              event.key === 'Enter' &&
              !event.nativeEvent.isComposing &&
              event.keyCode !== 229
            ) {
              event.preventDefault()
              if (!locked) send()
            }
          },
        }}
      />
    </form>
  )
}
