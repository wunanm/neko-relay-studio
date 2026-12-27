import type { ChatBody, SqlStore } from '../contracts.mjs'
import type { Channel } from './channels.mts'
import { columns, fail } from './roomPrompt.mts'
import type { Access, Bound, Message, RelayPlan, RoomOwner } from './roomTypes.mjs'
export function add(
  db: SqlStore,
  id: string | null,
  { key, peer, thread, sender, target, kind, quote, text, cards = false }: Message,
  channelId: string,
  profile: unknown
) {
  db.prepare('UPDATE core_channels SET updated=? WHERE id=?').run(new Date().toISOString(), channelId)
  db.prepare(`INSERT INTO core_room(task_id,channel_id,${columns}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id,
    channelId,
    key,
    peer,
    thread,
    sender,
    target,
    kind,
    quote,
    text,
    new Date().toISOString(),
    Number(cards),
    profile ? JSON.stringify(profile) : null
  )
}

function messageProfile({
  db,
  entry,
  channelId,
  input,
  access,
  original,
  bound,
}: {
  db: SqlStore
  entry: Message
  channelId: string
  input: ChatBody
  access?: Access
  original: unknown
  bound?: Bound
}) {
  let profile: object | undefined =
    entry.kind === 'ask' && input.batch
      ? { ...bound?.profile, batch: input.batch }
      : original
        ? { ...bound?.profile, original }
        : bound?.profile
  if (entry.kind === 'ask' && bound?.library) profile = { ...profile, libraryCount: bound.library.count }
  if (access) profile = { ...profile, exploration: access.audit }
  if (access && entry.quote === input.key) {
    // Move the in-flight read log onto the final reply in the same transaction.
    db.prepare(
      "UPDATE core_room SET profile=json_remove(profile,'$.exploration') WHERE channel_id=? AND id=?"
    ).run(channelId, input.key)
  }

  return profile
}
export function messageWriter({
  db,
  input,
  group,
  grant,
  channelId,
  bound,
  id,
  access,
  owner,
}: {
  db: SqlStore
  input?: ChatBody
  group?: Channel
  grant?: RelayPlan
  channelId: string
  bound?: Bound
  id: string | null
  access?: Access
  owner?: RoomOwner
}) {
  const save = (entry: Message, original: unknown | null = null) => {
    if (input?.resolveRound != null && entry.key === input.key) {
      // Validate at reservation time too. Two open windows must not both
      // spend against the same decision. Do not re-send quoted history.
      const root = input.resolveRound
      if (
        typeof root !== 'string' ||
        !/^[0-9a-f-]{36}$/i.test(root) ||
        !group ||
        group.kind !== 'group' ||
        grant ||
        entry.thread ||
        entry.quote ||
        input.handoff ||
        !db
          .prepare("SELECT 1 FROM core_room WHERE channel_id=? AND kind='notice' AND id=?")
          .get(channelId, `${root}-end`)
      )
        fail(400, '请在原群内答复这次接力。')
      if (
        db
          .prepare("SELECT 1 FROM core_room WHERE channel_id=? AND quote=? AND kind IN ('resume','closed')")
          .get(channelId, root)
      )
        fail(409, '本轮已经处理，请刷新会话。')
      entry.quote = root
      entry.kind = entry.target ? 'resume' : 'closed'
    }
    if (grant) {
      if (entry.key === grant.root) {
        db.prepare('INSERT INTO channel_rounds VALUES(?,?,?,?,?,?)').run(
          grant.root,
          channelId,
          process.pid,
          owner?.acquire() ?? null,
          grant.limit,
          JSON.stringify(grant.result)
        )
      } else {
        db.prepare('UPDATE channel_rounds SET result=? WHERE root=?').run(
          JSON.stringify(grant.result),
          grant.root
        )
      }
    }
    if (!input) fail(400, '消息无效。')
    const profile = messageProfile({ db, entry, channelId, input, access, original, bound })
    add(
      db,
      id,
      entry,
      channelId,
      grant?.mode === 'roundtable' ? { ...profile, roundtableStage: grant.stage } : profile
    )
  }

  return save
}
