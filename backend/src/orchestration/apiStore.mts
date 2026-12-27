import { mkdirSync } from 'node:fs'
import path from 'node:path'
import type { ChatBody, JobRecord, SqlStore } from '../contracts.mjs'
import { errorInfo } from '../errorInfo.mts'
import { required, storedText } from '../required.mts'
import { prepareLibrary } from './channelLibrary.mts'
import { boundRoot, preferenceChange } from './channelPreferences.mts'
import { deliver } from './channelSchema.mts'
import { channelStream } from './channelStream.mts'
import {
  changeChannel,
  channel,
  channelReceipts,
  installChannels,
  linkTask,
  listChannels,
  prepareMessage,
} from './channels.mts'
import { changeLimits, dailyUsage, installBudgets, limits } from './dailyBudget.mts'
import { uiPreferences, uiRecord } from './desktopPreferences.mts'
import type { ChannelDirectory } from './drivers/channelMembers.mts'
import { installExperience } from './experience.mts'
import { installFlights } from './flights.mts'
import { installLedger, readLedger, recordUsage } from './ledger.mts'
import { createMobileHandoffs } from './mobileHandoff.mts'
import { installNotifications } from './notifications.mts'
import { ownership } from './ownership.mts'
import { authorizeProject } from './projectDiscussion.mts'
import { installRecycle, recycle } from './recycle.mts'
import { relayDiscussion } from './relayApproval.mts'
import { createRoom } from './room.mts'
import type { Activity, Body } from './roomTypes.mjs'
import { indexTask, installSearch, searchChannels, searchTasks, taskList } from './taskIndex.mts'
import {
  installTaskStorage,
  migrateTaskStorage,
  packTask,
  readEvents,
  readStoredTask,
  unpackTask,
} from './taskStorage.mts'
import { parseHeader, readHeader as readTaskHeader, type TaskHeader } from './taskHeader.mts'
import { collectTaskObjects } from './taskObjectRefs.mts'
import { installTerminalJournal } from './terminalJournal.mts'

// Read earlier review verdicts without rewriting stored events or usage.
function legacyRevision(status: string, failureReason?: string) {
  return status === 'failed' && failureReason === 'REVIEW_REJECTED'
}

function parseTask(db: SqlStore, json: string, eventsTail?: number): JobRecord {
  const task = unpackTask(db, json, { eventsTail })
  const state = task.orchestration
  if (state.status === 'blocked' && state.blockedReason === 'APPROVAL_REJECTED') {
    state.status = state.approvals?.at(-1)?.gate === 'merge' ? 'rejected' : 'cancelled'
    if (state.status === 'rejected') task.stage = 'REJECTED'
    delete state.blockedReason
  }
  if (legacyRevision(state.status, state.failureReason)) {
    task.stage = 'IN_REVIEW'
    state.status = 'needs_revision'
    state.nodeStates.review.status = 'succeeded'
    delete state.failureReason
  }
  return task
}

// Only the orchestration API opens this database. Legacy launches need no SQLite.
export function createApiStore(
  file: string,
  broadcast: ((arg1: string, arg2: object) => void) | undefined = undefined
) {
  const feeds = channelStream()
  const indexWatchers = new Set<(id?: string) => void>()
  function notifyIndex(id: string | undefined = undefined) {
    for (const listener of indexWatchers) listener(id)
  }
  const previousRelay = new Map()
  function publishRelay(channelId: string, live: Activity[]) {
    if (!broadcast) return
    const relays = live.flatMap(({ target, relay }) => (relay ? [{ channelId, target, relay }] : []))
    if (!relays.length && !previousRelay.has(channelId)) return
    const state = JSON.stringify(relays)
    if (previousRelay.get(channelId) === state) return
    if (relays.length) previousRelay.set(channelId, state)
    else previousRelay.delete(channelId)
    broadcast('relay_state', { channelId, relays })
  }
  const room = createRoom((id, keys, live, chunk, invalidate) => {
    if (!chunk) publishRelay(id, live)
    if (!feeds.has(id)) return
    const activity = live.map(({ partial, ...job }) => job)
    if (!keys.length) return feeds.publish(id, { activity, chunk }, invalidate)
    feeds.publish(
      id,
      {
        activity,
        messages: room.patch(connectionForStore(), id, keys),
        receipts: channelReceipts(connectionForStore(), id, keys),
        channel: channel(connectionForStore(), id),
      },
      invalidate
    )
  })
  const connectionForStore = () => required(database, 'database')
  let database: SqlStore | undefined,
    experience: ReturnType<typeof installExperience> | undefined,
    terminal: ReturnType<typeof installTerminalJournal>,
    flights: ReturnType<typeof installFlights> | undefined,
    notices: ReturnType<typeof installNotifications>,
    owner: ReturnType<typeof ownership> | undefined
  let maintenance: ReturnType<typeof setInterval> | undefined
  let activeAt = Date.now()
  let collected = ''
  function maintenanceIdle() {
    const db = connectionForStore()
    const now = new Date()
    const day = now.toISOString().slice(0, 10)
    if (db.isTransaction || day === collected || now.getTime() - activeAt < 30000) return
    try {
      db.exec('PRAGMA busy_timeout=0')
      collectTaskObjects(db, now)
      collected = day
    } catch (error) {
      console.warn('任务对象回收稍后重试', errorInfo(error).code ?? errorInfo(error).name)
    } finally {
      db.exec('PRAGMA busy_timeout=5000')
    }
  }

  const readHeader = (id: string) => readTaskHeader(connectionForStore(), id)
  type Options = { includeObjects?: boolean; eventsTail?: number }
  type Summary = TaskHeader & { orchestration: { events: JobRecord['orchestration']['events'] } }
  function read(id: string, options: Options & { includeObjects: false }): Summary | undefined
  function read(id: string, options?: Options & { includeObjects?: true }): JobRecord | undefined
  function read(id: string, options: Options): Summary | JobRecord | undefined
  function read(id: string): JobRecord | undefined
  function read(id: string, { includeObjects = true, eventsTail }: Options = {}) {
    if (eventsTail !== undefined && (!Number.isSafeInteger(eventsTail) || eventsTail < 0))
      throw RangeError('事件条数无效。')
    const db = connectionForStore()
    return readStoredTask(db, id, (body) => {
      if (includeObjects) {
        const task = parseTask(db, body, eventsTail)
        if (task.id !== id) throw Error('任务标识不匹配。')
        return task
      }
      const header = parseHeader(id, body)
      const events = !eventsTail
        ? []
        : header._storage
          ? readEvents(db, id, header._storage.length, eventsTail)
          : (unpackTask(db, body, { eventsTail }).orchestration.events ?? [])
      return { ...header, orchestration: { ...header.orchestration, events } }
    })
  }

  // The task and its retry marker are durable together. Derived data can
  // fail independently and is retried from the latest snapshot on restart.
  function refreshIndex(id: string) {
    try {
      connectionForStore().exec('BEGIN IMMEDIATE')
      const task = read(id)
      if (task) required(experience, 'experience').index(task)
      connectionForStore().prepare('DELETE FROM core_index_queue WHERE task_id=?').run(id)
      connectionForStore().exec('COMMIT')
    } catch (e) {
      if (connectionForStore().isTransaction) connectionForStore().exec('ROLLBACK')
      console.warn('经验索引稍后重试', errorInfo(e).code ?? errorInfo(e).name)
    }
  }
  const indexed = new Set(['completed', 'needs_revision', 'failed', 'blocked', 'cancelled', 'rejected'])
  return {
    async open() {
      if (database) return
      const { DatabaseSync } = await import('node:sqlite')
      if (database) return
      mkdirSync(path.dirname(file), { recursive: true })
      const connection = new DatabaseSync(file)
      try {
        connection.exec(`
          PRAGMA busy_timeout=5000;
          PRAGMA journal_mode=WAL;
          PRAGMA synchronous=FULL;
          PRAGMA foreign_keys=ON;
          CREATE TABLE IF NOT EXISTS desktop_preferences(name TEXT PRIMARY KEY,value TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS core_tasks(id TEXT PRIMARY KEY, body TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS core_index_queue(
            task_id TEXT PRIMARY KEY REFERENCES core_tasks(id) ON DELETE CASCADE
          );
          CREATE TABLE IF NOT EXISTS core_screenshots(
            task_id TEXT NOT NULL REFERENCES core_tasks(id) ON DELETE CASCADE,
            image_id TEXT NOT NULL, jpeg BLOB NOT NULL, PRIMARY KEY(task_id, image_id)
          );
          CREATE TABLE IF NOT EXISTS core_writebacks(
            task_id TEXT PRIMARY KEY REFERENCES core_tasks(id), token TEXT NOT NULL, body TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS core_commands(
            scope TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, response TEXT NOT NULL
          );
        `)
        installLedger(connection)
        installChannels(connection)
        installTaskStorage(connection)
        migrateTaskStorage(connection)
        installSearch(connection, (body: unknown) => parseTask(connection, storedText(body)))
        installRecycle(connection)
        installBudgets(connection)
        notices = installNotifications(connection)
        terminal = installTerminalJournal(connection)
        if (file !== ':memory:') {
          owner = ownership(file, DatabaseSync)
          room.recover(connection, owner)
          flights = installFlights(connection, file, owner)
        }
        experience = installExperience(connection, true, { strategy: 'bayes' })
        database = connection
        if (file !== ':memory:') maintenance = setInterval(maintenanceIdle, 60_000).unref()
        for (const row of connectionForStore().prepare('SELECT task_id FROM core_index_queue').all())
          refreshIndex(storedText(row.task_id))
      } catch (error) {
        connection.close()
        throw error
      }
    },
    read,
    readHeader,
    get notices() {
      return notices
    },
    get terminal() {
      return terminal
    },
    get flights() {
      return flights
    },
    get experience() {
      return experience
    },
    defer(id: string, kind: string, reason: string) {
      connectionForStore()
        .prepare('INSERT INTO core_deferred_events(task_id,kind,at,reason) VALUES(?,?,?,?)')
        .run(id, kind, new Date().toISOString(), String(reason).slice(0, 512))
    },
    uiPreferences: (input: unknown) => uiPreferences(connectionForStore(), input),
    uiRecord: (input: unknown) => uiRecord(connectionForStore(), input),
    pendingWrites(): import('./writeback.mts').WriteJournal[] {
      return connectionForStore()
        .prepare('SELECT body FROM core_writebacks')
        .all()
        .map((r) => JSON.parse(String(r.body)))
    },
    claimWrite(row: { pid: number; lease?: string; id: string; token: string }) {
      // A second app instance must never rewind a live writer. Compare the
      // entire old row so concurrent recoverers cannot both take ownership.
      if (owner ? owner.active(row.pid, row.lease) : row.pid === process.pid) return false
      const previous = JSON.stringify(row)
      row.pid = process.pid
      if (owner) row.lease = owner.acquire()
      return (
        connectionForStore()
          .prepare('UPDATE core_writebacks SET body=? WHERE task_id=? AND token=? AND body=?')
          .run(JSON.stringify(row), row.id, row.token, previous).changes === 1
      )
    },
    beginWrite(
      row: {
        id: string
        input: { expectedUpdatedAt: unknown }
        physical: string
        key: string
        lease?: string
        token: string
      },
      retry?: { id: string; token: string }
    ) {
      const busy = () => {
        throw Object.assign(Error('项目正在写回或尚未恢复。'), { status: 409, code: 'WRITEBACK_PENDING' })
      }
      connectionForStore().exec('BEGIN IMMEDIATE')
      try {
        if (readHeader(row.id)?.updatedAt !== row.input.expectedUpdatedAt) busy()
        if (retry) this.dropWrite(retry)
        const base = (p: string) => path.resolve(p).toLowerCase() + path.sep
        for (const other of this.pendingWrites()) {
          const a = base(row.physical),
            b = base(other.physical)
          if (a.startsWith(b) || b.startsWith(a) || row.key === other.key) busy()
        }
        if (owner) row.lease = owner.acquire()
        connectionForStore()
          .prepare('INSERT INTO core_writebacks VALUES (?,?,?)')
          .run(row.id, row.token, JSON.stringify(row))
        connectionForStore().exec('COMMIT')
      } catch (e) {
        connectionForStore().exec('ROLLBACK')
        throw e
      }
    },
    saveWrite(row: { id: string; token: string }) {
      const result = connectionForStore()
        .prepare('UPDATE core_writebacks SET body=? WHERE task_id=? AND token=?')
        .run(JSON.stringify(row), row.id, row.token)
      if (!result.changes) throw Error('写回记录已失效')
    },
    dropWrite(row: { id: string; token: string }, connection = connectionForStore()) {
      const result = connection
        .prepare('DELETE FROM core_writebacks WHERE task_id=? AND token=?')
        .run(row.id, row.token)
      if (!result.changes) throw Error('找不到原写回记录')
    },
    hasCommand(scope: string) {
      return Boolean(connectionForStore().prepare('SELECT 1 FROM core_commands WHERE scope=?').get(scope))
    },
    budgets(input: unknown, ids: string[]) {
      const policy = input
        ? changeLimits(connectionForStore(), input as Parameters<typeof changeLimits>[1], ids)
        : limits(connectionForStore())
      return { policy, usage: dailyUsage(connectionForStore(), new Date().toISOString()) }
    },
    searchText: (query: string) => searchTasks(connectionForStore(), query),
    list: () => taskList(connectionForStore()),
    room: (task: JobRecord) => room.request(connectionForStore(), task, undefined, [], false),
    recycle(body?: Parameters<typeof recycle>[1], legacy?: Parameters<typeof recycle>[2]) {
      const result = recycle(connectionForStore(), body, legacy, room.busyIn)
      if (body) notifyIndex()
      return result
    },
    watchChannelIndex(listener: (id?: string) => void) {
      indexWatchers.add(listener)
      return () => indexWatchers.delete(listener)
    },
    sharedIndex() {
      return connectionForStore()
        .prepare(`SELECT c.id,c.kind,c.title,c.revision,coalesce(json_extract(p.body,'$.pin'),0) pin
        FROM core_channels c LEFT JOIN channel_preferences p ON p.channel_id=c.id
        WHERE NOT EXISTS (SELECT 1 FROM core_recycle r WHERE r.kind='channel' AND r.id=c.id)
        ORDER BY pin DESC, c.updated DESC, c.rowid DESC`)
        .all() as { id: string; kind: 'group' | 'direct'; title: string; revision: number; pin: number }[]
    },
    sharedSeats(ids: string[]) {
      return connectionForStore()
        .prepare(`SELECT channel_id channelId,member_id id,option_key key, role='主理人' AS lead FROM channel_members
        WHERE channel_id IN (SELECT value FROM json_each(?)) ORDER BY rowid`)
        .all(JSON.stringify(ids)) as { channelId: string; id: string; key: string; lead: number }[]
    },
    mobileHandoffs: () => createMobileHandoffs(connectionForStore()),
    pendingDecision(id: string, root: string) {
      const notice = room.patch(connectionForStore(), id, [`${root}-end`])[0]
      return notice?.relay?.kind === 'decision' && !notice.collapsed && !!notice.relay.question?.prompt
    },
    channels: () => listChannels(connectionForStore()),
    lastConsultations() {
      // Only numeric receipts, never messages from other channels.
      return connectionForStore()
        .prepare(`SELECT agent_id agent,model,json_extract(snapshot,'$.profile.reasoningEffort') effort,
        json_extract(snapshot,'$.context.preset') preset,input_tokens input,output_tokens output
        FROM core_ledger WHERE json_extract(snapshot,'$.channelId') IS NOT NULL AND phase='usage_recorded'
        AND input_tokens IS NOT NULL AND output_tokens IS NOT NULL ORDER BY rowid DESC LIMIT 100`)
        .all()
    },
    channelSearch: (query: string) => searchChannels(connectionForStore(), query),
    changeChannel(input: Parameters<typeof changeChannel>[1], directory: ChannelDirectory) {
      const edited = changeChannel(connectionForStore(), input, directory)
      if (input.action !== 'create') room.revokeExploration(edited.id)
      notifyIndex(edited.id)
      return edited
    },
    channel: (id: string) => channel(connectionForStore(), id),
    boundRoot: (id: string) => boundRoot(connectionForStore(), id),
    channelMessages: (id: string, keys: string[]) => room.executionContext(connectionForStore(), id, keys),
    async preferences(
      id: string,
      body: Parameters<typeof preferenceChange>[2],
      options: { protectedPaths?: string[] }
    ) {
      const result = await preferenceChange(
        connectionForStore(),
        channel(connectionForStore(), id),
        body,
        options
      )
      if (body.action === 'project') room.revokeExploration(id)
      if (body.action === 'draft') return result
      if (body.action === 'pin' || body.action === 'migrate') notifyIndex(id)
      const updated = channel(connectionForStore(), id)
      if (feeds.has(id)) {
        const activity = room.activity(id).map(({ partial, ...job }) => job)
        feeds.publish(
          id,
          {
            channel: updated,
            activity,
            ...('key' in result &&
              result.key && { messages: room.patch(connectionForStore(), id, [result.key]) }),
          },
          'key' in result && !!result.key
        )
      }
      return { channel: updated }
    },
    channelReceipts: (id: string) => channelReceipts(connectionForStore(), id),
    prepareLibrary(id: string, body: ChatBody, refresh: () => ChannelDirectory) {
      return prepareLibrary(() => prepareMessage(connectionForStore(), id, body, refresh(), read))
    },
    channelRoom(
      id: string,
      body: ChatBody | undefined,
      directory: ChannelDirectory,
      cards: boolean,
      refresh = () => directory,
      options?: { protectedPaths?: string[] },
      library?: Awaited<ReturnType<typeof prepareLibrary>>
    ) {
      if (body?.relay != null && body.action != null)
        throw Object.assign(Error('协作不能同时提交其他操作。'), { status: 400 })
      const req = prepareMessage(connectionForStore(), id, body, directory, read)
      if (body?.libraryIds !== undefined) {
        if (!library) throw Object.assign(Error('请通过本机选择资料。'), { status: 403 })
        req.agent = library(req)
      }
      req.group.learning = required(experience, 'experience').stamp()
      if (body?.explore !== undefined) {
        const access = authorizeProject(
          req,
          () => ({
            channel: channel(connectionForStore(), id),
            root: boundRoot(connectionForStore(), id),
            route: refresh().routes.get(body.optionKey ?? ''),
          }),
          options
        )
        return room.request(
          connectionForStore(),
          req.task,
          req.input,
          [],
          false,
          req.group,
          req.agent,
          undefined,
          access
        )
      }
      if (body?.relay != null && !body.action)
        return relayDiscussion(connectionForStore(), id, body as Body, req, refresh, read, room)
      return room.request(connectionForStore(), req.task, req.input, [], cards, req.group, req.agent)
    },
    channelFeed(id: string) {
      channel(connectionForStore(), id)
      return (last: string | undefined, send: Parameters<typeof feeds.connect>[3]) =>
        feeds.connect(
          id,
          last,
          () => {
            const group = channel(connectionForStore(), id)
            group.learning = required(experience, 'experience').stamp()
            return {
              ...room.snapshotFor(connectionForStore(), null, id, group),
              channel: group,
              receipts: channelReceipts(connectionForStore(), id),
            }
          },
          send
        )
    },
    channelActivity: room.activity,
    runningRelays: room.relays,
    roomBusy: room.busy,
    stopRoom: () => {
      feeds.close()
      room.close()
    },
    ledger: (id: string) => readLedger(connectionForStore(), id),
    saveImages(id: string, images: Map<string, Uint8Array>) {
      const insert = connectionForStore().prepare(
        'INSERT OR IGNORE INTO core_screenshots(task_id,image_id,jpeg) VALUES(?,?,?)'
      )
      for (const [key, jpeg] of images) insert.run(id, key, jpeg)
    },
    image(id: string, key: string) {
      const bytes = connectionForStore()
        .prepare('SELECT jpeg FROM core_screenshots WHERE task_id=? AND image_id=?')
        .get(id, key)?.jpeg
      return bytes instanceof Uint8Array ? bytes : undefined
    },
    // Synchronous transaction. Never perform provider or network I/O here.
    commit(scope: string | null, fingerprint: string | null, apply: (db: SqlStore) => JobRecord | undefined) {
      connectionForStore().exec('BEGIN IMMEDIATE')
      try {
        const prior =
          scope && connectionForStore().prepare('SELECT * FROM core_commands WHERE scope = ?').get(scope)
        let task: ReturnType<typeof parseTask>,
          delivery: string | undefined,
          reindex = false
        if (prior) {
          if (prior.fingerprint !== fingerprint) {
            throw Object.assign(new Error('幂等键已用于其他请求'), {
              code: 'IDEMPOTENCY_KEY_REUSED',
              status: 409,
            })
          }
          task = parseTask(connectionForStore(), storedText(prior.response))
        } else {
          const applied = apply(connectionForStore())
          if (!applied) {
            connectionForStore().exec('ROLLBACK')
            return {}
          }
          activeAt = Date.now()
          task = applied
          const json = packTask(connectionForStore(), task)
          reindex =
            indexed.has(task.orchestration.status) ||
            indexed.has(
              connectionForStore()
                .prepare(
                  "SELECT json_extract(body,'$.orchestration.status') AS status FROM core_tasks WHERE id=?"
                )
                .get(task.id)?.status as string
            )
          connectionForStore()
            .prepare('INSERT INTO core_tasks VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET body=excluded.body')
            .run(task.id, json)
          indexTask(connectionForStore(), task)
          linkTask(connectionForStore(), task, task.channelId)
          delivery = deliver(connectionForStore(), task)
          flights?.settle(task)
          recordUsage(connectionForStore(), task)
          if (reindex)
            connectionForStore().prepare('INSERT OR IGNORE INTO core_index_queue VALUES(?)').run(task.id)
          if (scope)
            connectionForStore()
              .prepare('INSERT INTO core_commands VALUES (?, ?, ?)')
              .run(scope, fingerprint, json)
        }
        connectionForStore().exec('COMMIT')
        if (delivery && task.channelId) room.changed(task.channelId, [delivery])
        if (reindex) refreshIndex(task.id)
        if (!prior && task) flights?.committed(task)
        return { task, replay: Boolean(prior) }
      } catch (error) {
        if (connectionForStore().isTransaction) connectionForStore().exec('ROLLBACK')
        throw error
      }
    },
    close() {
      clearInterval(maintenance)
      const stopping = experience?.close()
      flights?.close()
      flights = undefined
      owner?.close()
      owner = undefined
      database?.close()
      database = experience = undefined
      return stopping
    },
  }
}
