import { useEffect, useRef, useState } from 'react'
import { pairedQuestions, address, readAttachment, type Attachment } from './composer'
import {
  AtSign,
  Paperclip,
  ArrowLeft,
  ClipboardList,
  Send,
  Square,
  Users,
  X,
  PanelRightOpen,
  Menu,
  Wallet,
} from 'lucide-react'
import { SpeakerAvatar, SceneArt } from '../components/NekoIcons'
import { CardMessage, useChatCards } from '../components/ChatCards'
import { ChatText } from '../components/ChatText'
import { coreLabel, nameOf } from '../services/core'
import {
  avatar,
  detail,
  option,
  channels,
  memberName,
  type Running,
  type Activity,
  type Room,
  type Person,
  type Channel,
  type Desk,
  type Hit,
  type Option,
  type Message,
} from './api'
import { RoundResult } from './RoundResult'
import { useSending } from './sending'
import { ReceiptSheet, callsInRoom, missingReceipts } from './ReceiptSheet'
import { Sheet } from './Members'

type Draft = {
  resolveRound?: string
  restored?: boolean
  text: string
  target?: string
  key?: string
  quote?: string
  handoff?: boolean
  taskId?: string
  contextAt?: string
}
const drafts = new Map<string, Draft>()
const prefix = 'neko:channel-draft:'
function restore(key: string) {
  if (!drafts.has(key) && window.desktopAPI?.isDesktop)
    try {
      const saved = localStorage.getItem(prefix + key)
      if (saved) {
        const { text, target, key: option, quote, handoff, resolveRound } = JSON.parse(saved)
        if (typeof text === 'string')
          drafts.set(key, { text, target, key: option, quote, handoff, resolveRound, restored: true })
      }
    } catch {}
  return drafts.get(key)
}
function saveDraft(k: string, d?: Draft) {
  if (d) drafts.set(k, d)
  else drafts.delete(k)
  if (window.desktopAPI?.isDesktop)
    try {
      if (d?.text)
        localStorage.setItem(
          prefix + k,
          JSON.stringify({
            text: d.text,
            target: d.target,
            key: d.key,
            quote: d.quote,
            handoff: d.handoff,
            resolveRound: d.resolveRound,
          })
        )
      else localStorage.removeItem(prefix + k)
    } catch {}
}
type Grant = {
  extended?: boolean
  format: string
  reworks: number
  compact: boolean
  reviewer?: string
  maxChars?: number
  members: { id: string; key: string }[]
  limit: number
  revision: number
  first: string
}
const draftKey = (id: string, thread: string) => JSON.stringify([id, thread])
type Props = {
  progressPanel: (id: string) => React.ReactNode
  report: (summary: Consultations) => void
  pin: (id: string) => void
  initialJob?: string
  channel: Channel
  people: Person[]
  update: (c: Channel) => void
  manage: (id?: string) => void
  desk: Desk
  projects: { title: string; workspacePath: string }[]
  task: (
    text: string,
    source?: string,
    related?: string[],
    path?: string,
    candidate?: string,
    consume?: () => void
  ) => void
  remote?: Running
  hit?: Hit
  showList: () => void
  online: boolean
}
export type Consultations = { id: string; calls: number; active: number; missing: number }
export function Conversation({
  progressPanel,
  report,
  remote,
  pin,
  initialJob,
  projects,
  channel: c,
  people,
  update,
  manage,
  desk,
  task,
  hit,
  showList,
  online,
}: Props) {
  const [room, set] = useState<Room>(),
    [thread, topic] = useState(''),
    [picker, pick] = useState(false),
    [bills, bill] = useState<boolean | string>(false)
  const [error, warn] = useState(''),
    [pending, wait] = useSending(c.id),
    [jobId, choose] = useState(initialJob ?? '')
  const input = useRef<HTMLTextAreaElement>(null),
    log = useRef<HTMLDivElement>(null),
    version = useRef(0),
    locks = useRef(new Set<Draft>())
  const [grant, approve] = useState<Grant>(),
    [choosing, configure] = useState(false)
  const [selected, include] = useState<string[]>([]),
    [limit, cap] = useState(5)
  const [format, shape] = useState('text'),
    [quick, reduce] = useState('')
  const [reworks, allowRepair] = useState(0),
    [compact, brief] = useState(true)
  const [extended, extend] = useState(false)
  const [loadingFile, reading] = useState(false)
  const [attachment, attach] = useState<Attachment>()
  const fileInput = useRef<HTMLInputElement>(null),
    upload = useRef(0)
  useEffect(() => {
    attach(undefined)
    upload.current++
    reading(false)
  }, [thread, c.revision])
  async function loadFile(files: FileList | null) {
    if (!files?.length) return
    const ticket = ++upload.current
    reading(true)
    attach(undefined)
    try {
      if (files.length !== 1) throw Error('每次只发送一个附件')
      const data = await readAttachment(files[0])
      if (ticket === upload.current) {
        attach(data)
        warn('')
        approve(undefined)
        reduce('')
      }
    } catch (error) {
      if (ticket === upload.current) warn((error as Error).message)
    } finally {
      if (ticket === upload.current) reading(false)
    }
  }
  const [reviewer, review] = useState(''),
    [maxChars, bound] = useState('')
  const [fresh, setFresh] = useState(false)
  useEffect(() => setFresh(false), [thread, c.revision])
  const [drawer, openDrawer] = useState(false)
  const [boundary, explain] = useState(false),
    [cursor, mark] = useState(0),
    [live, stream] = useState<Activity[]>([])
  const [, paint] = useState(0)
  const follow = useRef(true),
    jumped = useRef<Hit>(),
    height = useRef(0)
  useEffect(() => {
    const box = log.current
    if (!box) return
    const observer = new ResizeObserver(() => {
      if (follow.current) box.scrollTop = box.scrollHeight
      height.current = box.clientHeight
    })
    height.current = box.clientHeight
    observer.observe(box)
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    if (!picker) return
    input.current
      ?.closest('.n-compose')
      ?.querySelector('.n-picker button[aria-current=true]')
      ?.scrollIntoView({ block: 'nearest' })
  }, [cursor, picker])
  const dk = draftKey(c.id, thread),
    d = restore(dk) ?? { text: '' }
  function change(next: Draft) {
    saveDraft(dk, next.text || next.target || next.quote || next.taskId ? next : undefined)
    paint((v) => v + 1)
  }
  const cards = useChatCards(online)
  const direct = c.kind === 'direct'
  const person = (id: string) => people.find((p) => p.id === id)
  const name = (id: string) =>
    id === 'user' ? '你' : id === 'system' ? 'Neko' : (person(id)?.name ?? memberName(id) ?? nameOf(id))
  const typed = address(direct || d.handoff || d.resolveRound || d.target ? '' : d.text, c.members, name)
  const [first, second] = typed.recipients
  const target = d.target ?? (direct ? c.members[0]?.id : first?.id)
  const secondRoute = second && option(person(second.id), second)
  const multiple = typed.recipients.length > 1
  const addressError =
    typed.recipients.length > 2
      ? '最多同时点名两位工友'
      : typed.invalid && !picker
        ? '请检查 @ 后的工友名，名字后加空格'
        : first && !typed.rest
          ? '请输入要发送的内容'
          : ''
  const member = c.members.find((m) => m.id === target),
    base = member && option(person(member.id), member)
  const imageBlocked = attachment?.image && (!base?.image || (multiple && !secondRoute?.image))
  const lighter =
    !multiple &&
    !attachment &&
    base &&
    target &&
    ['medium', 'high', 'xhigh', 'max'].includes(base.effort) &&
    !direct &&
    !d.resolveRound &&
    !thread &&
    !d.quote &&
    !d.taskId &&
    !grant &&
    person(target)?.options.find(
      (x) =>
        x.ready &&
        x.price === base.price &&
        x.driver === base.driver &&
        x.model === base.model &&
        x.effort === 'low'
    )
  const low = lighter && quick === lighter.key ? lighter : undefined
  const o = low ?? base
  const stale = !!target && (d.restored || !o || (!!d.key && d.key !== base?.key))
  const running: Activity[] = [
    ...live,
    ...pending
      .filter((p) => p.target && !live.some((j) => j.key === p.key || j.relay?.root === p.key))
      .map((p) => ({ ...p, target: p.target!, partial: '' })),
  ]
  const advice = room?.advice?.find((a) => a.key === o?.key)
  const eligible = c.members.filter(
    (m) => option(person(m.id), m)?.canRelay && option(person(m.id), m)?.ready
  )
  const relayJob = running.find((j) => j.relay)
  const progress = relayJob?.relay
  const stage = (j: Activity) =>
    j.phase === 'stopping'
      ? '正在停止'
      : j.partial
        ? '正在回复'
        : j.phase === 'submitted'
          ? '等待首字'
          : j.phase === 'streaming'
            ? '正在接收'
            : '准备连接'
  const canRelay =
    !multiple &&
    !attachment &&
    !low &&
    !d.resolveRound &&
    !progress &&
    !direct &&
    !!target &&
    !thread &&
    !d.taskId &&
    !d.quote &&
    !stale &&
    eligible.some((m) => m.id === target)
  const auto = canRelay && grant?.revision === c.revision && target === grant.first ? grant : undefined
  useEffect(() => {
    approve(undefined)
    configure(false)
    reduce('')
  }, [thread, c.revision, target, d.quote, d.taskId, multiple])
  const presetKey = 'neko:relay-preset:' + JSON.stringify([c.id, c.revision, target])
  const [previous, remember] = useState<Grant>()
  function openApproval() {
    let saved: Grant | undefined
    try {
      const last: Grant = JSON.parse(localStorage.getItem(presetKey) ?? 'null')
      if (
        last?.first === target &&
        last.revision === c.revision &&
        last.members.every((seat) => eligible.some((m) => m.id === seat.id && m.key === seat.key))
      )
        saved = last
    } catch {
      /* Corrupt preferences cannot authorize a call. */
    }
    remember(saved)
    populate(auto)
    configure(true)
  }
  function populate(settings?: Grant) {
    include(settings?.members.map((m) => m.id) ?? (target ? [target] : []))
    cap(settings?.limit ?? 5)
    review(settings?.reviewer ?? '')
    allowRepair(settings?.reworks ?? 0)
    shape(settings?.format ?? 'text')
    brief(settings?.compact ?? true)
    extend(settings?.extended ?? false)
    bound(String(settings?.maxChars ?? ''))
  }
  function authorize() {
    const settings = {
      format,
      reworks,
      compact,
      extended: !!reviewer && extended,
      reviewer: reviewer || undefined,
      maxChars: maxChars ? +maxChars : undefined,
      members: eligible.filter((m) => selected.includes(m.id)).map(({ id, key }) => ({ id, key })),
      limit,
      revision: c.revision,
      first: target!,
    }
    try {
      localStorage.setItem(presetKey, JSON.stringify(settings))
    } catch {
      /* One-shot grant still works without storage. */
    }
    approve(settings)
    configure(false)
  }
  const shown = useRef('')
  const active = running.length > 0
  const calls = callsInRoom(room, running),
    missing = missingReceipts(room, running)
  useEffect(() => {
    if (room) report({ id: c.id, calls, active: running.length, missing })
  }, [c.id, !!room, calls, missing, running.length, report])
  const busy = running.length >= 2 || running.some((j) => j.target === target)
  const messages = room?.messages ?? [],
    byId = new Map(messages.map((m) => [m.id, m]))
  const results = new Map(
    messages.flatMap((m) => (m.relay?.candidate ? [[m.relay.candidate, m.relay] as const] : []))
  )
  const ended = new Map(
    messages
      .filter((m) => m.sender === 'user' && ['closed', 'resume'].includes(m.kind))
      .map((m) => [m.quote, m])
  )
  const visible = messages.filter((m) => (m.thread ?? '') === thread)
  const { sibling, hidden } = pairedQuestions(visible)
  const displayedBatches = new Set(visible.map((message) => message.batch).filter(Boolean))
  const job = c.tasks.find((t) => t.id === jobId) ?? c.tasks[0]
  function accept(data: Room) {
    set(data)
    stream(data.activity ?? [])
    update(data.channel)
  }
  function fromComposer(path?: string) {
    task(first ? typed.rest : d.text, target, undefined, path, undefined, () => {
      if (drafts.get(dk) === d) {
        saveDraft(dk)
        paint((v) => v + 1)
      }
    })
  }
  function promote(m: Message) {
    const parent = m.quote ? byId.get(m.quote) : undefined
    // Recover the human goal, skipping AI-to-AI handoff messages.
    let goal = parent
    const visited = new Set<string>()
    while (goal && goal.sender !== 'user' && !visited.has(goal.id)) {
      visited.add(goal.id)
      goal = goal.quote ? byId.get(goal.quote) : undefined
    }
    const own = m.sender === 'user'
    const refs = [m.quote, parent?.quote, m.thread]
      .filter((id) => own || id !== goal?.id)
      .map((id) => (id ? byId.get(id) : undefined))
    const related = [...new Set(refs)]
      .filter((x): x is Message => !!x && x.kind !== 'notice')
      .map((x) => name(x.sender) + ' · ' + x.text.slice(0, 960) + (x.text.length > 960 ? '…（节选）' : ''))
    const outcome = results.get(m.id)
    const opinion = outcome?.feedback && byId.get(outcome.feedback)
    if (opinion) related.unshift('核对意见 · ' + name(opinion.sender) + '\n' + opinion.text)
    task(
      own ? m.text : goal?.sender === 'user' ? goal.text : '',
      own ? m.target : m.sender,
      related,
      undefined,
      own ? undefined : m.text
    )
  }
  function prepare(id: string, text: string, root: string) {
    const seat = c.members.find((m) => m.id === id)
    if (!seat || d.text.trim()) {
      warn(!seat ? '原工友已离开本群，请先邀请' : '请先处理输入框中现有的草稿。')
      return false
    }
    approve(undefined)
    change({ text, target: id, key: seat.key, resolveRound: root })
    requestAnimationFrame(() => input.current?.focus())
    return true
  }
  async function endRound(root: string, adopt = false) {
    try {
      const data = await channels.room(c.id, {
        revision: c.revision,
        key: crypto.randomUUID(),
        message: adopt ? '已采纳本轮候选稿。' : '结束本轮，不再继续。',
        resolveRound: root,
      })
      ++version.current
      accept(data)
      if (d.resolveRound === root) change({ ...d, resolveRound: undefined })
    } catch (e) {
      warn((e as Error).message)
    }
  }
  async function refresh() {
    const tick = ++version.current
    try {
      const data = await channels.room(c.id)
      if (tick === version.current) accept(data)
    } catch (e) {
      if (tick === version.current) warn((e as Error).message)
    }
  }
  useEffect(() => {
    if (online) void refresh()
    return () => {
      version.current++
    }
  }, [online, c.id, c.revision, pending.length])
  useEffect(() => {
    if (!online) return
    let stopped = false,
      sequence = 0
    async function check() {
      const tick = ++sequence
      try {
        const data = await channels.activity(c.id)
        if (stopped || tick !== sequence) return
        stream(data.activity)
        const step = data.activity.map((job) => job.key).join(',')
        if (shown.current !== step || !step) {
          shown.current = step
          void refresh()
        }
      } catch {
        if (!stopped) void refresh()
      }
    }
    function receive(event: Event) {
      if ((event as CustomEvent).detail?.channelId === c.id) void check()
    }
    window.addEventListener('neko:channel-activity', receive)
    window.addEventListener('focus', check)
    const fallback = active || remote ? window.setInterval(check, 5000) : undefined
    return () => {
      stopped = true
      clearInterval(fallback)
      window.removeEventListener('neko:channel-activity', receive)
      window.removeEventListener('focus', check)
    }
  }, [online, c.id, active, pending.length, remote?.relay.root])
  useEffect(() => {
    follow.current = true
    if (hit) topic(hit.thread ?? '')
  }, [hit])
  useEffect(() => {
    if (!log.current) return
    const found =
      hit &&
      hit !== jumped.current &&
      (hit.thread ?? '') === thread &&
      Array.from(log.current.querySelectorAll<HTMLElement>('article')).find(
        (el) => el.dataset.id === hit.id || el.dataset.also === hit.id
      )
    if (found) {
      jumped.current = hit
      follow.current = false
      found.scrollIntoView({ block: 'center' })
    } else if (follow.current) log.current.scrollTop = log.current.scrollHeight
  }, [messages.length, thread, hit, active, live])
  function at(id: string) {
    if (id && first && id !== first.id && typed.invalid && d.text.endsWith('@')) {
      change({ ...d, text: '@' + name(first.id) + ' @' + name(id) + ' ', restored: false })
      pick(false)
      input.current?.focus()
      return
    }
    const s = c.members.find((a) => a.id === id)
    change({
      ...d,
      text: first ? typed.rest : d.text.replace(/@$/, ''),
      target: id || undefined,
      key: s?.key,
      taskId: undefined,
      restored: false,
    })
    pick(false)
    input.current?.focus()
  }
  function reply(m: Message, handoff = false) {
    const id =
      !handoff && m.kind === 'reply' && c.members.some((a) => a.id === m.sender) ? m.sender : undefined
    change({
      ...d,
      text: d.text || (handoff ? '请核对引用内容，给出改进建议和理由。' : ''),
      taskId: undefined,
      restored: false,
      quote: m.id,
      resolveRound: undefined,
      handoff,
      target: id,
      key: c.members.find((a) => a.id === id)?.key,
    })
    mark(0)
    pick(handoff)
    input.current?.focus()
  }
  function recentSpend(o?: Option) {
    if (!o) return
    const usage =
      room?.receipts
        .filter(
          (r) =>
            r.phase === 'usage_recorded' &&
            r.agentId === o?.agentId &&
            r.model === o?.modelId &&
            (r.effort ?? '') === o?.effort &&
            (attachment?.image
              ? r.preset === (o.driver === 'Antigravity' ? 'neko-vision-v1' : 'image')
              : !['neko-vision-v1', 'image'].includes(r.preset ?? '') &&
                (o.driver !== 'Antigravity' || r.preset === 'neko-consult-v1')) &&
            r.input != null &&
            r.output != null
        )
        .slice(0, 5)
        .map((r) => r.input! + r.output!) ?? []
    return usage.length
      ? { n: usage.length, min: Math.min(...usage), max: Math.max(...usage) }
      : attachment
        ? undefined
        : o?.recent
  }
  const recent = attachment?.text ? undefined : recentSpend(o)
  const reviewSeat = c.members.find((m) => m.id === auto?.reviewer)
  const reviewSpend = reviewSeat && recentSpend(option(person(reviewSeat.id), reviewSeat))
  const range = (r: NonNullable<typeof recent>) => r.min + (r.max !== r.min ? '–' + r.max : '')
  const spendHint = attachment
    ? attachment.image && recent
      ? '同档图片近期每次 ' + range(recent) + ' Token'
      : '附件用量以回执为准'
    : auto
      ? '本轮最多 ' +
        auto.limit +
        ' 次，各自计费' +
        (recent ? ' · 首位同档近期每次 ' + range(recent) + ' Token' : '') +
        (reviewSeat
          ? ' · 核对人' + (reviewSpend ? '同档近期每次 ' + range(reviewSpend) + ' Token' : '暂无同档记录')
          : '')
      : recent
        ? (recent.n === 1 ? '上次 ' : '近 ' + recent.n + ' 次每次 ') + range(recent) + ' Token'
        : '暂无同档记录'
  const dirty = !!d.taskId && (d.taskId !== job?.id || d.contextAt !== job?.updatedAt)
  const candidates = c.members.filter((m) => !d.handoff || byId.get(d.quote ?? '')?.sender !== m.id)
  const mention = !multiple && first
  const fileError =
    attachment && (!target || imageBlocked || d.resolveRound || d.handoff)
      ? '请点名支持该附件的工友，使用普通消息发送'
      : ''
  const pairError =
    multiple && (!secondRoute?.ready || running.length > 0 || d.taskId)
      ? '请等待两位工友空闲并取消任务引用'
      : ''
  const disabled =
    loadingFile ||
    !!fileError ||
    !!addressError ||
    !!pairError ||
    !!(d.resolveRound && (!target || ended.has(d.resolveRound))) ||
    dirty ||
    !online ||
    !room ||
    !d.text.trim() ||
    !!(d.handoff && !target) ||
    !!(target && (busy || !o?.ready || stale))
  async function send() {
    if (disabled || locks.current.has(d)) return
    const key = crypto.randomUUID()
    const message = first ? typed.rest : d.text
    setFresh(false)
    if (multiple) {
      const batchId = key
      const batch = typed.recipients.map((seat) => ({ key: crypto.randomUUID(), seat }))
      locks.current.add(d)
      follow.current = true
      warn('')
      pick(false)
      wait((old) => [
        ...old,
        ...batch.map(({ key, seat }) => ({
          key,
          thread,
          target: seat.id,
          batch: batchId,
          text: message,
          started: Date.now(),
        })),
      ])
      saveDraft(dk)
      approve(undefined)
      reduce('')
      attach(undefined)
      try {
        const outcomes = await Promise.allSettled(
          batch.map(async ({ key, seat }) => {
            try {
              await channels.room(c.id, {
                revision: c.revision,
                key,
                target: seat.id,
                batch: batchId,
                optionKey: seat.key,
                message,
                fresh: fresh && !d.quote && !d.taskId,
                thread: thread || undefined,
                quote: d.quote,
                cards,
                attachment,
              })
            } finally {
              wait((old) => old.filter((item) => item.key !== key))
              void refresh()
            }
          })
        )
        const failures = outcomes.flatMap((outcome, i) =>
          outcome.status === 'rejected' ? [name(batch[i].seat.id) + ' · ' + outcome.reason.message] : []
        )
        if (failures.length) warn(failures.join(' / ') + '，请核对账本，未自动重发')
      } finally {
        locks.current.delete(d)
        void refresh()
      }
      return
    }
    follow.current = true
    locks.current.add(d)
    wait((old) => [
      ...old,
      {
        key,
        thread,
        target,
        text: d.text,
        started: Date.now(),
        relay: auto
          ? {
              root: key,
              index: 1,
              limit: auto.limit,
              members: auto.members.map((m) => m.id),
              reviewer: auto.reviewer,
            }
          : undefined,
      },
    ])
    pick(false)
    warn('')
    saveDraft(dk)
    approve(undefined)
    reduce('')
    attach(undefined)
    try {
      const data = await channels.room(c.id, {
        ...(auto && {
          relay: {
            extended: auto.extended,
            format: auto.format,
            limit: auto.limit,
            members: auto.members,
            reviewer: auto.reviewer,
            maxChars: auto.maxChars,
            reworks: auto.reworks,
            compact: auto.compact,
          },
        }),
        revision: c.revision,
        key,
        target,
        optionKey: base?.key,
        quickKey: low?.key,
        attachment,
        message,
        fresh: fresh && !d.quote && !d.taskId,
        thread: thread || undefined,
        quote: d.quote,
        handoff: d.handoff,
        resolveRound: d.resolveRound,
        cards,
        taskId: d.taskId,
        contextAt: d.contextAt,
        context: !!d.taskId,
      })
      ++version.current
      accept(data)
      if (data.active) void refresh()
    } catch (e) {
      let stored = false
      try {
        const data = await channels.room(c.id)
        stored = data.messages.some((m) => m.id === key)
        ++version.current
        accept(data)
      } catch {}
      if (!stored && !drafts.has(dk)) saveDraft(dk, { ...d, taskId: undefined, restored: true })
      warn((e as Error).message + ' · 未自动重发')
    } finally {
      locks.current.delete(d)
      wait((old) => old.filter((x) => x.key !== key))
    }
  }
  async function stop(key: string) {
    try {
      await channels.room(c.id, { action: 'cancel', key })
      await refresh()
    } catch (e) {
      warn((e as Error).message)
    }
  }
  function locate(m: Message) {
    follow.current = false
    topic(m.thread ?? '')
    requestAnimationFrame(() => {
      const el = Array.from(log.current?.querySelectorAll<HTMLElement>('article') ?? []).find(
        (x) => x.dataset.id === m.id || x.dataset.also === m.id
      )
      el?.focus({ preventScroll: true })
      el?.scrollIntoView({ block: 'center' })
    })
  }
  const refs = messages.reduce(
    (map, m) => (m.thread ? map.set(m.thread, (map.get(m.thread) ?? 0) + 1) : map),
    new Map<string, number>()
  )
  return (
    <section
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => {
        event.preventDefault()
        void loadFile(event.dataTransfer.files)
      }}
      className="n-chat"
      aria-label="会话"
      onKeyDown={(e) => {
        if (e.key === 'Escape') pick(false)
      }}
    >
      <div className="n-top n-row">
        <button className="n-mobile" aria-label="会话列表" onClick={showList}>
          <Menu size={19} />
        </button>
        <div className="n-fill">
          <h2 className="n-cut">{c.title}</h2>
          <small>
            {direct
              ? '私聊'
              : c.legacy && !c.members.length
                ? '历史会话 · 请重新邀请'
                : c.members.length + ' 位工友'}{' '}
            · {c.tasks.length ? c.tasks.length + ' 个任务' : '自由讨论'}
          </small>
        </div>
        <button className="n-btn" onClick={() => manage()}>
          <Users size={15} />
          {direct ? '私聊设置' : '群成员'}
        </button>
        <button className="n-btn" onClick={() => (job ? openDrawer(true) : explain(true))}>
          <PanelRightOpen size={15} />
          工作台
        </button>
      </div>
      {progress && (
        <div className="n-relay n-row">
          <div className="n-fill" role="status">
            <b>
              本轮代批中 · {progress.index}/{progress.limit} · {name(relayJob!.target)}
              {progress.reviewing ? ' 独立核对' : progress.repairing ? ' 修订中' : ''} · {stage(relayJob!)}
            </b>
            <small className="n-cut" title={progress.members.map(name).join('、')}>
              只读 · {progress.members.map(name).join('、')}
              {progress.reviewer ? ' · 核对人 ' + name(progress.reviewer) : ' · 最终由你核对'}
            </small>
          </div>
          {byId.has(progress.root) && (
            <button className="n-origin" onClick={() => locate(byId.get(progress.root)!)}>
              本轮目标
            </button>
          )}
          <button
            className="n-btn"
            disabled={relayJob?.phase === 'stopping'}
            onClick={() => stop(progress.root)}
          >
            <Square size={13} />
            {relayJob?.phase === 'stopping' ? '停止中' : '停止接力'}
          </button>
        </div>
      )}
      {job && (
        <div className="n-job n-row">
          <ClipboardList size={16} />
          <select
            aria-label="当前任务"
            className="n-fill"
            value={job.id}
            onChange={(e) => {
              choose(e.target.value)
              pin(e.target.value)
              change({ ...d, taskId: undefined })
            }}
          >
            {c.tasks.map((t) => (
              <option value={t.id} key={t.id}>
                {t.title}
              </option>
            ))}
          </select>
          <button onClick={() => desk(job.id)}>
            {coreLabel(job.status)} · v{job.version} ↗
          </button>
        </div>
      )}
      {thread && (
        <div className="n-row n-thread">
          <button onClick={() => topic('')}>
            <ArrowLeft size={15} />
            返回
          </button>
          <span className="n-cut">话题 · {byId.get(thread)?.text}</span>
        </div>
      )}
      <div
        className="n-log"
        ref={log}
        role="log"
        onScroll={(e) => {
          const el = e.currentTarget
          if (height.current !== el.clientHeight && follow.current) el.scrollTop = el.scrollHeight
          height.current = el.clientHeight
          follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 45
        }}
      >
        {!visible.length && !pending.some((p) => p.thread === thread) && (
          <div className="n-empty">
            <SceneArt scene="welcome" />
            <h2>
              {!room
                ? '正在读取会话…'
                : thread
                  ? '开始这个话题'
                  : direct
                    ? '和' + c.title + '聊聊'
                    : '和工友一起解决问题'}
            </h2>
            <span>
              {direct
                ? '仅附带本私聊的有限历史'
                : thread
                  ? '话题回复不会刷到主群'
                  : c.members.length
                    ? '直接留言保存在本机，点名才调用模型。'
                    : '历史记录已保留，邀请工友后可以点名。'}
            </span>
            {!thread && !direct && (
              <div className="n-row">
                {c.members.slice(0, 4).map((s) => (
                  <button key={s.id} onClick={() => at(s.id)}>
                    <SpeakerAvatar
                      interactive={false}
                      speaker={avatar(s.id, option(person(s.id), s))}
                      size={32}
                    />
                    {name(s.id)}
                  </button>
                ))}
                {!c.members.length && (
                  <button className="n-btn" onClick={() => manage()}>
                    邀请工友
                  </button>
                )}
              </div>
            )}
          </div>
        )}
        {visible.map((m) => {
          if (hidden.has(m.id)) return null
          const paired = sibling.get(m.id)
          const delivery = m.relay && ['candidate', 'reviewed'].includes(m.relay.kind)
          const own = m.sender === 'user',
            quote = m.quote && byId.get(m.quote)
          return (
            <article
              tabIndex={-1}
              key={m.id}
              data-id={m.id}
              data-also={paired?.id}
              data-hit={hit?.id === m.id || (!!paired && hit?.id === paired.id)}
              className={own ? 'n-own' : ''}
            >
              {!own && (
                <SpeakerAvatar
                  speaker={
                    m.kind !== 'relay' && m.sender === 'neko' && m.profile
                      ? 'neko:' + m.profile.modelId
                      : avatar(m.sender)
                  }
                  interactive={false}
                  size={39}
                />
              )}
              <div className="n-content">
                <div className="n-meta">
                  {name(m.sender)}{' '}
                  {m.target && (
                    <b>
                      {m.kind === 'relay' ? '自动交接给 ' : m.kind === 'handoff' ? '交接给 ' : ''}@
                      {name(m.target)}
                      {paired?.target && ' @' + name(paired.target)}
                    </b>
                  )}{' '}
                  <time>
                    {new Date(m.at).toLocaleString('zh-CN', {
                      month: 'numeric',
                      day: 'numeric',
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </time>
                </div>
                <div className="n-bubble">
                  {quote && (
                    <button className="n-quote" onClick={() => locate(quote)}>
                      {delivery ? (
                        <span className="n-delivery">
                          <small>定位候选稿 · {name(quote.sender)}</small>
                          {quote.text}
                        </span>
                      ) : (
                        <span className="n-cut">
                          {m.kind === 'reply'
                            ? '回复 '
                            : m.kind === 'notice' && quote.kind === 'reply'
                              ? '定位候选稿 · '
                              : '引用 '}
                          {name(quote.sender)} · {quote.text.slice(0, 100)}
                        </span>
                      )}
                    </button>
                  )}
                  {m.relay ? (
                    <details className="n-round-notice">
                      <summary>
                        {m.text.match(/\d+\/\d+ 次/)?.[0] ?? m.relay.calls + ' 次'} · {m.relay.reason}
                      </summary>
                      <ChatText text={m.text} />
                    </details>
                  ) : m.kind === 'reply' ? (
                    <CardMessage
                      scope={m.id}
                      busy={!!active}
                      text={m.text}
                      enabled={!!m.cards && cards}
                      onDraft={(text) => change({ ...d, text })}
                    />
                  ) : (
                    <ChatText
                      text={
                        m.kind === 'relay' ? m.text.replace(/\b(claude|codex|neko|dsh)\b/g, name) : m.text
                      }
                    />
                  )}
                  {m.relay && (
                    <RoundResult
                      round={m.relay}
                      find={(id) => byId.get(id)}
                      name={name}
                      locate={locate}
                      prepare={prepare}
                      finished={ended.get(m.relay.root)}
                      end={() => endRound(m.relay!.root)}
                      bills={() => bill(m.relay!.root)}
                    />
                  )}
                  {m.original && (
                    <details className="n-source">
                      <summary>查看含署名的原回复</summary>
                      <div className="n-stream">{m.original}</div>
                    </details>
                  )}
                  {m.unconfirmed && <small>调用暂无回执，请核对账本，不会自动重发。</small>}
                </div>
                {m.kind === 'notice' && quote && quote.kind === 'reply' && (
                  <div className="n-links">
                    {delivery && m.relay && !ended.has(m.relay.root) && (
                      <button onClick={() => endRound(m.relay!.root, true)}>采纳候选稿</button>
                    )}
                    {(!m.relay || delivery) && (
                      <button
                        onClick={() =>
                          navigator.clipboard
                            .writeText(quote.text)
                            .catch(() => warn('复制失败，请选中候选稿复制'))
                        }
                      >
                        复制候选稿
                      </button>
                    )}
                    <button onClick={() => promote(quote)}>转任务</button>
                  </div>
                )}
                {m.kind !== 'notice' && (
                  <div className="n-links">
                    <button onClick={() => reply(m)}>引用</button>
                    {!m.thread && (
                      <button
                        onClick={() => {
                          topic(m.id)
                          pick(false)
                        }}
                      >
                        {refs.has(m.id) ? refs.get(m.id) + ' 条回复' : '开话题'}
                      </button>
                    )}
                    {!direct && m.kind === 'reply' && <button onClick={() => reply(m, true)}>交接</button>}
                    <button onClick={() => promote(m)}>转任务</button>
                    {m.profile && (
                      <span
                        title={
                          m.profile.driverId +
                          ' · ' +
                          m.profile.modelId +
                          ' · ' +
                          (m.profile.reasoningEffort ?? '默认')
                        }
                      >
                        ⓘ
                      </span>
                    )}
                  </div>
                )}
              </div>
            </article>
          )
        })}
        {pending
          .filter(
            (p, i, all) =>
              p.thread === thread &&
              !byId.has(p.key) &&
              (!p.batch ||
                (!displayedBatches.has(p.batch) && all.findIndex((row) => row.batch === p.batch) === i))
          )
          .map((p) => (
            <article key={p.key} className="n-own">
              <div className="n-content">
                <div className="n-meta">
                  你{' '}
                  {p.batch
                    ? pending
                        .filter((row) => row.batch === p.batch)
                        .map((row) => '@' + name(row.target!))
                        .join(' ')
                    : p.target && '@' + name(p.target)}
                </div>
                <div className="n-bubble">
                  <ChatText text={p.text} />
                </div>
              </div>
            </article>
          ))}
        {running.map((j) => (
          <article className="n-busy" key={j.key}>
            <SpeakerAvatar speaker={avatar(j.target)} size={39} interactive={false} />
            <div className="n-content">
              <div className="n-row">
                <span role="status">
                  {j.relay && '接力 ' + j.relay.index + '/' + j.relay.limit + ' · '}
                  {name(j.target)} {stage(j)} · {Math.max(0, Math.floor((Date.now() - j.started) / 1000))} 秒
                </span>
                {(j.thread ?? '') !== thread && (
                  <button onClick={() => topic(j.thread ?? '')}>查看对话</button>
                )}
                {!j.relay && (
                  <button aria-label={'停止' + name(j.target) + '回复'} onClick={() => stop(j.key)}>
                    <Square size={12} />
                    停止回复
                  </button>
                )}
              </div>
              {(j.thread ?? '') === thread && j.partial && (
                <div className="n-bubble n-stream">{j.partial}</div>
              )}
            </div>
          </article>
        ))}
      </div>
      <div className="n-compose">
        {picker && (
          <div className="n-picker">
            <div className="n-row">
              <b className="n-fill">选择一位工友</b>
              <button onClick={() => pick(false)}>
                <X size={15} />
              </button>
            </div>
            {candidates.map((m, i) => (
              <button key={m.id} className="n-row" aria-current={i === cursor} onClick={() => at(m.id)}>
                <SpeakerAvatar
                  speaker={avatar(m.id, option(person(m.id), m))}
                  size={30}
                  interactive={false}
                />
                {name(m.id)}
                <small>{detail(option(person(m.id), m))}</small>
              </button>
            ))}
            <button
              onClick={() => {
                pick(false)
                manage()
              }}
            >
              ＋ 邀请工友
            </button>
          </div>
        )}
        {advice && !auto && !low && (
          <small className="n-learn">
            本机学习 · 近期 {advice.rounds} 次短稿接力有 {advice.same} 次正文基本未变，建议单人直答。
          </small>
        )}
        {error && (
          <div role="alert">
            {error}{' '}
            <button
              onClick={() => {
                warn('')
                void refresh()
              }}
            >
              刷新
            </button>
          </div>
        )}
        {d.resolveRound && (
          <div className="n-row">
            <small className="n-fill">继续处理上轮 · 仅发送输入框内容</small>
            <button onClick={() => change({ ...d, resolveRound: undefined })}>取消关联</button>
          </div>
        )}
        {d.quote && (
          <div className="n-row">
            <small className="n-fill n-cut">
              {d.handoff ? '交接' : '引用'} · {byId.get(d.quote)?.text}
            </small>
            <button aria-label="取消引用" onClick={() => change({ ...d, quote: undefined, handoff: false })}>
              <X size={14} />
            </button>
          </div>
        )}
        <div className="n-row n-tools">
          {!direct && (
            <button
              onClick={() => {
                mark(0)
                pick(!picker)
                input.current?.focus()
              }}
            >
              <AtSign size={15} />
              {target ? name(target) : '点名'}
            </button>
          )}
          {target && (
            <button title="设置当前成员" onClick={() => manage(target)}>
              {detail(o)}
            </button>
          )}
          {(direct || thread) && !d.quote && !d.taskId && (
            <button className="n-quick" aria-pressed={fresh} onClick={() => setFresh(!fresh)}>
              {fresh ? '仅本条 · 撤销' : '本次不带历史'}
            </button>
          )}
          {lighter && !stale && (
            <button
              className="n-quick"
              title="仅本次使用同型号低档，不改变群设置"
              aria-pressed={!!low}
              onClick={() => reduce(low ? '' : lighter.key)}
            >
              {low ? '本次低档 · 撤销' : '本次用低档'}
            </button>
          )}
          {mention && (
            <button title="从正文移除 @，固定收件人" onClick={() => at(mention.id)}>
              固定收件人
            </button>
          )}
          {stale && o && (
            <button onClick={() => (multiple ? change({ ...d, restored: false }) : at(target!))}>
              确认配置
            </button>
          )}
          {target && !direct && (
            <button aria-label="取消点名" onClick={() => at('')}>
              <X size={14} />
            </button>
          )}
          {!direct && !low && (
            <button
              className="n-approval"
              disabled={
                !!d.resolveRound || !room || !!progress || (!!remote && !byId.has(remote.relay.root + '-end'))
              }
              aria-pressed={!!auto || !!progress}
              onClick={openApproval}
            >
              {progress ? '本轮代批中' : auto ? '帮我批准 · 最多 ' + auto.limit + ' 次' : '请求批准'}
            </button>
          )}
          {target && job && !low && !auto && !d.resolveRound && (
            <label>
              <input
                type="checkbox"
                checked={!!d.taskId}
                onChange={(e) =>
                  change({
                    ...d,
                    taskId: e.target.checked ? job.id : undefined,
                    contextAt: e.target.checked ? job.updatedAt : undefined,
                  })
                }
              />{' '}
              附当前任务需求和记录
            </label>
          )}
          <input
            hidden
            type="file"
            ref={fileInput}
            onChange={(event) => {
              void loadFile(event.target.files)
              event.target.value = ''
            }}
          />
          <button
            aria-label="附加一个文本文件或图片"
            title="仅本次发送，可拖放文件"
            onClick={() => fileInput.current?.click()}
          >
            <Paperclip size={15} />
          </button>
          <button className="n-last" onClick={() => bill(true)}>
            <Wallet size={15} />
            咨询 {calls} 次{active && ' · ' + running.length + ' 进行中'}
          </button>
        </div>
        {attachment && (
          <div className="n-row n-thread">
            {attachment.image && (
              <img
                src={attachment.image}
                width={56}
                height={42}
                style={{ objectFit: 'contain', borderRadius: 6 }}
                alt={'待发送图片 ' + attachment.name}
              />
            )}
            <small className="n-fill n-cut">
              {attachment.name} ·{' '}
              {attachment.image
                ? o?.driver === 'Antigravity'
                  ? '精简看图 · 仅查看附图'
                  : '原图可能增加用量'
                : attachment.text?.length + ' 字'}{' '}
              · 仅发送本次
            </small>
            <button aria-label="移除附件" onClick={() => attach(undefined)}>
              <X size={14} />
            </button>
          </div>
        )}
        <textarea
          onPaste={(event) => {
            if (event.clipboardData.files.length) {
              event.preventDefault()
              void loadFile(event.clipboardData.files)
            }
          }}
          ref={input}
          maxLength={4000}
          rows={2}
          aria-label="消息草稿"
          value={d.text}
          placeholder={direct ? '输入私聊消息…' : '输入留言，按 @ 点名…'}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return
            if (picker) {
              if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                e.preventDefault()
                if (candidates.length)
                  mark((cursor + (e.key === 'ArrowDown' ? 1 : -1) + candidates.length) % candidates.length)
              } else if (e.key === 'Enter') {
                e.preventDefault()
                if (candidates[cursor]) at(candidates[cursor].id)
              }
            } else if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              void send()
            }
          }}
          onChange={(e) => {
            const text = e.target.value
            if (!direct && /(^|\s)@$/.test(text) && !(e.nativeEvent as InputEvent).isComposing) {
              mark(0)
              pick(true)
            } else pick(false)
            change({
              ...d,
              text,
              resolveRound: text ? d.resolveRound : undefined,
              ...(!direct &&
                !d.resolveRound &&
                !d.handoff &&
                text.startsWith('@') && { target: undefined, key: undefined }),
              ...(direct && !d.key && { target, key: o?.key }),
            })
          }}
        />
        <div className="n-row">
          <small className="n-fill">
            {fileError ||
              addressError ||
              pairError ||
              (!online
                ? '连接断开'
                : dirty
                  ? '附带任务已变化，请重新勾选'
                  : stale
                    ? d.restored
                      ? '已恢复草稿，请确认配置'
                      : !people.length
                        ? '正在同步工友…'
                        : '配置已变，请重新点名或确认设置'
                    : multiple
                      ? typed.recipients.map((seat) => name(seat.id)).join(' + ') + ' · 各调用一次，分别计费'
                      : target
                        ? busy
                          ? '正在回复，请等待或选择其他空闲工友'
                          : !o?.ready
                            ? '暂不可用，请检查连接或额度'
                            : (direct || thread
                                ? fresh && !d.quote && !d.taskId
                                  ? '仅本条'
                                  : '本会话历史最多 3000 字'
                                : d.quote
                                  ? '引用最多 1200 字'
                                  : '不附群历史') +
                              ' · ' +
                              (o.price === 'metered'
                                ? '按量计费，金额待回执'
                                : o.price === 'quota'
                                  ? '使用成员额度'
                                  : '费用未核实') +
                              (o.price === 'quota' && o.remaining == null ? ' · 余量未知' : '') +
                              (!attachment?.image && o.driver === 'Antigravity' ? ' · 精简咨询' : '') +
                              ' · ' +
                              spendHint
                        : d.handoff
                          ? '请选择接手成员'
                          : '本机留言 · @工友 才会发送')}
          </small>
          <button
            className="n-btn"
            disabled={!!attachment || multiple}
            title={attachment ? '本轮附件仅用于咨询，请在工程任务中另选文件' : undefined}
            onClick={() => fromComposer()}
          >
            转任务
          </button>
          <button className="n-primary" disabled={disabled} onClick={send}>
            <Send size={14} />
            {multiple
              ? '发送给两位'
              : auto
                ? '开始接力'
                : low
                  ? '低档直答'
                  : d.handoff
                    ? '确认交接'
                    : target
                      ? '发送'
                      : '留言'}
          </button>
        </div>
      </div>
      {choosing && (
        <Sheet title="交接审批" close={() => configure(false)}>
          <div className="n-row n-presets">
            <button
              className="n-btn"
              aria-pressed={!auto}
              onClick={() => {
                approve(undefined)
                configure(false)
              }}
            >
              请求批准
            </button>
            {previous && canRelay && (
              <button className="n-btn" onClick={() => populate(previous)}>
                沿用上次 · {previous.limit} 次
              </button>
            )}
          </div>
          {!target && !thread && !d.quote && !d.taskId ? (
            <>
              <p>由谁先开始？</p>
              {eligible.map((m) => (
                <button
                  className="n-btn"
                  key={m.id}
                  onClick={() => {
                    at(m.id)
                    configure(false)
                  }}
                >
                  {name(m.id)}
                </button>
              ))}
            </>
          ) : !canRelay ? (
            <p>接力从主群的一位工友开始。请先取消附件、引用、附带任务或多选。</p>
          ) : (
            <>
              <div className="n-row n-presets n-shortcuts">
                <small>核对并允许返工一次</small>
                {eligible
                  .filter((seat) => seat.id !== target)
                  .slice(0, 3)
                  .map((seat) => (
                    <button
                      className="n-btn"
                      key={seat.id}
                      onClick={() => {
                        include([target!, seat.id])
                        review(seat.id)
                        cap(4)
                        allowRepair(1)
                      }}
                    >
                      {name(seat.id)}
                    </button>
                  ))}
              </div>
              <p className="n-hint">本轮只读，逐次计费。离开后继续，随时可停止。</p>
              {eligible.map((m) => {
                const route = option(person(m.id), m)!
                return (
                  <label className="n-row n-route" key={m.id}>
                    <input
                      type="checkbox"
                      checked={selected.includes(m.id)}
                      disabled={target === m.id}
                      onChange={(e) => {
                        if (reviewer === m.id) {
                          review('')
                          allowRepair(0)
                        }
                        include(e.target.checked ? [...selected, m.id] : selected.filter((id) => id !== m.id))
                      }}
                    />
                    <b>
                      {name(m.id)}
                      {m.id === target ? '（首位）' : ''}
                    </b>
                    <small>
                      {detail(route)} ·{' '}
                      {route.price === 'metered'
                        ? '按量计费'
                        : route.price === 'quota'
                          ? '使用额度'
                          : '费用未知'}
                    </small>
                  </label>
                )
              })}
              <label className="n-row n-route">
                总调用上限（含首位）
                <select
                  aria-label="总调用上限"
                  value={limit}
                  onChange={(e) => {
                    cap(+e.target.value)
                    allowRepair(Math.min(reworks, Math.floor((+e.target.value - 2) / 2)))
                  }}
                >
                  {Array.from({ length: 11 }, (_, i) => i + 2).map((n) => (
                    <option key={n} value={n}>
                      {n} 次
                    </option>
                  ))}
                </select>
              </label>
              <label className="n-row n-criteria">
                独立核对人
                <select
                  aria-label="独立核对人"
                  value={reviewer}
                  onChange={(e) => {
                    review(e.target.value)
                    allowRepair(0)
                  }}
                >
                  <option value="">由我核对候选稿</option>
                  {eligible
                    .filter((m) => selected.includes(m.id) && m.id !== target)
                    .map((m) => (
                      <option key={m.id} value={m.id}>
                        {name(m.id)}
                      </option>
                    ))}
                </select>
              </label>
              {reviewer && (
                <>
                  <label className="n-row n-criteria">
                    自动返工
                    <select
                      aria-label="自动返工"
                      value={reworks}
                      onChange={(e) => {
                        allowRepair(+e.target.value)
                        cap(Math.max(limit, 2 * Number(e.target.value) + 2))
                      }}
                    >
                      <option value={0}>关闭 · 由我决定</option>
                      {[1, 2, 3].map((n) => (
                        <option key={n} value={n}>
                          {n} 轮 · 至少 {2 * n + 2} 次调用
                        </option>
                      ))}
                    </select>
                  </label>
                  <small className="n-reserve">
                    产出最多 {limit - 1 - 2 * reworks} 次，独立核对 {reworks + 1} 次。完整候选超过{' '}
                    {extended ? 12000 : 1200} 字转人工。
                  </small>
                  <label className="n-row n-brief">
                    <input type="checkbox" checked={extended} onChange={(e) => extend(e.target.checked)} />
                    允许核对长稿 · 最多 12000 字，用量可能增加
                  </label>
                  <label className="n-row n-brief">
                    <input type="checkbox" checked={compact} onChange={(e) => brief(e.target.checked)} />
                    简短核对 · 给出关键依据
                  </label>
                </>
              )}
              <div className="n-constraints">
                <label className="n-row n-criteria">
                  正文字符上限
                  <input
                    type="number"
                    min="1"
                    max="32000"
                    placeholder="可选"
                    value={maxChars}
                    onChange={(e) => bound(e.target.value)}
                  />
                  <small>含标点和换行</small>
                </label>
                <label className="n-row">
                  正文格式
                  <select aria-label="正文格式" value={format} onChange={(e) => shape(e.target.value)}>
                    <option value="text">不限</option>
                    <option value="line">单行</option>
                    <option value="json">JSON</option>
                  </select>
                </label>
              </div>
              {advice && (
                <p className="n-hint">
                  本机学习 · 本群同档近 {advice.rounds} 次短稿接力，有 {advice.same}{' '}
                  次正文仅改标点或空格，平均 {advice.mean} Token。简单问题建议直接发送。
                </p>
              )}
              <div className="n-row n-authorize">
                <button
                  className="n-primary"
                  disabled={
                    eligible.filter((m) => selected.includes(m.id)).length < 2 ||
                    (!!maxChars && (!Number.isInteger(+maxChars) || +maxChars < 1 || +maxChars > 32000))
                  }
                  onClick={authorize}
                >
                  帮我批准 · 仅本轮
                </button>
                {selected.length < 2 ? (
                  <small>至少再选择一位工友</small>
                ) : (
                  <button
                    onClick={() => {
                      approve(undefined)
                      configure(false)
                    }}
                  >
                    改为单人直答
                  </button>
                )}
              </div>
            </>
          )}
        </Sheet>
      )}
      {drawer && job && (
        <Sheet drawer title={job.title} close={() => openDrawer(false)}>
          <div className="n-row n-desk-tools">
            <button className="n-btn" onClick={() => desk(job.id)}>
              完整工作台 ↗
            </button>
            {(
              [
                ['diff', 'Diff'],
                ['terminal', '终端'],
                ['files', '文件'],
                ['preview', '预览'],
              ] as const
            ).map(([key, label]) => (
              <button className="n-btn" key={key} onClick={() => desk(job.id, key)}>
                {label}
              </button>
            ))}
          </div>
          <div className="n-desk-panel">{progressPanel(job.id)}</div>
        </Sheet>
      )}
      {boundary && (
        <Sheet title="本会话尚未关联任务" close={() => explain(false)}>
          <p>可以新建任务，或选择已有项目的目录起草工程任务。不会把旧对话和交付记录带入本群。</p>
          {!!projects.length && (
            <details className="n-projects">
              <summary>选择已有项目目录</summary>
              {projects.map((p) => (
                <button
                  className="n-entry"
                  key={p.workspacePath}
                  onClick={() => {
                    explain(false)
                    fromComposer(p.workspacePath)
                  }}
                >
                  <b className="n-cut">{p.title}</b>
                  <small>{p.workspacePath}</small>
                </button>
              ))}
            </details>
          )}
          <button
            className="n-primary"
            onClick={() => {
              explain(false)
              fromComposer()
            }}
          >
            转任务
          </button>
        </Sheet>
      )}
      {bills && (
        <ReceiptSheet
          root={typeof bills === 'string' ? bills : undefined}
          room={room}
          jobs={running}
          name={name}
          close={() => bill(false)}
        />
      )}
    </section>
  )
}
