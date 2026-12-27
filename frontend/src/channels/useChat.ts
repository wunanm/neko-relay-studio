import type { TaskCandidate, TaskRelated } from './taskReferences'
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { composerDraftStore } from './composerDraftStore'
import { taskActions } from './taskActions'
import type { WorkbenchPaneStore } from './workbenchPaneStore'
import type { Channel, Person, Message, Running, Hit, DrawerTab, Panel, OpenPane } from './api'
import { selectRoute } from './selectRoute'
import { groupHistoryAllowed } from './composer'
import { usePreferences } from './usePreferences'
import { useChatCards } from '../components/ChatCards'
import { useDraft } from './drafts'
import { useRoom, type Consultations } from './useRoom'
import { useAttachment } from './useAttachment'
import { useScroll } from './useScroll'
import type { Task } from '../services/core'
import { useExecution } from './useExecution'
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
  executed?: (task: Task, thread: string) => void
  progressPanel?: Panel
  materials?: Materials
  drawer?: DrawerTab
  pane?: WorkbenchPaneStore
  openDrawer: OpenPane
  report: (summary: Consultations) => void
  pin: (id: string) => void
  initialJob?: string
  previewJob?: string
  channel: Channel
  people: Person[]
  update: (roomChannel: Channel) => void
  manage: (id?: string) => void
  projects: { title: string; workspacePath: string }[]
  task: (
    text: string,
    source?: string,
    related?: TaskRelated[],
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
function useChatState(props: Props) {
  const { channel: roomChannel, online, people, update, report, initialJob, hit } = props
  const sync = useRoom(roomChannel, online, update, report)
  const { room, warn, running, postMessage, byId, ended } = sync
  const [thread, topic] = useState('')
  const [composer] = useState(composerDraftStore)
  const controls = useSyncExternalStore(composer.subscribe, composer.read)
  const { grant, quick, picker, approval, fresh, executing } = controls
  const { pick, mark, approve, reduce, authorizeRead, setExecuting } = composer.commands
  const modeScope = JSON.stringify([thread, roomChannel.revision])
  const previousMode = useRef(modeScope)
  useLayoutEffect(() => {
    if (modeScope === previousMode.current) return
    previousMode.current = modeScope
    setExecuting(false)
  }, [modeScope, setExecuting])
  const [bills, bill] = useState<boolean | string>(false)
  const jobId = initialJob ?? ''
  const input = useRef<HTMLTextAreaElement>(null)
  const [boundary, explain] = useState(false)
  const draftState = useDraft(
    roomChannel.id,
    thread,
    roomChannel.revision,
    roomChannel.kind === 'direct',
    warn
  )
  const { draft, change } = draftState
  const attachments = useAttachment(
    JSON.stringify([roomChannel.id, thread, roomChannel.revision, jobId]),
    warn,
    composer.uploads,
    controls
  )
  const { attachment, loadingFile } = attachments
  const scroll = useScroll(thread, topic, hit)
  const cards = useChatCards(online)
  const route = selectRoute({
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
  })
  const {
    direct,
    memo,
    automatic,
    typed,
    first,
    target,
    multiple,
    addressError,
    base,
    imageBlocked,
    low,
    routeChoice,
    stale,
    eligible,
    progress,
    canRelay,
    routes,
  } = route
  const preferences = usePreferences(
    roomChannel,
    target,
    eligible,
    canRelay,
    grant,
    approve,
    reduce,
    warn,
    update
  )
  const { auto: pipeline, history } = preferences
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
  // No one-shot project access or relay grants survive changing recipients or files.
  const previous = useRef({ scope, files: attachments.files })
  useLayoutEffect(() => {
    const changed = previous.current.scope !== scope
    if (changed || previous.current.files !== attachments.files) composer.revoke(changed)
    previous.current = { scope, files: attachments.files }
  }, [scope, attachments.files, composer])
  const project = roomChannel.preferences?.project
  const canExplore = !!(
    !executing &&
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
  const auto = exploration || executing ? undefined : pipeline
  const allowRead = (enabled: boolean) => authorizeRead(enabled ? scope : undefined)
  const busy = running.length >= 2 || running.some((job) => job.target === target)
  const job = roomChannel.tasks.find((jobEntry) => jobEntry.id === jobId) ?? roomChannel.tasks[0]
  function prepare(id: string, text: string, root: string) {
    const seat = roomChannel.members.find((entry) => entry.id === id)
    if (!seat || draft.text.trim()) {
      warn(!seat ? '原工友已离开本群，请先邀请' : '请先处理输入框中现有的草稿。')
      return false
    }
    approve(undefined)
    setExecuting(false)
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
    setExecuting(false)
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
    !executing &&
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
    ...controls,
    ...composer.commands,
    ...preferences,
    ...route,
    ...taskActions(props, sync, draftState, route, attachments),
    thread,
    topic,
    bills,
    bill,
    jobId,
    input,
    boundary,
    explain,
    cards,
    auto,
    historyAvailable,
    groupHistory: !!target && history && historyAvailable && !fresh,
    allowRead,
    canExplore,
    tableReady,
    exploration,
    busy,
    job,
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
  }
  return state
}
export type Chat = ReturnType<typeof useChat>
export type Delivery = ReturnType<typeof useChatState>
export function useChat(props: Props) {
  const state = useChatState(props)
  const delivery = useDelivery(state)
  const execution = useExecution(state)
  return {
    ...state,
    ...delivery,
    execution,
    send: state.executing ? execution.submit : delivery.send,
    disabled: state.executing ? execution.disabled : state.disabled,
  }
}
