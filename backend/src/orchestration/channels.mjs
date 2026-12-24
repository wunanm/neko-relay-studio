import { randomUUID } from 'node:crypto'
import { installLedger } from './ledger.mjs'
import { bindMember, identity } from './drivers/channelMembers.mjs'

const check = (ok, message = '频道参数无效', status = 400) => {
  if (!ok) throw Object.assign(Error(message), { status })
}
function atomic(db, fn) {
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
export function installChannels(db) {
  atomic(db, () => {
    const version = db.prepare('PRAGMA user_version').get().user_version
    check(version <= 1, '数据库版本较新，请升级 Neko 后打开。', 409)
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
    const legacy = !db
      .prepare('pragma table_info(core_room)')
      .all()
      .some((r) => r.name === 'channel_id')
    if (
      legacy ||
      !db
        .prepare('pragma foreign_key_list(core_room)')
        .all()
        .some((r) => r.from === 'channel_id' && r.on_delete === 'CASCADE')
    ) {
      db.exec(`ALTER TABLE core_room RENAME TO old_v4_room;
        CREATE TABLE core_room(seq INTEGER PRIMARY KEY,task_id TEXT REFERENCES core_tasks(id) ON DELETE CASCADE,
        id TEXT UNIQUE NOT NULL,peer TEXT NOT NULL,thread TEXT,sender TEXT NOT NULL,target TEXT,kind TEXT NOT NULL,
        quote TEXT,text TEXT NOT NULL,at TEXT NOT NULL,cards INTEGER NOT NULL DEFAULT 0,
        channel_id TEXT NOT NULL REFERENCES core_channels(id) ON DELETE CASCADE,profile TEXT);
        INSERT INTO core_room SELECT *${legacy ? ',task_id,NULL' : ''} FROM old_v4_room;
        DROP TABLE old_v4_room;
        CREATE INDEX room_by_task ON core_room(task_id,peer,seq);
        CREATE INDEX room_by_channel ON core_room(channel_id,peer,seq);`)
    }
    db.exec(`CREATE TABLE IF NOT EXISTS channel_rounds(
      root TEXT PRIMARY KEY,channel_id TEXT NOT NULL REFERENCES core_channels(id) ON DELETE CASCADE,
      owner INTEGER NOT NULL,lease TEXT,limit_calls INTEGER NOT NULL,result TEXT NOT NULL);
      PRAGMA user_version=1;`)
    db.exec(
      "CREATE INDEX IF NOT EXISTS ledger_by_channel ON core_ledger(json_extract(snapshot,'$.channelId'))"
    )
  })
}

export function linkTask(db, task, channelId) {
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
const receiptScope = `(json_extract(snapshot,'$.channelId')=? OR
 (json_extract(snapshot,'$.channelId') IS NULL AND invocation_id IN
 (SELECT 'chat-'||id FROM core_room WHERE channel_id=? AND peer='' AND target IS NOT NULL)))`
export function channel(db, id) {
  const row = db.prepare('SELECT * FROM core_channels WHERE id=?').get(id)
  check(row, '找不到会话', 404)
  row.members = db
    .prepare('SELECT member_id id,option_key key,role FROM channel_members WHERE channel_id=? ORDER BY rowid')
    .all(id)
  row.tasks = db
    .prepare(`SELECT task_id id,json_extract(body,'$.title') title,json_extract(body,'$.orchestration.status') status,
    json_extract(body,'$.orchestration.planVersion') version FROM channel_tasks JOIN core_tasks ON task_id=core_tasks.id
    WHERE channel_id=? ORDER BY channel_tasks.rowid DESC`)
    .all(id)
  row.legacy = row.tasks.some((t) => t.id === row.id)
  row.last = db
    .prepare("SELECT text,at FROM core_room WHERE channel_id=? AND peer='' ORDER BY seq DESC LIMIT 1")
    .get(id)
    ?.text.slice(0, 100)
  row.usage = db
    .prepare(`SELECT count(*) calls,coalesce(sum(input_tokens),0)+coalesce(sum(output_tokens),0) tokens,
    count(*) FILTER(WHERE input_tokens IS NULL OR output_tokens IS NULL) missing,
    count(*) FILTER(WHERE json_extract(snapshot,'$.billedMicros') IS NULL) unknown
    FROM core_ledger WHERE ${receiptScope} AND phase!='released'`)
    .get(id, id)
  return row
}
export function channelReceipts(db, id) {
  return db
    .prepare(`SELECT agent_id agentId,model,phase,input_tokens input,output_tokens output,
    json_extract(snapshot,'$.billedMicros') billed,updated_at at,
    json_extract(snapshot,'$.profile.memberId') memberId,json_extract(snapshot,'$.profile.driverId') driver,
    json_extract(snapshot,'$.profile.reasoningEffort') effort,json_extract(snapshot,'$.usage.cached') cached,
    json_extract(snapshot,'$.usage.thinking') thinking,json_extract(snapshot,'$.usage.reportedTotal') reportedTotal,
    substr(invocation_id,6) messageId,json_extract(snapshot,'$.context.relay') relay,
    json_extract(snapshot,'$.context.quick') quick,
    json_extract(snapshot,'$.context.step') step,json_extract(snapshot,'$.context.reviewing') reviewing,
    json_extract(snapshot,'$.context.rework') rework,
    (SELECT quote FROM core_room WHERE id=substr(core_ledger.invocation_id,6) AND kind='resume' AND channel_id=json_extract(core_ledger.snapshot,'$.channelId')) resume,
    json_extract(snapshot,'$.relayResult.kind') outcome,json_extract(snapshot,'$.context.bytes') bytes,
    json_extract(snapshot,'$.context.history') history,json_extract(snapshot,'$.context.preset') preset
    FROM core_ledger WHERE ${receiptScope} ORDER BY rowid DESC LIMIT 100`)
    .all(id, id)
}
export function listChannels(db) {
  const rows = db
    .prepare(`SELECT c.*,(SELECT text FROM core_room WHERE channel_id=c.id AND peer=''
      ORDER BY seq DESC LIMIT 1) AS last FROM core_channels c ORDER BY updated DESC,c.rowid DESC`)
    .all()
  const channels = new Map(
    rows.map((row) => [
      row.id,
      {
        ...row,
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
    .iterate()) {
    channels.get(channel_id).members.push(seat)
  }
  for (const { channel_id, ...task } of db
    .prepare(`SELECT channel_id,task_id id,json_extract(body,'$.title') title,
      json_extract(body,'$.orchestration.status') status,json_extract(body,'$.orchestration.planVersion') version
      FROM channel_tasks JOIN core_tasks ON task_id=core_tasks.id ORDER BY channel_tasks.rowid DESC`)
    .iterate()) {
    const row = channels.get(channel_id)
    row.tasks.push(task)
    if (task.id === channel_id) row.legacy = true
  }
  for (const { scope, ...usage } of db
    .prepare(`SELECT coalesce(json_extract(snapshot,'$.channelId'),msg.channel_id) AS scope,
      count(*) calls,coalesce(sum(input_tokens),0)+coalesce(sum(output_tokens),0) tokens,
      count(*) FILTER(WHERE input_tokens IS NULL OR output_tokens IS NULL) missing,
      count(*) FILTER(WHERE json_extract(snapshot,'$.billedMicros') IS NULL) unknown
      FROM core_ledger LEFT JOIN core_room msg ON invocation_id GLOB 'chat-*' AND msg.id=substr(invocation_id,6)
        AND msg.peer='' AND msg.target IS NOT NULL WHERE phase!='released' GROUP BY scope`)
    .iterate()) {
    if (channels.has(scope)) channels.get(scope).usage = usage
  }
  return [...channels.values()]
}
export function changeChannel(db, input, directory) {
  return atomic(db, () => {
    const { members, kind } = input
    const create = input.action === 'create',
      id = create ? 'ch-' + randomUUID() : input.id
    check(create || (input.action === 'edit' && typeof id === 'string'))
    const prev = create ? null : channel(db, id)
    if (prev) check(prev.revision === input.revision && prev.kind === kind, '会话已变更，请刷新后再试', 409)
    const title = typeof input.title === 'string' ? input.title.trim() : ''
    check(['direct', 'group'].includes(kind) && title && title.length <= 80, '请输入会话名称')
    check(
      Array.isArray(members) && members.length >= 1 && members.length <= (kind === 'direct' ? 1 : 32),
      '请选择 1 至 32 位工友'
    )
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
      const old = prev?.members.find((p) => p.id === m.id)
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
      if (match) return channel(db, match.id)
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
    return channel(db, id)
  })
}

export function prepareMessage(db, id, input, directory, read) {
  const group = channel(db, id)
  if (input === undefined || input?.action === 'cancel') return { group, input }
  check(input && typeof input === 'object' && !input.peer)
  check(group.revision === input.revision, '本群成员配置已更新，请重新确认。', 409)
  let task
  if (input.taskId != null) {
    check(
      group.tasks.some((t) => t.id === input.taskId),
      '任务不在当前会话内',
      403
    )
    task = read(input.taskId)
  }
  check(!input.context || task, '没有选中任务')
  if (group.kind === 'direct') check(group.members[0].id === input.target && !input.handoff, '私聊对象无效')
  let agent
  if (input.target != null) {
    const member = group.members.find((m) => m.id === input.target)
    check(member, '只能点名本群工友', 403)
    check(input.optionKey === member.key, '型号已变更，请重新确认', 409)
    agent = bindMember(directory, member)
    if (input.quickKey != null) {
      // One explicit low-effort consultation. No switch of vendor, account,
      // model family or cost type, and never change the saved seat.
      const quick = directory.routes.get(input.quickKey),
        current = directory.routes.get(member.key)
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
            (quick.option.driver === 'Antigravity' &&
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
      check(sender && identity(sender) !== member.id, '请选择其他工友接手')
    }
  }
  return { group, task, agent, input: { ...input, peer: '', modelId: agent?.modelId } }
}
