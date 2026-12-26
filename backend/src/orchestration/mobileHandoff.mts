// A handoff is a capability for one reply already projected to this device.
// The shared feed can display history. It never grants authority to forward
// conversations from before the desktop operator allowed this session.
import type { DatabaseSync } from 'node:sqlite'
import { required } from '../required.mjs'

type Projection = {
  id: string
  kind: string
  collapsed?: boolean | number
  unconfirmed?: boolean
}

export function createMobileHandoffs(db: DatabaseSync) {
  const floor = required(
    db.prepare('SELECT coalesce(max(seq),0) watermark FROM core_room').get(),
    'get'
  ).watermark
  const offered = new Map<string, string>()
  // Restrict both sides of the exchange, including requests that were
  // still running at pairing time. A hidden reply keeps its id in SQLite.
  const eligible = db.prepare(`
    SELECT r.id,r.sender FROM json_each(?) ids
    JOIN core_room r ON r.id=ids.value
    JOIN core_room q ON q.id=r.quote AND q.channel_id=r.channel_id
    JOIN channel_members m ON m.member_id=r.sender AND m.channel_id=r.channel_id
    JOIN core_channels c ON c.id=r.channel_id AND c.kind='group'
    WHERE r.channel_id=? AND q.seq>? AND r.seq>q.seq
      AND r.kind='reply' AND r.peer='' AND r.thread IS NULL AND r.hidden=0
      AND r.sender NOT IN ('user','system') AND r.target IS NULL AND length(trim(r.text))>0
      AND q.peer='' AND q.thread IS NULL AND q.hidden=0 AND q.target=r.sender
      AND ((q.sender='user' AND q.kind IN ('ask','handoff','resume'))
         OR (q.kind='relay' AND q.sender NOT IN ('user','system')))`)
  return {
    project(channel: string, messages: Projection[]) {
      const keys = messages
        .filter((row) => row.kind === 'reply' && !row.collapsed && !row.unconfirmed)
        .map((row) => row.id)
      const allowed = new Set<string>()
      if (keys.length) {
        for (const row of eligible.all(JSON.stringify(keys), channel, floor)) {
          if (typeof row.id !== 'string') continue
          offered.set(row.id, channel)
          allowed.add(row.id)
        }
      }
      return allowed
    },
    canForward(channel: string, quote: string, target: string) {
      if (offered.get(quote) !== channel) return false
      const source = eligible.get(JSON.stringify([quote]), channel, floor)
      return !!source && source.sender !== target
    },
  }
}
