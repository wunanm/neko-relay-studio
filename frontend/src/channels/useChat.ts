import type { TaskCandidate } from '../components/NewCommandModal'
import { useEffect, useRef, useState, useMemo } from 'react'
import type { Channel, Person, Message, Running, Hit, DrawerTab, Panel } from './api'
import { selectRoute } from './selectRoute'
import { groupHistoryAllowed } from './composer'
import { usePreferences } from './usePreferences'
import { useChatCards } from '../components/ChatCards'
import { useDraft } from './drafts'
import type { Grant } from './RelayGrantSheet'
import { useRoom, type Consultations } from './useRoom'
import { useAttachment } from './useAttachment'
import { useScroll } from './useScroll'
import { channels } from './api'
import { readingList } from './collaboration'
import { useDelivery } from './useDelivery'
export type Materials = {
  id: string
  ids: string[]
  updatedAt: string
  target: string
  key: string
  revision: number
  consume: () => void
}
export type Props = {
  progressPanel?: Panel
  materials?: Materials
  drawer?: DrawerTab
  openDrawer: (tab?: DrawerTab) => void
  report: (summary: Consultations) => void
  pin: (id: string) => void
  initialJob?: string
  channel: Channel
  people: Person[]
  update: (roomChannel: Channel) => void
  manage: (id?: string) => void
  projects: { title: string; workspacePath: string }[]
  task: (
    text: string,
    source?: string,
    related?: string[],
    path?: string,
    candidate?: TaskCandidate,
    consume?: () => void,
    image?: string[]
  ) => void
  remote?: Running
  hit?: Hit
  showList: () => void
  online: boolean
}
const noMessages: Message[] = []
function useChatState(props: Props) {
  const { channel: roomChannel, online, people, update, report, initialJob, task, hit } = props
  const sync = useRoom(roomChannel, online, update, report)
  const { room, warn, running, postMessage } = sync
  const [thread, topic] = useState('')
  const [picker, pick] = useState(false)
  const [bills, bill] = useState<boolean | string>(false)
  const jobId = initialJob ?? ''
  const input = useRef<HTMLTextAreaElement>(null)
  const [cursor, mark] = useState(0)
  const [boundary, explain] = useState(false)
  const [choosing, configure] = useState(false)
  const [grant, approve] = useState<Grant>()
  const [quick, reduce] = useState('')
  const [approval, authorizeRead] = useState<string>()
  const [fresh, setFresh] = useState(false)
  const draftState = useDraft(
    roomChannel.id,
    thread,
    roomChannel.revision,
    roomChannel.kind === 'direct',
    warn
  )
  const { draft, change, clearDraft } = draftState
  const attachments = useAttachment(JSON.stringify([thread, roomChannel.revision, jobId]), warn)
  const { attachment, attach, loadingFile } = attachments
  const scroll = useScroll(thread, topic, hit)
  const cards = useChatCards(online)
  const {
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
  } = selectRoute({ roomChannel, people, draft, thread, attachment, grant, quick, picker, room, running })
  const {
    saved,
    previous,
    auto: pipeline,
    apply,
    history,
    toggleHistory,
  } = usePreferences(roomChannel, target, eligible, canRelay, grant, approve, reduce, warn, update)
  const scope = JSON.stringify([
    thread,
    roomChannel.revision,
    target,
    draft.quote,
    draft.taskId,
    multiple,
    roomChannel.preferences?.project?.id,
    base?.key,
  ])
  const lastScope = useRef(scope)
  useEffect(() => {
    if (lastScope.current === scope) return
    lastScope.current = scope
    approve(undefined)
    configure(false)
    reduce('')
    setFresh(false)
    authorizeRead(undefined)
  }, [scope])
  // Never revive a one-shot read or relay grant by adding and removing a
  // file. The chosen model and its low-cost tier still apply to attachments.
  const previousFiles = useRef(attachments.files)
  useEffect(() => {
    if (previousFiles.current === attachments.files) return
    previousFiles.current = attachments.files
    approve(undefined)
    configure(false)
    authorizeRead(undefined)
  }, [attachments.files])
  const project = roomChannel.preferences?.project
  const canExplore = !!(
    project &&
    !direct &&
    !thread &&
    target &&
    routeChoice?.canExplore &&
    routeChoice.ready &&
    !low &&
    !stale &&
    !multiple &&
    !attachment &&
    !draft.taskId &&
    !draft.quote &&
    !draft.handoff &&
    !draft.resolveRound &&
    !progress
  )
  const exploration = canExplore && approval === scope ? project?.id : undefined
  const auto = exploration ? undefined : pipeline
  const allowRead = (enabled: boolean) => authorizeRead(enabled ? scope : undefined)
  const busy = running.length >= 2 || running.some((job) => job.target === target)
  const messages = room?.messages ?? noMessages,
    byId = useMemo(() => new Map(messages.map((entry) => [entry.id, entry])), [messages])
  const results = useMemo(
    () =>
      new Map(
        messages.flatMap((entry) =>
          entry.relay?.candidate ? [[entry.relay.candidate, entry.relay] as const] : []
        )
      ),
    [messages]
  )
  const ended = useMemo(
    () =>
      new Map(
        messages
          .filter((entry) => entry.sender === 'user' && ['closed', 'resume'].includes(entry.kind))
          .map((entry) => [entry.quote, entry])
      ),
    [messages]
  )
  const job = roomChannel.tasks.find((jobEntry) => jobEntry.id === jobId) ?? roomChannel.tasks[0]
  function fromComposer(path?: string) {
    const reference = draft.quote ? byId.get(draft.quote) : undefined
    const usable =
      reference && !reference.collapsed && !['withdrawn', 'notice', 'delivery'].includes(reference.kind)
        ? reference
        : undefined
    const conclusion = usable?.kind === 'reply' ? usable : undefined
    const original = conclusion?.quote ? findGoal(byId.get(conclusion.quote)) : usable
    const related = attachments.files.flatMap((file) => (file.text ? [`${file.name}\n${file.text}`] : []))
    const text = first ? typed.rest : draft.text
    if (text && original?.kind === 'ask') related.unshift(original.text)
    task(
      text || (original?.kind === 'ask' ? original.text : ''),
      target,
      related,
      path,
      conclusion?.text,
      () => {
        clearDraft()
        attach(undefined)
      },
      attachments.files.flatMap((file) => (file.image ? [file.image] : []))
    )
  }
  function findGoal(parent?: Message) {
    // Recover the human goal, skipping AI-to-AI handoff messages.
    let goal = parent
    const visited = new Set<string>()
    while (goal && goal.sender !== 'user' && !visited.has(goal.id)) {
      visited.add(goal.id)
      goal = goal.quote ? byId.get(goal.quote) : undefined
    }
    return goal
  }
  async function resolveWorkspace(binding: string) {
    if (binding !== project?.id) {
      warn('本群已更换或解除项目绑定，请重新确认目录后再转任务。')
      return
    }
    try {
      const { workspacePath } = await channels.taskDirectory(roomChannel.id, binding)
      if (workspacePath) return workspacePath
      warn('项目目录不可用，请重新绑定。')
    } catch (error) {
      warn((error as Error).message)
    }
  }
  async function promote(entry: Message) {
    const parent = entry.quote ? byId.get(entry.quote) : undefined
    const goal = findGoal(parent)
    const own = entry.sender === 'user'
    const refs = [entry.quote, parent?.quote, entry.thread]
      .filter((id) => own || id !== goal?.id)
      .map((id) => (id ? byId.get(id) : undefined))
    const related = [...new Set(refs)]
      .filter(
        (item): item is Message =>
          !!item && !item.collapsed && !['notice', 'withdrawn', 'delivery'].includes(item.kind)
      )
      .map((item) => `${name(item.sender)} · ${item.text}`)
    const exploration = entry.profile?.exploration
    let workspacePath: string | undefined
    if (exploration) {
      workspacePath = await resolveWorkspace(exploration.binding)
      if (!workspacePath) return
      const files = readingList(exploration.records)
      if (files.length) related.unshift(['定位文件', ...files].join('\n'))
    }
    const batch = attachments.sentFiles.current.get(own ? entry.id : (goal?.id ?? ''))
    for (const file of batch ?? []) if (file.text) related.unshift(`${file.name}\n${file.text}`)
    const outcome = results.get(entry.id)
    const opinion = outcome?.feedback && byId.get(outcome.feedback)
    if (opinion) related.unshift(`核对意见 · ${name(opinion.sender)}\n${opinion.text}`)
    task(
      (own ? entry.text : goal?.sender === 'user' ? goal.text : '').split('\n〔本轮附件 · ')[0],
      own ? entry.target : entry.sender,
      related,
      workspacePath,
      own ? undefined : exploration ? { kind: 'project', text: entry.text } : entry.text,
      undefined,
      batch?.flatMap((file) => (file.image ? [file.image] : []))
    )
  }
  function prepare(id: string, text: string, root: string) {
    const seat = roomChannel.members.find((entry) => entry.id === id)
    if (!seat || draft.text.trim()) {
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
      await postMessage({
        revision: roomChannel.revision,
        key: crypto.randomUUID(),
        message: adopt ? '已采纳本轮候选稿。' : '结束本轮，不再继续。',
        resolveRound: root,
      })
      if (draft.resolveRound === root) change({ ...draft, resolveRound: undefined })
    } catch (event) {
      warn((event as Error).message)
    }
  }
  function at(id: string) {
    const seat = roomChannel.members.find((candidate) => candidate.id === id)
    change({
      ...draft,
      text: first ? typed.rest : draft.text === '@' ? '' : draft.text,
      route: undefined,
      target: id || undefined,
      key: seat?.key,
      taskId: undefined,
      restored: false,
    })
    pick(false)
    input.current?.focus()
  }
  function reply(entry: Message, handoff = false) {
    const id =
      !handoff &&
      entry.kind === 'reply' &&
      roomChannel.members.some((candidate) => candidate.id === entry.sender)
        ? entry.sender
        : undefined
    change({
      ...draft,
      text: draft.text || (handoff ? '请核对引用内容，给出改进建议和理由。' : ''),
      taskId: undefined,
      restored: false,
      route: undefined,
      quote: entry.id,
      resolveRound: undefined,
      handoff,
      target: id,
      key: roomChannel.members.find((candidate) => candidate.id === id)?.key,
    })
    mark(0)
    pick(handoff)
    input.current?.focus()
  }
  function setMemo(value: boolean) {
    if (direct || draft.handoff || draft.resolveRound || props.materials) return
    change({ text: draft.text, route: value ? 'memo' : undefined })
    pick(false)
    input.current?.focus()
  }
  const dirty = !!draft.taskId && (draft.taskId !== job?.id || draft.contextAt !== job?.updatedAt)
  const candidates = roomChannel.members.filter(
    (entry) => !draft.handoff || byId.get(draft.quote ?? '')?.sender !== entry.id
  )
  const mention = !multiple && first
  const fileError = attachment && (!target || imageBlocked) ? '请选择支持该附件的工友' : ''
  const pairError =
    multiple && (routes.some((route) => !route?.ready) || running.length > 0 || draft.taskId)
      ? '请确认所有工友可用且空闲并取消任务引用'
      : ''
  const { materials } = props
  const invalidMaterials =
    !!materials &&
    (direct ||
      !!thread ||
      !!auto ||
      !!low ||
      !!exploration ||
      !!attachment ||
      multiple ||
      !!draft.quote ||
      !!draft.handoff ||
      !!draft.resolveRound ||
      target !== materials.target ||
      base?.key !== materials.key ||
      roomChannel.revision !== materials.revision ||
      job?.id !== materials.id ||
      job?.updatedAt !== materials.updatedAt)
  const disabled =
    invalidMaterials ||
    loadingFile ||
    !!fileError ||
    !!addressError ||
    (picker && typed.unknown) ||
    !!pairError ||
    !!(draft.resolveRound && (!target || ended.has(draft.resolveRound))) ||
    dirty ||
    !online ||
    !room ||
    !draft.text.trim() ||
    (!!automatic && !target && roomChannel.members.length > 0) ||
    !!(draft.handoff && !target) ||
    !!(target && (busy || !routeChoice?.ready || stale))
  const tableReady = !!(
    !materials &&
    !memo &&
    room &&
    online &&
    eligible.length >= 2 &&
    !direct &&
    !thread &&
    !draft.handoff &&
    !draft.resolveRound &&
    !draft.quote &&
    !draft.taskId &&
    !attachment &&
    !loadingFile &&
    !exploration &&
    !low &&
    !stale &&
    !sync.active &&
    !addressError
  )
  const historyAvailable = groupHistoryAllowed(draft, direct, thread, !!materials)
  const state = {
    ...props,
    ...sync,
    ...scroll,
    ...attachments,
    ...draftState,
    thread,
    topic,
    picker,
    pick,
    bills,
    bill,
    jobId,
    input,
    cursor,
    mark,
    boundary,
    explain,
    choosing,
    configure,
    quick,
    reduce,
    fresh,
    setFresh,
    cards,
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
    lighter,
    low,
    routeChoice,
    stale,
    advice,
    eligible,
    relayJob,
    progress,
    canRelay,
    previous,
    auto,
    apply,
    saved,
    history,
    toggleHistory,
    historyAvailable,
    groupHistory: !!target && history && historyAvailable && !fresh,
    allowRead,
    canExplore,
    tableReady,
    exploration,
    busy,
    messages,
    byId,
    ended,
    job,
    fromComposer,
    promote,
    prepare,
    endRound,
    at,
    setMemo,
    reply,
    dirty,
    candidates,
    mention,
    fileError,
    pairError,
    invalidMaterials,
    disabled,
    approve,
  }
  return state
}
export type Chat = ReturnType<typeof useChat>
export type Delivery = ReturnType<typeof useChatState>
export function useChat(props: Props) {
  const state = useChatState(props)
  return { ...state, ...useDelivery(state) }
}
