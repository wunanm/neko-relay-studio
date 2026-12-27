import type { Member, Message } from './verification-evidence.mts'
import { evidence as readEvidence } from './verification-evidence.mts'
import { createOrchestrationApi } from '../src/orchestration/api.mts'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
// Never run as part of offline QA. This makes four real, potentially billable calls.
if (process.argv[2] !== '--live')
  throw Error('Pass --live to authorize four real Gemini private messages using only synthetic prompts.')
const dir = await mkdtemp(path.join(tmpdir(), 'neko-latency-'))
let db: DatabaseSync | undefined
let completed = false
const api = createOrchestrationApi({
  dataFile: path.join(dir, 'tasks.json'),
  broadcast() {},
  env: { ...process.env, NEKO_AGY_ENABLED: '1', NEKO_CODEX_ENABLED: '0', NEKO_BAILIAN_ENABLED: '0' },
})
async function request(url: string, body?: Record<string, unknown>) {
  const result = await api.handle(body ? 'POST' : 'GET', `/api/orchestration/channels${url}`, body)
  if (result.status !== 200) throw Error(`${result.status} ${result.body?.code}`)
  return readEvidence(result.body)
}
try {
  await api.start()
  const { people }: { people: Member[] } = await request('')
  const option = people
    .find((p) => p.id === 'neko')
    ?.options.find((o) => o.modelId === 'gemini-4-neon-medium' && o.ready)
  if (!option?.standby) throw Error('Neon not ready')
  const { channel } = await request('', {
    action: 'create',
    kind: 'direct',
    title: '延迟样本',
    members: [{ id: 'neko', key: option.key }],
  })
  db = new DatabaseSync(path.join(dir, 'orchestration.sqlite'), { readOnly: true })
  const route = `/${channel.id}`
  for (const [i, warm] of [false, true, false, true].entries()) {
    const opt = { revision: channel.revision, optionKey: option.key }
    if (warm) {
      const result = await request(`${route}/standby`, opt)
      if (!result.started) throw Error('warmup not ready')
      await wait(6900)
    }
    const count = db.prepare('select count(*) n from core_ledger').get()?.n
    if (count !== i) throw Error('unexpected reservation')
    const key = randomUUID(),
      start = Date.now()
    const response = await request(`${route}/room`, {
      ...opt,
      key,
      target: 'neko',
      fresh: true,
      message:
        '请用你的口吻，写两句关于' +
        ['冬天阳光', '冬天阳光', '窗边小猫', '窗边小猫'][i] +
        '的短句，不用工具。',
    })
    const row = db
      .prepare(
        "select phase,model,input_tokens i,output_tokens o,json_extract(snapshot,'$.timing') timing from core_ledger where invocation_id=?"
      )
      .get(`chat-${key}`)
    const latency = Date.now() - start
    const timing = typeof row?.timing === 'string' ? JSON.parse(row.timing) : undefined
    const reply = response.messages.find((m: Message) => m.id === `${key}-reply`)
    console.log(
      JSON.stringify({
        i,
        warm,
        latency,
        replyChars: reply?.text.length,
        phase: row?.phase,
        model: row?.model,
        usage: [row?.i, row?.o],
        timing,
      })
    )
    if (reply?.kind !== 'reply' || row?.phase !== 'usage_recorded' || !timing || !!timing.warm !== warm)
      throw Error('Unconfirmed call; no replay')
  }
  completed = true
} finally {
  db?.close()
  await api.close()
  // Keep evidence of failures for inspection; never auto-replay a pending request.
  if (completed) await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  else console.error('Inspect isolated ledger in', dir)
}
