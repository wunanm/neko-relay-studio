import type { SqlStore } from '../contracts.mjs'
import { errorInfo } from '../errorInfo.mjs'
// The receiver owns one provider connection. Only an executor can consume its
// sealed reply, run local tools and save a checkpoint. Neither role can retry.
import { recoverReply, rememberLookup } from './codexReceipt.mjs'
import { createHash, randomUUID } from 'node:crypto'
import { childEnv } from '../runtimeSafety.mjs'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'

export const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
export function alive(pid: number) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return errorInfo(e).code !== 'ESRCH'
  }
}
export function spawnTurn(
  data: {
    id: string
    file: string
    taskId: string
    ticket: `${string}-${string}-${string}-${string}-${string}`
    role?: string
    prepared?: object
    input?: object
    context?: object
  },
  agentId?: string
) {
  const access =
    agentId === 'codex'
      ? ['CODEX_HOME', 'OPENAI_API_KEY']
      : agentId === 'dsh'
        ? ['DSH_HOME', 'BAILIAN_API_KEY']
        : agentId
          ? ['AGY_CONFIG_DIR', 'NEKO_AGY_ACCOUNT_KEY']
          : []
  const child = spawn(process.execPath, [fileURLToPath(new URL('./turnWorker.mjs', import.meta.url))], {
    stdio: ['pipe', 'ignore', 'ignore'],
    detached: true,
    windowsHide: true,
    env: {
      ...childEnv(...access, 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'NEKO_HOME', 'NEKO_CHECKPOINTS'),
      ELECTRON_RUN_AS_NODE: '1',
    },
  })
  child.on('error', () => {})
  child.stdin.on('error', () => {})
  child.stdin.end(JSON.stringify(data))
  child.unref()
}
export function installInbox(db: SqlStore) {
  db.exec(`CREATE TABLE IF NOT EXISTS core_inbox(
    id TEXT PRIMARY KEY REFERENCES core_flights(id) ON DELETE CASCADE,
    original INTEGER NOT NULL, receiver INTEGER, opened INTEGER NOT NULL,
    permit TEXT, reply TEXT, checksum TEXT, sealed INTEGER,
    applying INTEGER, recovered INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS core_lookup(
    id TEXT PRIMARY KEY REFERENCES core_inbox(id) ON DELETE CASCADE,
    contract TEXT, checksum TEXT, queried INTEGER, matched INTEGER
  )`)
}
export function readPacket(db: SqlStore, id: string, stamp: string) {
  const entry = db.prepare('SELECT packet,checksum FROM core_flights WHERE id=?').get(id)
  if (typeof entry?.packet !== 'string' || !entry.packet || digest(stamp + entry.packet) !== entry.checksum)
    throw Error('Invalid progress')
  return JSON.parse(entry.packet)
}
export function claimReceiver(db: SqlStore, id: string, ticket: string, stamp: string) {
  return db
    .prepare(`UPDATE core_inbox SET receiver=?,permit=NULL WHERE id=? AND permit=? AND receiver IS NULL
    AND EXISTS(SELECT 1 FROM core_flights WHERE id=? AND binding=? AND consumed IS NULL AND sent IS NULL AND stop=0)
    RETURNING (SELECT deadline FROM core_flights WHERE id=?) AS deadline`)
    .get(process.pid, id, digest(ticket), id, stamp, id)
}
export function seal(db: SqlStore, id: string, stamp: string, value: unknown) {
  const reply = JSON.stringify(value)
  const ok = db
    .prepare(`UPDATE core_inbox SET reply=?,checksum=?,sealed=? WHERE id=? AND receiver=? AND sealed IS NULL
    AND EXISTS(SELECT 1 FROM core_flights WHERE id=? AND binding=? AND consumed IS NULL)`)
    .run(reply, digest(stamp + reply), Date.now(), id, process.pid, id, stamp)
  if (!ok.changes) throw Error('Stale receiver')
}
export function consume(db: SqlStore, id: string, stamp: string) {
  // Commit the fence BEFORE any potentially non-idempotent local tool runs.
  const row = db
    .prepare(`UPDATE core_inbox SET applying=? WHERE id=? AND sealed IS NOT NULL AND applying IS NULL
    AND EXISTS(SELECT 1 FROM core_flights WHERE id=? AND binding=? AND executor=? AND stop=0 AND consumed IS NULL)
    RETURNING reply,checksum`)
    .get(Date.now(), id, id, stamp, process.pid)
  if (typeof row?.reply !== 'string' || !row.reply || digest(stamp + row.reply) !== row.checksum)
    throw Error('Missing or invalid provider receipt')
  return JSON.parse(row.reply)
}
export async function exchange(
  db: SqlStore,
  base: {
    id: string
    file: string
    taskId: string
    home?: string
    input: { images?: unknown[] }
    agentId: string
    effort?: string
  },
  prepared: object,
  stamp: string,
  signal: AbortSignal,
  canLookup: boolean
) {
  const { id } = base,
    ticket = randomUUID()
  db.prepare('INSERT INTO core_inbox(id,original,opened,permit) VALUES(?,?,?,?)').run(
    id,
    process.pid,
    Date.now(),
    digest(ticket)
  )
  if (canLookup) {
    if (
      !base.home ||
      !('native' in prepared) ||
      !prepared.native ||
      typeof prepared.native !== 'object' ||
      !('workspacePath' in prepared.native) ||
      typeof prepared.native.workspacePath !== 'string'
    )
      throw Error('Missing workspace for native lookup')
    rememberLookup(db, id, stamp, {
      home: base.home,
      workspacePath: prepared.native.workspacePath,
      input: { ...base.input, images: base.input.images?.map(() => null) },
    })
  }
  spawnTurn({ ...base, ticket, prepared, role: 'receiver' }, base.agentId)
  const poll = db.prepare('SELECT receiver,sealed,opened FROM core_inbox WHERE id=?')
  while (true) {
    signal.throwIfAborted()
    const r = poll.get(id)
    if (r?.sealed) return consume(db, id, stamp)
    if (!r || (r.receiver ? !alive(Number(r.receiver)) : Date.now() - Number(r.opened) > 20000)) {
      if (poll.get(id)?.sealed) continue
      if (canLookup && (await recoverReply(db, id, stamp, readPacket(db, id, stamp), signal))) continue
      throw Error('Lost receiver')
    }
    await wait(85, undefined, { signal })
  }
}
// A local worker may claim a receipt or perform one read-only lookup. Rotate the
// local ticket if the observing host itself dies before the child claims it.
export function recoverLocal(
  db: SqlStore,
  file: string,
  h: { stop: unknown; binding: string; executor: number | null },
  c: { id: string; agentId: string },
  taskId: string
) {
  const r = db.prepare('SELECT receiver,sealed,opened,applying FROM core_inbox WHERE id=?').get(c.id)
  if (!r || r.applying || h.stop) return false
  if (!r.sealed) {
    if (r.receiver ? alive(Number(r.receiver)) : Date.now() - Number(r.opened) < 20000) return true
    if (db.prepare('SELECT sealed FROM core_inbox WHERE id=?').get(c.id)?.sealed) return true
    if (
      c.agentId !== 'codex' ||
      !db
        .prepare('SELECT 1 FROM core_lookup WHERE id=? AND queried IS NULL AND contract IS NOT NULL')
        .get(c.id)
    )
      return false
    const packet = readPacket(db, c.id, h.binding)
    if (!packet.requestId || !packet.session?.threadId || !packet.account?.accountKey) return false
  }
  const ticket = randomUUID()
  const ok = db
    .prepare(`UPDATE core_flights SET ticket=?,executor=NULL,pulse=? WHERE id=? AND owner=? AND binding=?
    AND executor IS ? AND received IS NULL AND consumed IS NULL AND stop=0`)
    .run(digest(ticket), Date.now(), c.id, process.pid, h.binding, h.executor)
  if (ok.changes) spawnTurn({ id: c.id, file, taskId, ticket, role: 'local' })
  return true
}
