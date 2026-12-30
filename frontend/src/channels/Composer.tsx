import { Play, Send, X } from 'lucide-react'
import { useCallback, useEffect, useRef } from 'react'
import { SpeakerAvatar } from '../components/NekoIcons'
import { MessageEntry, QuoteStrip } from '../shared/ConversationView'
import { avatar, channels, detail, option } from './api'
import { ComposerTools } from './ComposerTools'
import { insertMention, mentionTrigger, projectQuote } from './composer'
import { sendLabel, spend, status } from './composerStatus'
import { ExecutionControls } from './ExecutionControls'
import type { Chat } from './useChat'
export function Composer({ chat }: { chat: Chat }) {
  const {
    picker,
    pick,
    candidates,
    cursor,
    at,
    person,
    name,
    manage,
    advice,
    auto,
    low,
    error,
    warn,
    refresh,
    draft,
    change,
    byId,
    direct,
    mark,
    input,
    target,
    routeChoice,
    stale,
    room,
    loadFile,
    active,
    attachment,
    files,
    removeFile,
    send,
    executing,
    execution,
    disabled,
    memo,
    fallback,
  } = chat
  const { id, revision } = chat.channel
  const nextPreparation = useRef(new Map<string, number>())
  const standbyKey =
    !executing &&
    chat.online &&
    !active &&
    room &&
    !stale &&
    !attachment &&
    !chat.multiple &&
    !chat.addressError &&
    !chat.exploration &&
    !draft.taskId &&
    !draft.handoff &&
    !draft.resolveRound &&
    target &&
    routeChoice?.ready &&
    routeChoice.standby &&
    chat.channel.members.some((seat) => seat.id === target && seat.key === routeChoice.key)
      ? routeChoice.key
      : undefined
  const prepareRecipient = useCallback(() => {
    if (!standbyKey) return
    const key = JSON.stringify([id, revision, standbyKey])
    const now = Date.now()
    const cooldown = nextPreparation.current
    if (now < (cooldown.get(key) ?? 0)) return
    for (const [seat, until] of cooldown) if (now >= until) cooldown.delete(seat)
    cooldown.set(key, now + 30000)
    // Only the selected seat and channel revision leave the composer.
    void channels.standby(id, revision, standbyKey).catch(() => {})
  }, [id, revision, standbyKey])
  useEffect(() => {
    if (!direct) prepareRecipient()
  }, [direct, prepareRecipient])
  function choose(id: string) {
    const field = input.current
    if (!field || memo || draft.resolveRound || draft.handoff || !draft.text || draft.text === '@')
      return at(id)
    const caret = field.selectionStart
    const trigger = mentionTrigger(draft.text, caret)
    if (!trigger && target) return at(id)
    const insertion = insertMention(draft.text, caret, name(id))
    if (!insertion) {
      warn('请在正文中点名，避开邮箱、引文和代码。')
      return
    }
    if (insertion.text.length > field.maxLength) {
      warn('草稿太长，无法插入点名。')
      return
    }
    change({ ...draft, text: insertion.text })
    pick(false)
    field.focus()
    requestAnimationFrame(() => field.setSelectionRange(insertion.caret, insertion.caret))
  }
  useEffect(() => {
    if (!picker || cursor < 0) return
    input.current
      ?.closest('.n-compose')
      ?.querySelector('.n-picker button[aria-current=true]')
      ?.scrollIntoView({ block: 'nearest' })
  }, [picker, input, cursor])
  return (
    <div className="n-compose">
      {picker && (
        <div className="n-picker">
          <div className="n-row">
            <b className="n-fill">选择一位工友</b>
            <button type="button" onClick={() => pick(false)}>
              <X size={15} />
            </button>
          </div>
          {candidates.map((member, index) => (
            <button
              type="button"
              key={member.id}
              className="n-row"
              aria-current={index === cursor}
              onClick={() => choose(member.id)}
            >
              <SpeakerAvatar
                speaker={avatar(member.id, option(person(member.id), member))}
                size={30}
                interactive={false}
              />
              {name(member.id)}
              <small>{detail(option(person(member.id), member))}</small>
            </button>
          ))}
          <button
            type="button"
            onClick={() => {
              pick(false)
              manage()
            }}
          >
            ＋ 邀请工友
          </button>
        </div>
      )}
      {!executing && advice && !auto && !low && (
        <small className="n-learn">
          本机学习 · 近期 {advice.rounds} 次短稿接力有 {advice.same} 次正文基本未变，建议单人直答。
        </small>
      )}
      {error && (
        <div role="alert">
          {error}{' '}
          <button
            type="button"
            onClick={() => {
              warn('')
              void refresh()
            }}
          >
            刷新
          </button>
        </div>
      )}
      {draft.resolveRound && (
        <div className="n-row">
          <small className="n-fill">继续处理上轮 · 仅发送输入框内容</small>
          <button type="button" onClick={() => change({ ...draft, resolveRound: undefined })}>
            取消关联
          </button>
        </div>
      )}
      {draft.quote && (
        <QuoteStrip
          title={draft.handoff ? '交接' : '引用'}
          text={byId.get(draft.quote)?.text ?? ''}
          cancel={() => change({ ...draft, quote: undefined, handoff: false })}
          icon={<X size={14} />}
        />
      )}
      <ComposerTools chat={chat} />
      {chat.modelChanged && (
        <small role="status">
          已切至新档位，请核对成员和费用后发送。{' '}
          <button type="button" onClick={chat.confirmModel}>
            知道了
          </button>
        </small>
      )}
      {executing && <ExecutionControls chat={chat} />}
      {chat.exploration && target && (
        <small className="n-read-warning">
          仅本次 · 「{chat.channel.preferences?.project?.label}」的相关代码片段会发送给{name(target)}
          。只读，最多 8 步、40 KiB、9 次模型调用，逐次计量。
        </small>
      )}
      {!!files.length && (
        <div className="n-uploads">
          {files.map((attachment, index) => (
            <div className="n-row n-thread" key={attachment.uploadId}>
              {attachment.image && (
                <img
                  src={attachment.image}
                  width={56}
                  height={42}
                  style={{ objectFit: 'contain', borderRadius: 6 }}
                  alt={`待发送图片 ${attachment.name}`}
                />
              )}
              <small className="n-fill n-cut">
                {attachment.name} ·{' '}
                {attachment.image
                  ? routeChoice?.textPreset
                    ? '精简看图 · 仅查看附图'
                    : '原图可能增加用量'
                  : `${attachment.text?.length} 字`}{' '}
                · {executing && attachment[projectQuote] ? '源码引用' : '仅发送本次'}
              </small>
              {executing && attachment[projectQuote] && (
                <label className="n-source-consent">
                  <input
                    type="checkbox"
                    aria-label={`本次附带源码 ${attachment.name}`}
                    checked={execution.sourceConsent.checked(attachment.uploadId)}
                    disabled={execution.pending}
                    onChange={(event) =>
                      execution.sourceConsent.choose(attachment.uploadId, event.target.checked)
                    }
                  />
                  本次附带源码
                </label>
              )}
              <button
                type="button"
                aria-label="移除附件"
                title={attachment.name}
                onClick={() => removeFile(index)}
              >
                <X size={14} />
              </button>
            </div>
          ))}
        </div>
      )}
      <MessageEntry
        inputRef={input}
        disabled={disabled}
        pending={execution.pending}
        label={executing ? (execution.pending ? '提交中' : '开始执行') : sendLabel(chat)}
        hint={executing ? execution.problem || execution.hint : status(chat)}
        details={executing ? '所选工友将收到任务范围内的源码，写回前须确认' : spend(chat)}
        send={send}
        icon={executing ? <Play size={14} /> : <Send size={14} />}
        input={{
          onFocus: prepareRecipient,
          onPointerDown: prepareRecipient,
          onInput: prepareRecipient,
          onCompositionStart: prepareRecipient,
          onPaste: (event) => {
            if (event.clipboardData.files.length) {
              event.preventDefault()
              void loadFile(event.clipboardData.files)
            }
          },
          'aria-label': executing ? '工程需求' : '消息草稿',
          readOnly: execution.pending,
          value: draft.text,
          placeholder: executing
            ? '输入工程需求，例如「修改 src/menu.ts 的菜单定位」…'
            : direct
              ? '输入私聊消息…'
              : memo || (!target && !chat.addressError && !draft.handoff)
                ? '仅本机备忘，不调用工友…'
                : target
                  ? `发给${name(target)}，@ 可更换或添加工友…`
                  : '输入消息…',
          onKeyDown: (event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return
            if (picker) {
              if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
                event.preventDefault()
                if (candidates.length)
                  mark(
                    (cursor + (event.key === 'ArrowDown' ? 1 : -1) + candidates.length) % candidates.length
                  )
              } else if (event.key === 'Enter') {
                event.preventDefault()
                if (candidates[cursor]) choose(candidates[cursor].id)
              }
            } else if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              if (!disabled && !execution.pending) void send()
            }
          },
          onChange: (event) => {
            const text = event.target.value
            if (
              !direct &&
              !memo &&
              !draft.resolveRound &&
              !draft.handoff &&
              mentionTrigger(text, event.target.selectionStart) &&
              !(event.nativeEvent as InputEvent).isComposing
            ) {
              mark(0)
              pick(true)
            } else pick(false)
            const pinDefault =
              !executing &&
              !direct &&
              !memo &&
              !draft.handoff &&
              !draft.resolveRound &&
              !draft.target &&
              !draft.quote &&
              text &&
              !text.includes('@')
            change({
              ...draft,
              ...(pinDefault &&
                fallback && { route: 'auto' as const, target: fallback.id, key: fallback.key }),
              ...(!text && draft.route === 'auto' && { route: undefined, target: undefined, key: undefined }),
              text,
              resolveRound: text ? draft.resolveRound : undefined,
              ...(!direct &&
                !draft.resolveRound &&
                !draft.handoff &&
                !memo &&
                text.startsWith('@') && { route: undefined, target: undefined, key: undefined }),
              ...(direct && !draft.key && { target, key: routeChoice?.key }),
            })
          },
        }}
      />
    </div>
  )
}
