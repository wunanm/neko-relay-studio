import type { ChatBody } from '../contracts.mjs'
import type { ChannelDirectory } from './drivers/channelMembers.mts'
export type ChannelSeat = { id: string; key: string; role?: string }
type SummaryTask = {
  updatedAt?: string
  createdAt?: string | null
  executionThread?: string | null
  id: string
  title: string
  status: string
  version: number
}
type ChannelUsage = { calls: number; tokens: number; missing: number; unknown: number }
type ChannelRow = {
  id: string
  title: string
  kind: string
  revision: number
  created: string
  updated: string
  last?: string
}
export type Channel = ChannelRow & {
  members: ChannelSeat[]
  tasks: SummaryTask[]
  legacy: boolean
  learning?: number
  usage: ChannelUsage
  preferences: {
    project?: { id: string; label: string }
    history?: boolean
    prior?: boolean
    pin?: number
    relay?: object
    preset?: object
  }
}
type ChannelReceipt = {
  provider: string
  agentId: string
  model: string
  phase: string
  input: number
  output: number
  messageId: string
  [field: string]: unknown
}
export type PreparedMessage = {
  group: Channel
  task?: JobRecord
  agent?: ReturnType<typeof bindMember>
  input?: ChatBody
}

import { randomUUID } from 'node:crypto'
import type { JobRecord, SqlStore } from '../contracts.mjs'
import { required } from '../required.mts'
import { installPreferences } from './channelPreferences.mts'
import { installUsage, upgradeRoom } from './channelSchema.mts'
import { describeReceipt } from './drivers/catalog.mts'
import { bindMember, identity } from './drivers/channelMembers.mts'
import { installLedger } from './ledger.mts'

function check(ok: unknown, message = '频道参数无效', status = 400): asserts ok {
  if (!ok) throw Object.assign(Error(message), { status })
}
function atomic<T>(db: SqlStore, fn: () => T) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (e) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw e
  }
}

// Install only after the legacy tables exist. DDL, backfill and row copies
// must either all succeed or leave the old application database untouched.
export function installChannels(db: SqlStore) {
  atomic(db, () => {
    const version = required(required(db.prepare('PRAGMA user_version').get(), 'get').user_version, 'version')
    check(Number(version) <= 3, '数据库版本较新，请升级 Neko 后打开。', 409)
    db.exec(`CREATE TABLE IF NOT EXISTS core_channels(
      id TEXT PRIMARY KEY,title TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('group','direct')),
      revision INTEGER NOT NULL DEFAULT 1,created TEXT NOT NULL,updated TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS channel_members(
      channel_id TEXT NOT NULL REFERENCES core_channels(id) ON DELETE CASCADE,member_id TEXT NOT NULL,
      option_key TEXT NOT NULL,role TEXT NOT NULL,PRIMARY KEY(channel_id,member_id));
      CREATE TABLE IF NOT EXISTS channel_tasks(
      task_id TEXT PRIMARY KEY REFERENCES core_tasks(id) ON DELETE CASCADE,
      channel_id TEXT NOT NULL REFERENCES core_channels(id));
      CREATE INDEX IF NOT EXISTS tasks_by_channel ON channel_tasks(channel_id);
      INSERT OR IGNORE INTO core_channels(id,title,kind,created,updated)
        SELECT id,coalesce(json_extract(body,'$.title'),'历史任务'),'group',
        coalesce(json_extract(body,'$.createdAt'),''),coalesce(json_extract(body,'$.updatedAt'),'')
        FROM core_tasks WHERE id NOT IN (SELECT task_id FROM channel_tasks);
      INSERT OR IGNORE INTO channel_tasks SELECT id,id FROM core_tasks WHERE id IN (SELECT id FROM core_channels);`)
    if (
      db
        .prepare('pragma table_info(core_ledger)')
        .all()
        .some((r) => r.name === 'task_id' && r.notnull)
    ) {
      db.exec('ALTER TABLE core_ledger RENAME TO old_v4_ledger')
      installLedger(db)
      db.exec('INSERT INTO core_ledger SELECT * FROM old_v4_ledger ORDER BY rowid; DROP TABLE old_v4_ledger')
      installLedger(db)
    }
    upgradeRoom(db)
    installPreferences(db)
    if (
      !db
        .prepare('pragma table_info(core_room)')
        .all()
        .some((column) => column.name === 'hidden')
    )
      db.exec('ALTER TABLE core_room ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0')
    db.exec(
      "CREATE INDEX IF NOT EXISTS room_by_batch ON core_room(channel_id,json_extract(profile,'$.batch')) WHERE sender='user' AND kind='ask'"
    )
    installUsage(db)
    db.exec(`CREATE TABLE IF NOT EXISTS channel_rounds(
      root TEXT PRIMARY KEY,channel_id TEXT NOT NULL REFERENCES core_channels(id) ON DELETE CASCADE,
      owner INTEGER NOT NULL,lease TEXT,limit_calls INTEGER NOT NULL,result TEXT NOT NULL);`)
    if (Number(version) < 1) db.exec('PRAGMA user_version=1')
    db.exec(
      "CREATE INDEX IF NOT EXISTS ledger_by_channel ON core_ledger(json_extract(snapshot,'$.channelId'))"
    )
  })
}

export function linkTask(db: SqlStore, task: JobRecord, channelId?: string) {
  if (db.prepare('SELECT 1 FROM channel_tasks WHERE task_id=?').get(task.id)) return
  if (channelId != null) {
    check(
      typeof channelId === 'string' && db.prepare('SELECT 1 FROM core_channels WHERE id=?').get(channelId),
      '会话不存在'
    )
    db.prepare('UPDATE core_channels SET updated=? WHERE id=?').run(task.updatedAt, channelId)
  } else {
    db.prepare("INSERT INTO core_channels(id,title,kind,created,updated) VALUES(?,?,'group',?,?)").run(
      task.id,
      task.title ?? '任务',
      task.createdAt ?? task.updatedAt ?? '',
      task.updatedAt ?? ''
    )
  }
  db.prepare('INSERT INTO channel_tasks VALUES(?,?)').run(task.id, channelId ?? task.id)
}

// Old consultations already have stable invocation keys. Join receipts in place,
// without rewriting the original account snapshots or including private peers.
// Drive the fallback from this channel's messages and probe the unique
// invocation ID. NULL channel IDs are common on older task receipts.
const receiptScope = `rowid IN (
  SELECT rowid FROM (SELECT rowid FROM core_ledger
    WHERE json_extract(snapshot,'$.channelId')=? ORDER BY rowid DESC LIMIT 100)
  UNION ALL
  SELECT l.rowid FROM core_room m CROSS JOIN core_ledger l
    WHERE m.channel_id=? AND m.peer='' AND m.target IS NOT NULL
      AND l.invocation_id='chat-'||m.id AND json_extract(l.snapshot,'$.channelId') IS NULL)`
export function channel(db: SqlStore, id: string) {
  const row = db.prepare('SELECT * FROM core_channels WHERE id=?').get(id) as Channel | undefined
  check(row, '找不到会话', 404)
  row.preferences = JSON.parse(
    String(db.prepare('SELECT body FROM channel_preferences WHERE channel_id=?').get(id)?.body ?? '{}')
  )
  row.members = db
    .prepare('SELECT member_id id,option_key key,role FROM channel_members WHERE channel_id=? ORDER BY rowid')
    .all(id) as ChannelSeat[]
  row.tasks = db
    .prepare(`SELECT task_id id,json_extract(body,'$.title') title,json_extract(body,'$.createdAt') createdAt,
      json_extract(body,'$.updatedAt') updatedAt,
      json_extract(body,'$.executionThread') executionThread,json_extract(body,'$.orchestration.status') status,
    json_extract(body,'$.orchestration.planVersion') version FROM channel_tasks JOIN core_tasks ON task_id=core_tasks.id
    WHERE channel_id=? ORDER BY channel_tasks.rowid DESC`)
    .all(id) as SummaryTask[]
  row.legacy = row.tasks.some((t: { id: string }) => t.id === row.id)
  row.last = (
    db
      .prepare(
        "SELECT text,at FROM core_room WHERE channel_id=? AND peer='' AND hidden=0 ORDER BY seq DESC LIMIT 1"
      )
      .get(id) as { text?: string } | undefined
  )?.text?.slice(0, 100)
  row.usage = (db
    .prepare('SELECT calls,tokens,missing,unknown FROM channel_usage WHERE channel_id=?')
    .get(id) as ChannelUsage | undefined) ?? { calls: 0, tokens: 0, missing: 0, unknown: 0 }
  return row
}
export function receiptQuery(keys = false) {
  const filter = keys
    ? "invocation_id IN (SELECT 'chat-'||value FROM json_each(?)) AND json_extract(snapshot,'$.channelId')=?"
    : receiptScope
  return `SELECT agent_id agentId,provider,model,phase,input_tokens input,output_tokens output,
    json_extract(snapshot,'$.billedMicros') billed,updated_at at,
    json_extract(snapshot,'$.profile.memberId') memberId,json_extract(snapshot,'$.profile.driverId') driver,
    json_extract(snapshot,'$.profile.reasoningEffort') effort,json_extract(snapshot,'$.usage.cached') cached,
    json_extract(snapshot,'$.usage.thinking') thinking,json_extract(snapshot,'$.usage.reportedTotal') reportedTotal,
    substr(invocation_id,6) messageId,json_extract(snapshot,'$.context.relay') relay,
    json_extract(snapshot,'$.context.mode') mode,json_extract(snapshot,'$.context.stage') stage,
    json_extract(snapshot,'$.context.explore') explore,
    json_extract(snapshot,'$.context.quick') quick,
    json_extract(snapshot,'$.context.step') step,json_extract(snapshot,'$.context.reviewing') reviewing,
    json_extract(snapshot,'$.context.rework') rework,
    (SELECT quote FROM core_room WHERE id=substr(core_ledger.invocation_id,6) AND kind='resume' AND channel_id=json_extract(core_ledger.snapshot,'$.channelId')) resume,
    json_extract(snapshot,'$.relayResult.kind') outcome,json_extract(snapshot,'$.context.bytes') bytes,
    json_extract(snapshot,'$.context.history') history,json_extract(snapshot,'$.context.preset') preset
    FROM core_ledger WHERE ${filter} ORDER BY rowid DESC LIMIT 100`
}
export function channelReceipts(db: SqlStore, id: string, keys: string[] | undefined = undefined) {
  return (db.prepare(receiptQuery(!!keys)).all(keys ? JSON.stringify(keys) : id, id) as ChannelReceipt[]).map(
    describeReceipt
  )
}
export function listChannels(db: SqlStore) {
  const rows = db
    .prepare(`SELECT c.*,(SELECT text FROM core_room WHERE channel_id=c.id AND peer='' AND hidden=0
      ORDER BY seq DESC LIMIT 1) AS last FROM core_channels c ORDER BY updated DESC,c.rowid DESC`)
    .all() as ChannelRow[]
  const channels = new Map<string, Channel>(
    rows.map((row) => [
      row.id,
      {
        ...row,
        preferences: {},
        last: row.last?.slice(0, 100),
        legacy: false,
        tasks: [],
        members: [],
        usage: { calls: 0, tokens: 0, missing: 0, unknown: 0 },
      },
    ])
  )
  for (const { channel_id, ...seat } of db
    .prepare('SELECT channel_id,member_id id,option_key key,role FROM channel_members ORDER BY rowid')
    .iterate() as Iterable<{ channel_id: string } & ChannelSeat>) {
    required(channels.get(channel_id), 'get').members.push(seat)
  }
  for (const { channel_id, ...task } of db
    .prepare(`SELECT channel_id,task_id id,json_extract(body,'$.title') title,json_extract(body,'$.createdAt') createdAt,
      json_extract(body,'$.updatedAt') updatedAt,
      json_extract(body,'$.executionThread') executionThread,
      json_extract(body,'$.orchestration.status') status,json_extract(body,'$.orchestration.planVersion') version
      FROM channel_tasks JOIN core_tasks ON task_id=core_tasks.id ORDER BY channel_tasks.rowid DESC`)
    .iterate() as Iterable<{ channel_id: string } & SummaryTask>) {
    const row = required(channels.get(channel_id), 'row')
    row.tasks.push(task)
    if (task.id === channel_id) row.legacy = true
  }
  for (const { scope, ...usage } of db
    .prepare('SELECT channel_id scope,calls,tokens,missing,unknown FROM channel_usage')
    .iterate() as Iterable<{ scope: string } & ChannelUsage>) {
    if (channels.has(scope)) required(channels.get(scope), 'get').usage = usage
  }
  for (const row of db.prepare('SELECT channel_id,body FROM channel_preferences').iterate() as Iterable<{
    channel_id: string
    body: string
  }>) {
    if (channels.has(row.channel_id))
      required(channels.get(row.channel_id), 'get').preferences = JSON.parse(row.body)
  }
  return [...channels.values()]
}
function validRoster(members: readonly unknown[], kind: string) {
  return Array.isArray(members) && members.length >= 1 && members.length <= (kind === 'direct' ? 1 : 32)
}
function saveGroupHistory(db: SqlStore, id: string, history: unknown, preferences?: object) {
  if (history === undefined) return
  db.prepare(
    'INSERT INTO channel_preferences(channel_id,body) VALUES(?,?) ON CONFLICT(channel_id) DO UPDATE SET body=excluded.body'
  ).run(id, JSON.stringify({ ...preferences, history }))
}
function channelIdFor(action: string, id?: string) {
  if (action === 'create') return `ch-${randomUUID()}`
  check(action === 'edit' && typeof id === 'string' && id.length > 0)
  return required(id, 'channel id')
}
export function changeChannel(
  db: SqlStore,
  input: import('../../../packages/protocol/index.mts').ChannelRequest,
  directory: ChannelDirectory
) {
  return atomic(db, () => {
    const { members, kind } = input
    const create = input.action === 'create'
    const id = channelIdFor(input.action, input.id)
    const prev = create ? null : channel(db, id)
    if (prev) check(prev.revision === input.revision && prev.kind === kind, '会话已变更，请刷新后再试', 409)
    const title = typeof input.title === 'string' ? input.title.trim() : ''
    check(['direct', 'group'].includes(kind) && title && title.length <= 80, '请输入会话名称')
    check(validRoster(members, kind), '请选择 1 至 32 位工友')
    check(input.groupHistory === undefined || (kind === 'group' && typeof input.groupHistory === 'boolean'))
    const ids = new Set()
    for (const m of members) {
      check(
        m &&
          typeof m.id === 'string' &&
          !ids.has(m.id) &&
          typeof m.key === 'string' &&
          typeof (m.role ?? '') === 'string' &&
          (m.role ?? '').length <= 50,
        '工友重复或配置无效'
      )
      const old = prev?.members?.find((p: { id: string }) => p.id === m.id)
      check(kind !== 'direct' || !prev || old, '私聊不能更换对象')
      if (!old || old.key !== m.key)
        check(directory.routes.get(m.key)?.profile.memberId === m.id, '工友配置已失效', 409)
      ids.add(m.id)
    }
    if (kind === 'direct' && create) {
      const match = db
        .prepare(
          "SELECT id FROM core_channels JOIN channel_members ON channel_id=id WHERE kind='direct' AND member_id=?"
        )
        .get(members[0].id)
      if (match) return channel(db, String(match.id))
    }
    const at = new Date().toISOString()
    if (create) db.prepare('INSERT INTO core_channels VALUES(?,?,?,1,?,?)').run(id, title, kind, at, at)
    else {
      db.prepare('UPDATE core_channels SET title=?,revision=revision+1,updated=? WHERE id=?').run(
        title,
        at,
        id
      )
      db.prepare('DELETE FROM channel_members WHERE channel_id=?').run(id)
    }
    for (const m of members)
      db.prepare('INSERT INTO channel_members VALUES(?,?,?,?)').run(id, m.id, m.key, m.role ?? '')
    saveGroupHistory(db, id, input.groupHistory, prev?.preferences)
    return channel(db, id)
  })
}

export function prepareMessage(
  db: SqlStore,
  id: string,
  input: ChatBody | undefined,
  directory: ChannelDirectory,
  read: (id: string) => JobRecord | undefined
): PreparedMessage {
  const group = channel(db, id)
  if (input === undefined || input?.action === 'cancel') return { group, input }
  check(input && typeof input === 'object' && !input.peer)
  check(group.revision === input.revision, '本群成员配置已更新，请重新确认。', 409)
  if (input.action === 'withdraw') return { group, input }
  if (input.regenerate != null) {
    const original = db
      .prepare(
        `SELECT target,thread,quote,text,json_extract(profile,'$.libraryCount') libraryCount
         FROM core_room WHERE channel_id=? AND id=? AND sender='user' AND kind='ask'`
      )
      .get(id, input.regenerate)
    check(
      original &&
        original.target === input.target &&
        !input.relay &&
        !input.resolveRound &&
        !input.handoff &&
        !input.context &&
        !input.quickKey &&
        !input.taskId,
      '无法重生成，请重新点名。',
      409
    )
    check(!original.libraryCount, '原问题使用了资料库，请重新选择资料后发送。', 409)
    check(
      (original.thread ?? null) === (input.thread ?? null) &&
        (original.quote ?? null) === (input.quote ?? null),
      '引用已变化',
      409
    )
    check(String(original.text).split('\n〔本轮附件 · ')[0] === input.message, '原问题已变化', 409)
  }
  let task: JobRecord | undefined
  if (input.taskId != null) {
    check(
      group.tasks.some((t: { id: string }) => t.id === input.taskId),
      '任务不在当前会话内',
      403
    )
    task = read(input.taskId)
  }
  check(!input.context || task, '没有选中任务')
  if (group.kind === 'direct') check(group.members[0].id === input.target && !input.handoff, '私聊对象无效')
  let agent: ReturnType<typeof bindMember> | undefined
  if (input.target != null) {
    const member = group.members.find((m: { id: string }) => m.id === input.target)
    check(member, '只能点名本群工友', 403)
    check(input.optionKey === member.key, '型号已变更，请重新确认', 409)
    agent = bindMember(directory, member)
    if (input.quickKey != null) {
      // One explicit low-effort consultation. No switch of vendor, account,
      // model family or cost type, and never change the saved seat.
      const quick = directory.routes.get(input.quickKey),
        current = required(directory.routes.get(member.key), 'current')
      check(
        !input.relay &&
          !input.handoff &&
          !input.resolveRound &&
          !input.context &&
          !input.taskId &&
          !input.quote &&
          !input.thread &&
          group.kind === 'group' &&
          quick?.option.effort === 'low' &&
          ['medium', 'high', 'xhigh', 'max'].includes(current.option.effort) &&
          quick.option.driver === current.option.driver &&
          quick.option.model === current.option.model &&
          quick.profile.accountRef === current.profile.accountRef &&
          quick.option.price === current.option.price &&
          (quick.profile.connectionId === current.profile.connectionId ||
            (quick.entry === current.entry &&
              quick.entry.separateTierConnections &&
              current.profile.connectionId === current.option.agentId &&
              quick.profile.connectionId === quick.option.agentId)),
        '省量直答仅适用于本群同一工友、同一接入与型号的低档。',
        409
      )
      agent = bindMember(directory, { ...member, key: input.quickKey })
    }
    if (input.handoff && typeof input.quote === 'string') {
      const sender = db
        .prepare('SELECT sender FROM core_room WHERE channel_id=? AND id=?')
        .get(id, input.quote)?.sender
      check(typeof sender === 'string' && sender && identity(sender) !== member.id, '请选择其他工友接手')
    }
  }
  return { group, task, agent, input: { ...input, peer: '', modelId: agent?.modelId } }
}
