export type Draft = {
  route?: 'auto' | 'memo'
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
import { useEffect, useState, useCallback, useSyncExternalStore } from 'react'
import { channels } from './api'
type SavedDraft = Pick<Draft, 'route' | 'text' | 'target' | 'key' | 'quote' | 'handoff' | 'resolveRound'> & {
  revision?: number
}
const drafts = new Map<string, Draft>()
const emptyDraft: Draft = { text: '' }
const subscribers = new Map<string, Set<() => void>>()
function publish(id: string, draft?: Draft) {
  if (draft) drafts.set(id, draft)
  else drafts.delete(id)
  for (const listener of subscribers.get(id) ?? []) listener()
}
const writes = new Map<string, Promise<void>>()
function persist(
  id: string,
  thread: string,
  draftId: string,
  value: SavedDraft | null,
  warn: (message: string) => void
) {
  const previous = writes.get(draftId)
  const job = Promise.resolve(previous)
    .then(async () => {
      if (writes.get(draftId) !== job) return
      await channels.draft(id, thread, value)
    })
    .catch(() => warn('草稿写入失败，当前窗口仍保留内容。'))
    .finally(() => {
      if (writes.get(draftId) === job) writes.delete(draftId)
    })
  writes.set(draftId, job)
}
export function useDraft(
  id: string,
  thread: string,
  revision: number,
  direct: boolean,
  warn: (message: string) => void
) {
  const [restored, loaded] = useState('')
  const draftId = JSON.stringify([id, thread])
  const subscribe = useCallback(
    (notify: () => void) => {
      let listeners = subscribers.get(draftId)
      if (!listeners) {
        listeners = new Set()
        subscribers.set(draftId, listeners)
      }
      listeners.add(notify)
      return () => {
        listeners.delete(notify)
        if (!listeners.size) subscribers.delete(draftId)
      }
    },
    [draftId]
  )
  const draft = useSyncExternalStore(subscribe, () => drafts.get(draftId) ?? emptyDraft)
  useEffect(() => {
    let cancelled = false
    if (!window.desktopAPI?.isDesktop || drafts.has(draftId)) return
    Promise.resolve(writes.get(draftId))
      .then(() => channels.draft(id, thread))
      .then(({ draft: saved }) => {
        if (cancelled || drafts.has(draftId) || !saved) return
        // Before default routing, untargeted drafts were local. Never silently promote one.
        const legacyNote =
          !direct &&
          !saved.route &&
          !saved.target &&
          !saved.resolveRound &&
          !saved.handoff &&
          !saved.text.includes('@')
        publish(draftId, {
          ...saved,
          route: legacyNote ? 'memo' : saved.route,
          restored: saved.revision !== revision,
        })
      })
      .catch(() => {
        if (!cancelled) warn('无法读取草稿')
      })
      .finally(() => {
        if (!cancelled) loaded(draftId)
      })
    return () => {
      cancelled = true
    }
  }, [draftId, id, thread, revision, direct, warn])
  function change(next: Draft) {
    publish(
      draftId,
      next.text || next.target || next.quote || next.taskId || next.route === 'memo' ? next : undefined
    )
    if (window.desktopAPI?.isDesktop) {
      const { route, text, target, key, quote, handoff, resolveRound } = next
      persist(
        id,
        thread,
        draftId,
        text
          ? {
              route,
              text,
              target,
              key,
              quote,
              handoff,
              resolveRound,
              revision: next.restored ? undefined : revision,
            }
          : null,
        warn
      )
    }
  }
  function clearDraft() {
    if (drafts.get(draftId) === draft)
      change({ text: '', route: draft.route === 'memo' ? 'memo' : undefined })
  }
  function recoverDraft() {
    if (!drafts.has(draftId) || !drafts.get(draftId)?.text)
      change({ ...draft, taskId: undefined, restored: true })
  }
  const ready = !window.desktopAPI?.isDesktop || restored === draftId || drafts.has(draftId)
  return { draft, change, clearDraft, recoverDraft, ready }
}
