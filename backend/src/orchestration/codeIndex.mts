import { createHash } from 'node:crypto'
import { type FSWatcher, watch } from 'node:fs'
import { setImmediate as yieldIO } from 'node:timers/promises'
import { excludedPath, executionTier } from '../../../packages/protocol/index.mts'
import { channelFileAllowed } from '../workspaceFilePolicy.mts'
import {
  capture,
  type Hint,
  lookup,
  makeIndex,
  matchedDirectories,
  publish,
  queryTerms,
} from './codeRanking.mts'

type Snapshot = ReturnType<typeof makeIndex>
type Reader = (file: string, signal: AbortSignal, end: number) => Promise<string | undefined>
type Flight = {
  controller: AbortController
  end: number
  done: Promise<void>
  clients: number
}
type Entry = {
  key: string
  root?: string
  until: number
  watcher?: FSWatcher
  retired?: boolean
  timer?: ReturnType<typeof setTimeout>
  names: string[]
  excluded: string[]
  candidates: Set<string>
  sources: Set<string>
  index: Snapshot
  queries: Map<string, Hint[]>
  flight?: Flight
}
const recent = new Set<Entry>()
function expire(entry: Entry) {
  if (!recent.delete(entry)) return
  clearTimeout(entry.timer)
  entry.watcher?.close()
  entry.flight?.controller.abort()
  entry.queries.clear()
}
export function invalidateCodeIndex(key: string) {
  for (const entry of recent) if (entry.key === key) expire(entry)
}
export function hasWatchedIndex(key: string) {
  for (const entry of recent)
    if (entry.key === key && !entry.retired && entry.watcher && entry.until > Date.now()) return true
  return false
}
function watchWorkspace(root: string, entry: Entry) {
  // Avoid a recursive directory walk on Linux. Reuse only overlapping requests
  // on platforms where the OS cannot watch this tree cheaply.
  if (process.platform === 'linux') return
  const invalidate = () => expire(entry)
  try {
    const watcher = watch(root, { persistent: false, recursive: true }, (kind, file) => {
      const name = file?.replaceAll('\\', '/')
      // Git may create and delete an index lock during a status query.
      // A committed replacement still emits an event for .git/index.
      if (name === '.git/index.lock') return
      if (!name || kind === 'rename' || entry.index.indexed.has(name)) return invalidate()
      if (!entry.candidates.has(name)) return
      // Some Windows filesystems signal access metadata on the first read.
      // Finish the current, identity-checked read but never reuse that generation.
      if (entry.flight) entry.retired = true
      else invalidate()
    })
    watcher.once('error', invalidate)
    entry.watcher = watcher
  } catch {
    // An unwatched entry is discarded as soon as the last reader leaves.
  }
}
function same(a: string[], b: string[]) {
  return a.length === b.length && a.every((name, i) => name === b[i])
}
function acquire(key: string, root: string | undefined, names: string[], excluded: string[]) {
  for (const entry of recent) {
    if (entry.until <= Date.now()) {
      expire(entry)
      continue
    }
    // Compare the small policy and the exact bounded file vector. Two views
    // with the same root, commit, mtime and count can permit different files.
    if (
      entry.retired ||
      entry.key !== key ||
      entry.root !== root ||
      !same(entry.excluded, excluded) ||
      !same(entry.names, names)
    )
      continue
    recent.delete(entry)
    recent.add(entry)
    return entry
  }
  const oldest = recent.values().next().value
  if (recent.size >= 4 && oldest) expire(oldest)
  const candidates = new Set(
    names.filter(
      (name) =>
        !/(?:^|\/)\.{1,2}(?:\/|$)|[\\:\0]|^\/|\/\//.test(name) &&
        !excludedPath(name, excluded) &&
        executionTier(name) === 1 &&
        channelFileAllowed(name)
    )
  )
  const entry: Entry = {
    key,
    root,
    names: names.slice(),
    excluded: excluded.slice(),
    candidates,
    sources: new Set([...candidates].filter((name) => /\.(?:[cm]?[jt]sx?|vue|html?|py|json)$/i.test(name))),
    until: Date.now() + 5000,
    index: makeIndex(candidates),
    queries: new Map(),
  }
  recent.add(entry)
  if (root) watchWorkspace(root, entry)
  entry.timer = setTimeout(() => expire(entry), 5000)
  entry.timer.unref()
  return entry
}

const concurrency = 6
function schedule({ index, sources }: Entry, terms: Set<string>, first: Hint[]) {
  if (index.indexed.size >= Math.min(1000, sources.size)) return { queue: [], windowMs: 0 }
  const directories = matchedDirectories(index, terms, sources)
  const ranked = first.map((hint) => hint.path)
  const queue = new Set<string>()
  // Cover small projects in up to four waves. A literal may be the only
  // difference between two identically named modules in separate folders.
  const small = sources.size <= 4 * concurrency
  const limit = Math.min(1000 - index.indexed.size, small ? sources.size : Math.max(12, directories.size + 2))
  for (const file of [...ranked.slice(0, 2), ...directories, ...ranked, ...sources]) {
    if (sources.has(file) && !index.indexed.has(file)) queue.add(file)
    if (queue.size === limit) break
  }
  // Small projects can use the remaining recon budget even on a retry with
  // few sources left. Cap the wait independently for callers with long deadlines.
  return { queue: [...queue], windowMs: small ? 135 : 36 }
}

async function build(entry: Entry, queue: string[], read: Reader, controller: AbortController, end: number) {
  const { signal } = controller
  const changes = makeIndex([])
  let cursor = 0
  function stopped() {
    if (!signal.aborted && performance.now() >= end) controller.abort()
    return signal.aborted
  }
  async function enrich() {
    while (cursor < queue.length && !stopped()) {
      const file = queue[cursor++]
      try {
        const body = await read(file, signal, end)
        if (stopped()) return
        if (body !== undefined) capture(changes, file, body)
        changes.indexed.add(file)
      } catch {
        if (stopped()) return
      }
      if (cursor % 16 === 0) await yieldIO()
    }
  }
  // A reader may be inside an uninterruptible filesystem call. Its late result
  // must not become part of this generation or start another read.
  const abort = () => controller.abort()
  const timeout = setTimeout(abort, Math.max(0, end - performance.now()))
  const { promise, resolve: finish } = Promise.withResolvers<void>()
  const resolve = () => finish()
  signal.addEventListener('abort', resolve, { once: true })
  try {
    await Promise.race([
      promise,
      Promise.allSettled(Array.from({ length: Math.min(concurrency, queue.length) }, enrich)),
    ])
  } finally {
    clearTimeout(timeout)
    signal.removeEventListener('abort', resolve)
  }
  if (!recent.has(entry) || !entry.flight?.clients || !changes.indexed.size) return
  entry.index = publish(entry.index, changes)
  entry.queries.clear()
}

function start(entry: Entry, queue: string[], read: Reader, end: number) {
  const flight: Flight = { controller: new AbortController(), end, clients: 0, done: Promise.resolve() }
  entry.flight = flight
  // Install the single flight before invoking the supplied reader.
  flight.done = Promise.resolve()
    .then(() => build(entry, queue, read, flight.controller, end))
    .finally(() => {
      if (entry.flight === flight) entry.flight = undefined
    })
  return flight
}
async function join(flight: Flight, deadline: number, signal?: AbortSignal) {
  flight.clients++
  const { promise, resolve: finish } = Promise.withResolvers<void>()
  const resolve = () => finish()
  // Only a caller with a shorter deadline needs its own timer. Otherwise a
  // racing join timeout can detach the last client before build publishes
  // completed reads, even though only one file was still pending.
  const timer =
    deadline < flight.end ? setTimeout(resolve, Math.max(0, deadline - performance.now())) : undefined
  signal?.addEventListener('abort', resolve, { once: true })
  try {
    await Promise.race([flight.done, promise])
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', resolve)
    if (--flight.clients === 0) flight.controller.abort()
  }
}

// Hints confer no authority. Execution revalidates paths and reads fresh snapshots.
export async function locateCode(
  key: string,
  names: string[],
  command: string,
  excluded: string[],
  read: Reader,
  deadline: number,
  workspace?: string,
  signal?: AbortSignal,
  onPartial?: () => void
): Promise<Hint[]> {
  if (signal?.aborted || performance.now() >= deadline) return []
  const query = command.length > 2000 ? `${command.slice(0, 1500)} ${command.slice(-500)}` : command
  const hash = createHash('sha256').update(query).digest('hex')
  const entry = acquire(key, workspace, names, excluded)
  try {
    const cached = entry.queries.get(hash)
    if (cached) {
      entry.queries.delete(hash)
      entry.queries.set(hash, cached)
      return structuredClone(cached)
    }
    const terms = queryTerms(query)
    const initial = entry.index
    const first = lookup(initial, terms, entry.candidates, query)
    const { queue, windowMs } = schedule(entry, terms, first)
    const now = performance.now()
    const enrich = !!(entry.flight || queue.length) && now < deadline - 8
    if (enrich) {
      const flight = entry.flight ?? start(entry, queue, read, Math.min(deadline - 8, now + windowMs))
      await join(flight, deadline - 3, signal)
    }
    if (signal?.aborted || !recent.has(entry) || entry.until <= Date.now()) return []
    // An optional cold read can overrun its wait. Keep only the ranking that
    // finished on time, without caching it or reviving a retired generation.
    if (performance.now() >= deadline) return enrich && !entry.retired ? first : []
    const hints = initial === entry.index ? first : lookup(entry.index, terms, entry.candidates, query)
    // A finished batch can still leave other sources unread. The next
    // lookup must advance the index even when its query is identical.
    if (entry.index.indexed.size === entry.sources.size) {
      if (entry.queries.size >= 32) entry.queries.delete(entry.queries.keys().next().value ?? '')
      entry.queries.set(hash, structuredClone(hints))
    }
    return hints
  } finally {
    if ((entry.retired || (workspace && !entry.watcher)) && !entry.flight?.clients) expire(entry)
    if (entry.index.indexed.size < entry.sources.size) onPartial?.()
  }
}
