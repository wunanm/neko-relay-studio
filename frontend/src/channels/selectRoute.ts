import { type Activity, type Channel, memberName, option, type Person, type Room } from './api'
import { type Attachment, address, compatibleDraft, defaultRecipient } from './composer'
import type { Draft } from './drafts'
import type { Grant } from './RelayGrantSheet'

function validateAddress(typed: ReturnType<typeof address>, pinned: boolean, picker: boolean) {
  const [first] = typed.recipients
  return typed.recipients.length > 4
    ? '最多同时点名四位工友'
    : typed.invalid || (typed.unknown && !first && !pinned && !picker)
      ? '请检查 @ 后的工友名，名字后加空格'
      : first && !typed.rest
        ? '请输入要发送的内容'
        : ''
}

export function directory(people: Person[]) {
  const person = (id: string) => people.find((contact) => contact.id === id)
  const name = (id: string) =>
    id === 'user' ? '你' : id === 'system' ? 'Neko' : (person(id)?.name ?? memberName(id, people) ?? id)
  return { person, name }
}

export function selectRoute({
  roomChannel,
  people,
  draft,
  thread,
  attachment,
  grant,
  quick,
  picker,
  room,
  running,
}: {
  roomChannel: Channel
  people: Person[]
  draft: Draft
  thread: string
  attachment?: Attachment
  grant?: Grant
  quick: string
  picker: boolean
  room?: Room
  running: Activity[]
}) {
  const direct = roomChannel.kind === 'direct'
  const { person, name } = directory(people)
  const memo = !direct && draft.route === 'memo'
  const fallback = direct
    ? roomChannel.members[0]
    : defaultRecipient(
        roomChannel.members,
        room?.messages ?? [],
        thread,
        (seat) => !!option(person(seat.id), seat)?.ready
      )
  const typed = address(
    direct || memo || draft.handoff || draft.resolveRound ? '' : draft.text,
    roomChannel.members,
    name
  )
  const pinned = draft.route ? undefined : roomChannel.members.find((seat) => seat.id === draft.target)
  if (pinned && typed.recipients.length > 0) {
    typed.recipients = [pinned, ...typed.recipients.filter((seat) => seat.id !== pinned.id)]
  }
  const [first] = typed.recipients
  const automatic = !direct && !draft.handoff && !draft.resolveRound && !memo && !pinned && !first
  const target = memo
    ? undefined
    : (pinned?.id ?? first?.id ?? draft.target ?? (direct || automatic ? fallback?.id : undefined))
  const routes = typed.recipients.map((seat) => option(person(seat.id), seat))
  const multiple = typed.recipients.length > 1
  const addressError = validateAddress(typed, !!pinned, picker)
  const member = roomChannel.members.find((entry) => entry.id === target),
    base = member && option(person(member.id), member)
  const imageBlocked = attachment?.image && (!base?.image || routes.some((route) => !route?.image))
  const lighter =
    !multiple &&
    base &&
    target &&
    ['medium', 'high', 'xhigh', 'max'].includes(base.effort) &&
    !direct &&
    !draft.resolveRound &&
    !thread &&
    !draft.quote &&
    !draft.taskId &&
    !grant &&
    person(target)?.options.find(
      (item) =>
        item.ready &&
        item.price === base.price &&
        item.driver === base.driver &&
        item.model === base.model &&
        item.effort === 'low'
    )
  const low = lighter && quick === lighter.key ? lighter : undefined
  const routeChoice = low ?? base
  const oldOption =
    target && draft.key ? person(target)?.options.find((item) => item.key === draft.key) : undefined
  const stale =
    !!target &&
    (!routeChoice ||
      (!!draft.key && draft.target === target && !compatibleDraft(oldOption, base)) ||
      (!!draft.restored && (!draft.key || multiple)))
  const advice = room?.advice?.find((candidate) => candidate.key === routeChoice?.key)
  const eligible = roomChannel.members.filter(
    (entry) => option(person(entry.id), entry)?.canRelay && option(person(entry.id), entry)?.ready
  )
  const relayJob = running.find((job) => job.relay)
  const progress = relayJob?.relay
  const canRelay =
    !multiple &&
    !attachment &&
    !low &&
    !draft.resolveRound &&
    !progress &&
    !direct &&
    !!target &&
    !thread &&
    !draft.taskId &&
    !draft.quote &&
    !stale &&
    eligible.some((entry) => entry.id === target)

  return {
    direct,
    memo,
    automatic,
    fallback,
    person,
    name,
    typed,
    first,
    target,
    multiple,
    addressError,
    base,
    imageBlocked,
    lighter,
    low,
    routeChoice,
    stale,
    advice,
    eligible,
    relayJob,
    progress,
    canRelay,
    routes,
  }
}
