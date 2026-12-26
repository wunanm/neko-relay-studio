import { required } from '../required.mjs'
type Notice = { task: string; status: string }
type Recipient = { kind: string; chatId?: string; deviceKey?: string }
import type { SqlStore } from '../contracts.mjs'
import { createHash } from 'node:crypto'
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const kinds: Record<string, string> = {
  awaiting_approval: '计划待审批',
  awaiting_merge_approval: '交付待审批',
  blocked: '执行已阻塞',
  rejected: '已结束，未采纳',
  needs_revision: '需要修订',
  failed: '执行失败',
  completed: '已交付',
}
const hosts: Record<string, string> = {
  feishu: 'open.feishu.cn',
  wecom: 'qyapi.weixin.qq.com',
  dingtalk: 'oapi.dingtalk.com',
  telegram: 'api.telegram.org',
}
const channels = new Set([...Object.keys(hosts), 'bark', 'json'])

// This is host configuration. URLs and device credentials are never returned
// to the renderer, stored in task JSON, or accepted through model actions.
export function destinations(env: NodeJS.ProcessEnv) {
  if (env.NEKO_NOTIFICATIONS_ENABLED !== '1') return []
  try {
    const configs = JSON.parse(env.NEKO_WEBHOOKS ?? '[]')
    if (!Array.isArray(configs) || configs.length > 12) return []
    const seen = new Set()
    return configs.flatMap((item) => {
      if (!item || typeof item !== 'object') return []
      const { kind, url, chatId, deviceKey, enabled } = item
      if (enabled === false || !channels.has(kind) || typeof url !== 'string' || url.length > 2048) return []
      if (!URL.canParse(url)) return []
      const target = new URL(url)
      if (
        target.protocol !== 'https:' ||
        target.username ||
        target.password ||
        target.hash ||
        (hosts[kind] && target.host !== hosts[kind])
      )
        return []
      if (kind === 'telegram' && !/^-?\d{1,24}$/.test(chatId)) return []
      if (kind === 'bark' && !/^[a-zA-Z0-9_-]{1,160}$/.test(deviceKey)) return []
      const key = hash(JSON.stringify([kind, target.href, chatId, deviceKey]))
      if (seen.has(key)) return []
      seen.add(key)
      return [{ kind, key, url: target.href, chatId, deviceKey }]
    })
  } catch {
    return []
  }
}
export function payload(dest: Recipient, event: Notice) {
  const text = `Neko · ${kinds[event.status]} · ${event.task}`
  switch (dest.kind) {
    case 'feishu':
      return { msg_type: 'text', content: { text } }
    case 'wecom':
    case 'dingtalk':
      return { msgtype: 'text', text: { content: text } }
    case 'telegram':
      return { chat_id: dest.chatId, text, disable_web_page_preview: true }
    case 'bark':
      return { title: 'Neko', body: text, device_key: dest.deviceKey }
    case 'json':
      return event
  }
}
async function accepted(response: Response, kind: string) {
  if (!response.ok) {
    await response.body?.cancel()
    return false
  }
  if (kind === 'json') {
    await response.body?.cancel()
    return true
  }
  let s = ''
  for await (const data of required(response.body, 'response.body')) {
    if (s.length + data.length > 32768) return false
    s += Buffer.from(data).toString('utf8')
  }
  const r = JSON.parse(s)
  return kind === 'telegram'
    ? r.ok === true
    : kind === 'bark'
      ? r.code === 200
      : kind === 'feishu'
        ? (r.code ?? r.StatusCode) === 0
        : r.errcode === 0
}
export function installNotifications(db: SqlStore) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS core_notices(id TEXT PRIMARY KEY, channel TEXT NOT NULL, task TEXT NOT NULL, status TEXT NOT NULL, created INTEGER NOT NULL, delivery TEXT NOT NULL, elapsed INTEGER)'
  )
  return {
    reserve(id: string, kind: string, event: Notice) {
      return (
        db
          .prepare('INSERT OR IGNORE INTO core_notices VALUES (?,?,?,?,?,?,NULL)')
          .run(id, kind, event.task, event.status, Date.now(), 'pending').changes === 1
      )
    },
    finish(id: string, delivery: string, elapsed: number) {
      db.prepare('UPDATE core_notices SET delivery=?,elapsed=? WHERE id=?').run(delivery, elapsed, id)
    },
    recent() {
      return db
        .prepare(
          'SELECT channel,task,status,created,delivery,elapsed FROM core_notices ORDER BY created DESC,rowid DESC LIMIT 40'
        )
        .all()
    },
  }
}
export function notifier(
  env: NodeJS.ProcessEnv,
  history: () => ReturnType<typeof installNotifications>,
  send: (url: string, options: RequestInit) => Promise<Response> = fetch
) {
  const targets = destinations(env),
    pending = new Set<Promise<void>>()
  const stop = new AbortController()
  async function dispatch(
    dest: { url: string; kind: string },
    event: { task: string; status: string },
    id: string
  ) {
    const started = Date.now()
    let state = 'failed'
    try {
      const r = await send(dest.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': id },
        body: JSON.stringify(payload(dest, event)),
        redirect: 'error',
        credentials: 'omit',
        signal: AbortSignal.any([stop.signal, AbortSignal.timeout(8000)]),
      })
      if (await accepted(r, dest.kind)) state = 'accepted'
    } catch {
      /* Never log webhook URLs, tokens, or remote error text. */
    }
    try {
      history().finish(id, state, Date.now() - started)
    } catch {
      /* storage may have closed */
    }
  }
  return {
    notify({
      id,
      orchestration: s,
    }: {
      id: string
      orchestration: {
        status: string
        planVersion?: number
        subjectHash?: string
        planHash?: string
        blockedReason?: string
        attempts?: { id: string }[]
        repairs?: unknown[]
      }
    }) {
      if (!targets.length || !Object.hasOwn(kinds, s.status) || stop.signal.aborted) return
      const event = { task: hash(id).slice(0, 10), status: s.status }
      for (const dest of targets)
        try {
          const key = hash(
            JSON.stringify([
              dest.key,
              id,
              s.status,
              s.planVersion,
              s.subjectHash,
              s.planHash,
              s.blockedReason,
              s.attempts?.at(-1)?.id,
              s.repairs?.length,
            ])
          )
          if (!history().reserve(key, dest.kind, event)) continue
          if (pending.size >= 32) {
            history().finish(key, 'skipped', 0)
            continue
          }
          const delivery = dispatch(dest, event, key)
          pending.add(delivery)
          delivery.finally(() => pending.delete(delivery))
        } catch {
          /* independent of the execution and approval paths */
        }
    },
    status() {
      return { active: targets.map((t) => t.kind), recent: history()?.recent() ?? [] }
    },
    drain: () => Promise.allSettled([...pending]),
    close: () => stop.abort(),
  }
}
