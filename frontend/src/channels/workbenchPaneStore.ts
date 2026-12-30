import { createStore } from '../shared/store'
import type { DrawerTab, PaneTarget } from './api'

type Selection = { currentJob?: string; previewJob?: string; drawer?: DrawerTab; target?: PaneTarget }
export const clampWidth = (percent: number) =>
  Number.isFinite(percent) ? Math.max(35, Math.min(65, percent)) : 50
export function workbenchPaneStore(task?: string, initialWidth = 50) {
  const store = createStore<Selection>({ currentJob: task })
  // Resizing has its own subscribers so dragging never invalidates the conversation.
  const width = createStore({ percent: clampWidth(initialWidth) })
  const focus = createStore<{ panel: 'chat' | 'desk' }>({ panel: 'desk' })
  const switchPanel = focus.setter('panel')
  const resize = width.setter('percent')
  function pin(currentJob?: string) {
    store.update((previous) =>
      previous.currentJob === currentJob && !previous.previewJob
        ? previous
        : { currentJob, drawer: previous.drawer }
    )
  }
  function openDrawer(drawer?: DrawerTab, path?: string, attemptId?: string, previewJob?: string) {
    switchPanel('desk')
    store.update((previous) => {
      // Each file click is a navigation event, even when the user has since
      // selected another file inside the same diff.
      const target =
        path && (drawer === 'diff' || drawer === 'files')
          ? { path, attemptId: drawer === 'diff' ? attemptId : undefined }
          : undefined
      return previous.drawer === drawer && previous.target === target && previous.previewJob === previewJob
        ? previous
        : { currentJob: previous.currentJob, drawer, target, previewJob }
    })
  }
  return {
    readPanel: () => focus.read().panel,
    subscribePanel: focus.subscribe,
    switchPanel,
    read: store.read,
    subscribe: store.subscribe,
    pin,
    openDrawer,
    // Browsing a card never changes the task whose materials are in the composer.
    navigate: (tab?: DrawerTab, path?: string, attemptId?: string) =>
      openDrawer(tab, path, attemptId, tab ? store.read().previewJob : undefined),
    readWidth: () => width.read().percent,
    subscribeWidth: width.subscribe,
    resize: (percent: number) => resize(clampWidth(percent)),
  }
}
export type WorkbenchPaneStore = ReturnType<typeof workbenchPaneStore>
