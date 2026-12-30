import { type GlobalEventData, validGlobalEvent } from '../../../packages/protocol/index.mts'

// Keep the existing browser event names for desktop clients and archived
// workbench replays. Only validated packets reach typed subscribers.
function notice(name: string) {
  return {
    emit: () => {
      window.dispatchEvent(new Event(name))
    },
    subscribe(fn: () => void) {
      window.addEventListener(name, fn)
      return () => window.removeEventListener(name, fn)
    },
  }
}
function packet<K extends 'orchestration_terminal' | 'orchestration_summary' | 'orchestration_snapshot'>(
  name: string,
  kind: K
) {
  return {
    emit: (detail: GlobalEventData<K>) => {
      window.dispatchEvent(new CustomEvent(name, { detail }))
    },
    subscribe(fn: (value: GlobalEventData<K>) => void) {
      function receive(event: Event) {
        const data: unknown = event instanceof CustomEvent ? event.detail : undefined
        if (validGlobalEvent(kind, data)) fn(data)
      }
      window.addEventListener(name, receive)
      return () => window.removeEventListener(name, receive)
    },
  }
}
export const appEvents = {
  terminal: packet('neko:terminal', 'orchestration_terminal'),
  summary: packet('neko:call-summary', 'orchestration_summary'),
  snapshot: packet('neko:task-snapshot', 'orchestration_snapshot'),
  restored: notice('neko:stream-restored'),
  members: notice('neko:members-changed'),
  setup: notice('neko:setup-members'),
  migrate: notice('neko:migrate'),
  extensions: notice('neko:extensions'),
}
