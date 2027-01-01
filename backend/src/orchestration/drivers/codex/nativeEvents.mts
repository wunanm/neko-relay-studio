import path from 'node:path'
import type { CommandItem, Message, Params } from './events.mjs'

type Item = NonNullable<Params['item']> & { aggregatedOutput?: unknown }
type Turn = NonNullable<Params['turn']> & { items?: Item[] }
type Frame = Message & {
  params?: Params & { turnId?: string }
  result?: {
    data?: { turnId: string; item: Item }[]
    thread?: { id: string; turns?: Turn[] }
  }
  error?: { code?: number }
}
type Send = (frame: { id: number; method: string; params: object }) => void

// Only item-level terminal evidence may close a command. Preserve start order
// when later commands finish first, without inferring success from the turn.
export function commandReceipts(
  publish: (item: Item, done: boolean) => void,
  send: Send,
  delta?: (id: string, text: string) => void
) {
  const active = new Map<string, { command: string; end?: Item }>()
  const closed = new Set<string>()
  let turnId: string | undefined,
    lookup = 0

  function flush(expired = false) {
    for (const [key, entry] of active) {
      if (!entry.end && !expired) break
      active.delete(key)
      if (entry.end) publish(entry.end, true)
    }
  }
  function observe(item: Item, done: boolean, recover = false) {
    const key = item?.id
    if (!key || typeof key !== 'string' || item.type !== 'commandExecution' || closed.has(key)) return
    const entry = active.get(key)
    if (!done) {
      if (entry || recover) return
      active.set(key, { command: item.command })
      publish(item, false)
      return
    }
    if ((entry && entry.command !== item.command) || (recover && !entry)) return
    if (!['completed', 'declined', 'failed'].includes(item.status ?? '')) return
    closed.add(key)
    if (!entry) publish(item, true)
    else {
      // A pending background command must not retain a full tool transcript.
      const output = item.aggregatedOutput
      entry.end = typeof output === 'string' ? { ...item, aggregatedOutput: output.slice(-4096) } : item
      flush()
    }
  }
  function complete(turn: Turn, threadId: string) {
    turnId = turn.id
    if (Array.isArray(turn.items)) for (const item of turn.items) observe(item, true, true)
    if (!active.size) return false
    lookup = 7
    send({
      id: lookup,
      method: 'thread/items/list',
      params: { threadId, turnId, sortDirection: 'desc', limit: 64 },
    })
    return true
  }
  function readLegacy(msg: Frame, threadId: string) {
    const thread = msg.result?.thread
    if (msg.error || thread?.id !== threadId || !Array.isArray(thread.turns)) return
    const turn = thread.turns.find((t) => t?.id === turnId)
    if (turn?.status === 'completed' && Array.isArray(turn.items))
      for (const item of turn.items) observe(item, true, true)
  }
  // Only match a pending ID on this turn. Never replay history or a model turn.
  function lateItem(msg: Frame, threadId: string) {
    const p = msg.params
    if (!p || p.threadId !== threadId || !turnId || p.turnId !== turnId) return
    if (msg.method === 'item/completed' && p.item) observe(p.item, true, true)
    if (msg.method === 'item/commandExecution/outputDelta' && active.has(p.itemId) && !closed.has(p.itemId))
      delta?.(p.itemId, p.delta)
  }
  function supplement(msg: Frame, threadId: string) {
    if (msg.method) lateItem(msg, threadId)
    else if (lookup === 7 && msg.id === 7) {
      lookup = 0
      if (msg.error?.code === -32601) {
        lookup = 8
        send({ id: lookup, method: 'thread/read', params: { threadId, includeTurns: true } })
      } else if (!msg.error && Array.isArray(msg.result?.data)) {
        for (const r of msg.result.data) if (r?.turnId === turnId) observe(r.item, true, true)
      }
    } else if (lookup === 8 && msg.id === 8) {
      lookup = 0
      readLegacy(msg, threadId)
    }
    return !active.size
  }
  function matches(p: Frame['params']) {
    if (!turnId) return true
    if (p?.item?.type === 'commandExecution' && p.turnId !== turnId) return false
    return (!p?.turnId || p.turnId === turnId) && (!p?.turn?.id || p.turn.id === turnId)
  }
  return {
    observe,
    complete,
    supplement,
    flush,
    matches,
    begin(id: string) {
      turnId ??= id
    },
  }
}

export function nativeEvent(item: CommandItem, root: string, done: boolean) {
  if (!['commandExecution', 'fileChange'].includes(item.type)) return
  const action = item.commandActions?.[0]
  const command = item.command ?? ''
  const kind =
    item.type === 'fileChange'
      ? 'edit'
      : /(?:^|[\s"'])(?:node(?:\.exe)?\s+(?:--test|["']?(?:[^\s"']+[./\\])?(?:test|spec)\.[cm]?[jt]s)|(?:npm|pnpm|yarn|cargo|go)\s+(?:run\s+)?test|pytest|vitest|jest|python(?:3)?\s+-m\s+(?:pytest|unittest))(?=$|[\s"'])/i.test(
            command
          )
        ? 'test'
        : /\bGet-ChildItem\b/i.test(command) && /\bGet-Content\b/i.test(command)
          ? 'command'
          : (({ read: 'read', search: 'search', listFiles: 'list' } as Record<string, string>)[
              action?.type ?? ''
            ] ??
            (/\bGet-ChildItem\b/i.test(command)
              ? 'list'
              : /\bGet-Content\b/i.test(command)
                ? 'read'
                : 'command'))
  const file = item.changes?.[0]?.path ?? action?.path
  let name: string | undefined
  if (typeof file === 'string') {
    const rel = path.relative(root, path.resolve(root, file))
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel) && !/[\r\n]/.test(rel))
      name = rel.replaceAll('\\', '/').slice(0, 160)
  }
  const failed =
    item.status === 'failed' ||
    item.status === 'declined' ||
    (Number.isInteger(item.exitCode) && item.exitCode !== 0)
  return { kind, status: done ? (failed ? 'failed' : 'completed') : 'running', ...(name && { file: name }) }
}
