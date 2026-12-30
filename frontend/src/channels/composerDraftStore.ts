import type { Draft } from '../../../packages/protocol/chat.mts'
import { createStore } from '../shared/store'
import type { Attachment } from './composer'
import type { Grant } from './RelayGrantSheet'

// Text drafts survive switching channels. Grants, attachments and modes never enter
// the saved draft payload and are owned by a single mounted conversation.
export function draftRegistry() {
  const drafts = new Map<string, Draft>()
  const emptyDraft: Draft = { text: '' }
  const subscribers = new Map<string, Set<() => void>>()
  function publish(id: string, draft?: Draft) {
    if (draft) drafts.set(id, draft)
    else drafts.delete(id)
    for (const listener of subscribers.get(id) ?? []) listener()
  }
  function subscribe(id: string, notify: () => void) {
    let listeners = subscribers.get(id)
    if (!listeners) {
      listeners = new Set()
      subscribers.set(id, listeners)
    }
    listeners.add(notify)
    return () => {
      listeners.delete(notify)
      if (!listeners.size) subscribers.delete(id)
    }
  }
  return {
    publish,
    subscribe,
    read: (id: string) => drafts.get(id) ?? emptyDraft,
    has: (id: string) => drafts.has(id),
  }
}
export const drafts = draftRegistry()

type Composer = {
  executing: boolean
  picker: boolean
  cursor: number
  choosing: boolean
  quick: string
  fresh: boolean
  grant?: Grant
  approval?: string
  files: (Attachment & { uploadId: string })[]
  loadingFile: boolean
}
export function composerDraftStore() {
  const store = createStore<Composer>({
    executing: false,
    picker: false,
    cursor: 0,
    choosing: false,
    quick: '',
    fresh: false,
    files: [],
    loadingFile: false,
  })
  const commands = {
    setExecuting: store.setter('executing'),
    pick: store.setter('picker'),
    mark: store.setter('cursor'),
    configure: store.setter('choosing'),
    reduce: store.setter('quick'),
    approve: store.setter('grant'),
    setFresh: store.setter('fresh'),
    authorizeRead: store.setter('approval'),
  }
  const uploads = { setFiles: store.setter('files'), reading: store.setter('loadingFile') }
  function revoke(changedTarget: boolean) {
    store.update((current) => ({
      ...current,
      approval: undefined,
      grant: undefined,
      choosing: false,
      ...(changedTarget ? { quick: '', fresh: false } : {}),
    }))
  }
  return { subscribe: store.subscribe, read: store.read, commands, uploads, revoke }
}
export type ComposerDraftStore = ReturnType<typeof composerDraftStore>

type ComposerScope = { modeScope: string; projectId?: string }
export function leavesExecutionScope(previous: ComposerScope, current: ComposerScope) {
  return (
    previous.modeScope !== current.modeScope ||
    (previous.projectId != null && previous.projectId !== current.projectId)
  )
}

type Seat = { id: string; key: string }
export function composerChange(before: readonly Seat[], after: readonly Seat[], targets: readonly string[]) {
  const relevant = targets.length ? before.filter((seat) => targets.includes(seat.id)) : before
  if (relevant.some((seat) => !after.some((next) => seat.id === next.id))) return 'removed'
  if (relevant.some((seat) => after.some((next) => seat.id === next.id && seat.key !== next.key)))
    return 'model'
  return 'same'
}
