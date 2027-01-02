import { defaultRecipient } from '../shared/defaultRecipient'
import type { ConversationData, FeedActions } from './PhoneFeed'
import type { Draft } from './PhoneComposer'
import { createStore } from '../shared/store'
import type { Activity, Channel, ChatActions, Delta, Message, Payload, Rights, RoomFrame } from './types'

const empty = (): Draft => ({ text: '', target: '', peers: [], limit: 2, relay: false })
const settled = (items: Message[]) =>
  new Set(items.flatMap((row) => (row.quote && ['resume', 'closed'].includes(row.kind) ? [row.quote] : [])))

// The server owns delivery and permissions. Only the selected conversation,
// its in-memory draft and the last unconfirmed idempotency key live here.
export function createPhoneChat({
  time,
  watch,
  post,
  ask,
  toast,
  canSubmit,
  openTask,
  dismissPreview,
}: ChatActions) {
  const messages = new Map<string, Message>()
  const actions: FeedActions = { time, openTask, choose, transfer }
  let roster: Channel[] = [],
    current: Channel | undefined,
    writable = false,
    loaded = false
  let conversation: ConversationData = { messages: [], ended: new Set() }
  let draft = empty(),
    autoTarget = true,
    live: Activity[] = [],
    upcoming = 0
  let request: Payload | undefined, uncertain: { signature: string; key: string } | undefined
  const seats = () => current?.members ?? []
  const member = (id: string) => seats().find((item) => item.id === id)
  const name = (id: string) => member(id)?.name ?? '工友'
  const direct = () => current?.kind === 'direct'
  const recipients = () => seats().filter((item) => item.ready && item.canRelay && item.id !== draft.target)
  function assign(target: string, automatic = false) {
    autoTarget = automatic
    draft = { ...draft, target, relay: false, limit: 2, peers: [] }
    const first = recipients()[0]
    if (first) draft.peers = [first.id]
  }
  function suggestTarget() {
    if (!current || !writable || !autoTarget || draft.text.trim() || draft.reply || draft.transfer || request)
      return
    const person = direct()
      ? seats()[0]
      : defaultRecipient(seats(), conversation.messages, '', (item) => item.ready)
    const id = person && (person.ready || direct()) ? person.id : ''
    if (id !== draft.target) assign(id, true)
  }
  function source() {
    const row = draft.transfer ? messages.get(draft.transfer) : undefined
    return row?.transferable && row.quote && messages.get(row.quote)?.kind !== 'withdrawn' ? row : undefined
  }
  function decision() {
    return draft.reply
      ? conversation.messages.find((row) => row.relay?.kind === 'decision' && row.relay.root === draft.reply)
          ?.relay
      : undefined
  }
  function status() {
    const lead = member(draft.target)
    const options = recipients()
    const peers = options.filter((item) => draft.peers.includes(item.id))
    const canRelay = !!lead?.canRelay && !direct() && !draft.reply && !draft.transfer && !!options.length
    const invalidRelay =
      draft.relay && (!canRelay || !peers.length || peers.length > 3 || peers.length + 1 > draft.limit)
    const invalidTransfer = !!draft.transfer && (!lead || lead.id === source()?.sender || !source()?.text)
    const disabled = !canSubmit() || !!request || !loaded || !writable
    const locked =
      disabled ||
      !draft.text.trim() ||
      invalidRelay ||
      invalidTransfer ||
      ((direct() || !!draft.target) && !lead?.ready)
    function hint() {
      if (request) return '正在提交，请勿重复操作'
      if (!loaded) return '正在同步…'
      if (invalidRelay) return '请选 2–4 位工友，调用上限不少于人数'
      if (invalidTransfer) return '选择另一位工友，确认后才发送原回复和要求'
      if (draft.relay && lead) return `从${lead.name}开始 · 最多 ${draft.limit} 次，逐次计量`
      if (draft.reply && !lead) return '仅记录决定，结束本轮'
      if (!lead) return '仅保存在本机，不调用模型'
      if (!lead.ready) return `${lead.name}暂不可用，请在电脑上确认`
      return `${(draft.transfer ? '交接给' : '仅发给') + lead.name} · 调用一次，可能计费`
    }
    return { lead, options, peers, canRelay, disabled, locked, hint: hint() }
  }
  function clear() {
    loaded = false
    cancelAnimationFrame(upcoming)
    upcoming = 0
    current = undefined
    draft = empty()
    autoTarget = true
    request = undefined
    uncertain = undefined
    live = []
    messages.clear()
    conversation = { messages: [], ended: new Set() }
  }
  function open(channel?: Channel) {
    clear()
    current = channel
    suggestTarget()
    render(true)
    watch(channel?.id)
  }
  function index(channels: Channel[], rights: Rights) {
    const next = [...channels].sort((a, b) => (b.pin || 0) - (a.pin || 0))
    if (writable === !!rights.chat && JSON.stringify(next) === JSON.stringify(roster)) return
    writable = !!rights.chat
    roster = next
    if (current) {
      const channel = roster.find((item) => item.id === current?.id)
      if (!channel) return open()
      if (
        channel.revision !== current.revision ||
        JSON.stringify(channel.members) !== JSON.stringify(current.members)
      ) {
        current = channel
        dismissPreview()
        draft = { ...empty(), text: draft.text }
        uncertain = undefined
        assign(direct() ? (channel.members[0]?.id ?? '') : '', !draft.text.trim())
        suggestTarget()
        toast('成员有更新，请重新确认收件人')
      } else current = channel
    }
    render()
  }
  function choose(message: Message, answer: string) {
    if (status().disabled || !message.relay || messages.get(message.id) !== message) return
    if (draft.transfer || (draft.text.trim() && !draft.reply)) return toast('请先处理输入框里的草稿')
    const { root, author } = message.relay
    if (conversation.ended.has(root)) return
    draft = { ...empty(), reply: root, text: answer }
    const target = [author, messages.get(root)?.target, ...seats().map((item) => item.id)].find(
      (id) => id && member(id)?.ready
    )
    assign(target ?? '')
    render()
  }
  function transfer(message: Message) {
    if (
      status().disabled ||
      direct() ||
      message.kind !== 'reply' ||
      !message.transferable ||
      !message.quote ||
      messages.get(message.quote)?.kind === 'withdrawn' ||
      message.collapsed ||
      message.unconfirmed ||
      messages.get(message.id) !== message
    )
      return
    if (draft.text.trim() || draft.reply || draft.transfer) return toast('请先处理输入框里的草稿')
    draft = { ...empty(), transfer: message.id }
    assign('')
    render()
  }
  function clearReference() {
    dismissPreview()
    const text = draft.transfer ? draft.text : ''
    draft = { ...empty(), text }
    assign(direct() ? (seats()[0]?.id ?? '') : '')
  }
  function cancel() {
    if (status().disabled) return
    clearReference()
    render()
  }
  function snapshot(follow = false) {
    const stops = new Map<string, Activity>()
    for (const job of live) if (job.canCancel) stops.set(job.relay?.root ?? job.key, job)
    const quote = draft.transfer
      ? source()?.text.slice(0, 120)
      : draft.reply
        ? (decision()?.question?.prompt?.slice(0, 60) ?? '等待决定')
        : undefined
    const { disabled, locked, hint, options, canRelay } = status()
    return {
      channel: current,
      roster,
      conversation,
      draft,
      live,
      stops,
      writable,
      loaded,
      follow,
      quote,
      author: source()?.sender,
      pending: !!request,
      disabled,
      locked,
      hint,
      options,
      canRelay,
    }
  }
  const view = createStore(snapshot())
  function render(follow = false) {
    view.update(() => snapshot(follow))
  }
  function activity(data: Delta) {
    if (!data.activity) return
    const chunk = data.chunk
    if (chunk && !data.activity.some((job) => job.key === chunk.key)) throw Error('无法定位回复')
    live = data.activity.map((job) => {
      let partial = job.partial ?? live.find((item) => item.key === job.key)?.partial ?? ''
      if (chunk?.key === job.key) {
        if (!Number.isInteger(chunk.offset) || chunk.offset < 0 || chunk.offset > partial.length)
          throw Error('回复片段不连续')
        partial = partial.slice(0, chunk.offset) + chunk.text
      }
      return { ...job, partial }
    })
  }
  function frame(event: RoomFrame) {
    if (!current) return
    const data = event.snapshot ?? event
    if (event.snapshot) {
      messages.clear()
      live = []
    }
    activity(data)
    if (loaded && !event.snapshot && data.chunk && !data.messages?.length) {
      if (!upcoming)
        upcoming = requestAnimationFrame(() => {
          upcoming = 0
          render()
        })
      return
    }
    cancelAnimationFrame(upcoming)
    upcoming = 0
    if (event.snapshot || data.messages?.length) {
      for (const message of data.messages ?? []) messages.set(message.id, message)
      const rows = [...messages.values()]
      conversation = { messages: rows, ended: settled(rows) }
      if (draft.reply && (conversation.ended.has(draft.reply) || !decision())) {
        // The SSE receipt for this phone may beat its HTTP acknowledgement.
        dismissPreview()
        if (request?.resolveRound !== draft.reply) toast('该决定已处理')
        draft = empty()
      }
      if (draft.transfer && (!source()?.text || source()?.kind !== 'reply' || source()?.collapsed)) {
        clearReference()
        toast('原回复已移除，已取消交接')
      }
      suggestTarget()
    }
    loaded = true
    render(!!event.snapshot)
  }
  async function submit(url: string, body: Payload) {
    if (status().disabled || current?.id !== body.channelId) return
    request = body
    render()
    try {
      await post(url, body)
      if (request !== body) return
      if (url === '/cancel') toast('已请求停止')
      else {
        draft = { ...draft, text: '', reply: undefined, transfer: undefined, relay: false }
        uncertain = undefined
      }
    } catch (error) {
      if (request === body)
        toast(
          error instanceof Error && 'status' in error ? error.message : '请求中断，请核对消息，未自动重发'
        )
    } finally {
      if (request === body) {
        request = undefined
        render()
      }
    }
  }
  function send() {
    const { locked, lead, peers, hint } = status()
    if (locked || !current) return
    let message = draft.text.trim()
    const quote = source()
    if (draft.reply && lead) {
      const goal = messages.get(draft.reply),
        prompt = decision()?.question?.prompt
      message = [
        '请根据我的决定继续，交付完整正文。',
        goal?.kind === 'ask' && `原始目标\n${goal.text}`,
        prompt && `工友提问\n${prompt}`,
        `我的最新决定\n${message}`,
      ]
        .filter(Boolean)
        .join('\n\n')
    }
    if (message.length > 32000) return toast('含引用和要求超过 32000 字，请精简后发送。')
    const relay =
      draft.relay && lead
        ? { members: [lead, ...peers].map(({ id, key }) => ({ id, key })), limit: draft.limit }
        : undefined
    const payload = {
      channelId: current.id,
      revision: current.revision,
      message,
      ...(lead && { target: lead.id, optionKey: lead.key }),
      ...(draft.reply && { resolveRound: draft.reply }),
      ...(quote && { quote: quote.id, handoff: true }),
      ...(relay && { relay }),
    }
    const signature = JSON.stringify(payload)
    if (uncertain?.signature !== signature) uncertain = { signature, key: crypto.randomUUID() }
    const { key } = uncertain
    const snapshot = draft
    const commit = () => {
      if (
        current?.id !== payload.channelId ||
        current.revision !== payload.revision ||
        draft !== snapshot ||
        quote !== source() ||
        status().locked
      )
        return toast('会话已变化，请重新核对')
      void submit('/message', { ...payload, key })
    }
    if (relay)
      ask(
        '批准本轮接力？',
        `${relay.members.map((item) => name(item.id)).join('、')}\n${hint}\n${message}`,
        commit
      )
    else if (quote)
      ask('确认交接？', [hint, '原回复（仅作参考）', quote.text, '交接要求', message].join('\n\n'), commit)
    else if (draft.reply) ask('提交决定？', `${hint}\n${message}`, commit)
    else commit()
  }
  return {
    read: view.read,
    subscribe: view.subscribe,
    actions,
    open,
    cancel,
    send,
    select(id: string) {
      assign(id)
      render()
    },
    update(patch: Partial<Draft>) {
      if (patch.text === undefined) autoTarget = false
      draft = { ...draft, ...patch }
      render()
    },
    stop(id: string, key: string) {
      void submit('/cancel', { channelId: id, key })
    },
    reset: () => {
      clear()
      roster = []
      writable = false
      render()
    },
    index,
    frame,
    controls: () => {
      if (current) render()
    },
    channel: () => current?.id,
    pause: () => {
      request = undefined
      loaded = false
      cancelAnimationFrame(upcoming)
      upcoming = 0
      if (current) render()
    },
  }
}

export type PhoneChatStore = ReturnType<typeof createPhoneChat>
