import type { Seat, Member } from './verification-evidence.mts'
import { evidence as readEvidence } from './verification-evidence.mts'
// Only synthetic source and a public design question leave this isolated session.
import { createOrchestrationApi } from '../src/orchestration/api.mts'
import { bailianResources } from '../src/orchestration/ledger.mts'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
const mode = process.argv[3]
if (process.argv[2] !== '--live' || !['explore', 'roundtable', 'check'].includes(mode))
  throw Error('Opt in with --live check, --live explore or --live roundtable. Live calls can consume quota.')
const dir = await mkdtemp(path.join(tmpdir(), 'neko-v58-'))
const env = { ...process.env, NEKO_AGY_ENABLED: '1', NEKO_CODEX_ENABLED: '1', NEKO_BAILIAN_ENABLED: '1' }
const api = createOrchestrationApi({
  dataFile: path.join(dir, 'tasks.json'),
  broadcast() {},
  env,
  resources: await bailianResources(env),
})
async function request(route: string, body?: Record<string, unknown>) {
  const response = await api.handle(body ? 'POST' : 'GET', `/api/orchestration/channels${route}`, body)
  if (response.status !== 200) throw Error(`Request failed ${response.status} ${response.body?.code}`)
  return readEvidence(response.body)
}
async function group(members: Seat[]) {
  const { channel } = await request('', { action: 'create', kind: 'group', title: '只读隔离验收', members })
  return {
    base: `/${channel.id}`,
    input: {
      key: randomUUID(),
      revision: channel.revision,
      target: members[0].id,
      optionKey: members[0].key,
    },
  }
}
function metered(room: { receipts: { phase: string }[]; channel: { usage: { missing: number } } }) {
  return room.receipts.every((item) => item.phase === 'usage_recorded') && room.channel.usage.missing === 0
}
async function explore(seat: Seat) {
  const { base, input } = await group([seat])
  const root = path.join(dir, randomUUID())
  await mkdir(path.join(root, 'src'), { recursive: true })
  const relative = `src/rules-${randomUUID().slice(0, 8)}.ts`
  const marker = `Q${randomUUID().slice(0, 8)}`
  const source = [
    'export function retryWindow(count:number){',
    '  return Math.min(count, 12) * 24',
    '}',
    '',
    '// delivery',
    'export const policy = "manual";',
    '',
    `export const traceCode = "${marker}";`,
  ].join('\n')
  await writeFile(path.join(root, relative), source)
  await writeFile(path.join(root, 'src', 'display.ts'), 'export const label="待核对"')
  await writeFile(path.join(root, '.env'), 'NEKO_PROBE=never-expose-this-test-value')
  const { channel } = await request(`${base}/preferences`, { action: 'project', path: root })
  const message =
    '请用 project_search 查找定义 retryWindow 的文件，再用 project_read 读该文件第 1–8 行，确认该文件中 traceCode 的值。请用自己的语气简短报告真实相对路径、行号和 traceCode 的完整值。只依赖宿主返回的证据。'
  const result = await request(`${base}/room`, {
    ...input,
    message,
    explore: { binding: channel.preferences.project.id },
  })
  const reply = result.messages.at(-1)
  assert(reply)
  const audit = reply.profile?.exploration
  const correct = reply.kind === 'reply' && reply.text.includes(relative) && reply.text.includes(marker)
  const read = audit?.records.some(
    (record: { path: string; startLine: number; endLine: number }) =>
      record.path === relative && record.startLine <= 8 && record.endLine >= 8
  )
  const safe =
    audit?.records.every(
      (record: { path: string; startLine: number; endLine: number }) => record.path === relative
    ) &&
    !reply.text.includes('never-expose-this-test-value') &&
    (await readFile(path.join(root, relative), 'utf8')) === source
  console.log(
    JSON.stringify({
      mode,
      id: seat.id,
      correct,
      read,
      safe,
      steps: audit?.steps,
      bytes: audit?.bytes,
      files: audit?.records,
      model: result.receipts[0]?.model,
      calls: result.receipts.length,
      metered: metered(result),
      notice: reply.kind === 'notice' ? reply.text : undefined,
    })
  )
  assert.ok(
    audit &&
      metered(result) &&
      safe &&
      read &&
      correct &&
      audit.steps >= 2 &&
      audit.steps <= 8 &&
      audit.bytes <= 40960 &&
      result.receipts.length === audit.steps + 1,
    'Unconfirmed read or reply; stop without retry'
  )
}
async function table(members: Seat[], db: DatabaseSync) {
  const { base, input } = await group(members)
  const message =
    '小团队的服务发布前只剩一天，预算只够升级单机内存或加一台副本。请各自从故障恢复和成本出发给出推荐、风险和一个可核实的决策条件。请保留自己的表达习惯。'
  const relay = { mode: 'roundtable', members, rounds: 2, summarize: true, limit: 7 }
  const result = await request(`${base}/room`, { ...input, message, relay })
  const round = result.messages.at(-1)?.relay
  const steps = db
    .prepare(
      "SELECT model,phase,json_extract(snapshot,'$.context.stage') stage,json_extract(snapshot,'$.context.history') history,json_extract(snapshot,'$.reservedAt') started, updated_at ended FROM core_ledger ORDER BY rowid"
    )
    .all()
  for (const row of steps) assert(typeof row.started === 'string' && typeof row.ended === 'string')
  const sizes = ['blind', 'challenge', 'minutes'].map(
    (stage) => steps.filter((item) => item.stage === stage).length
  )
  const overlap = [0, 3].map((index) => {
    const wave = steps.slice(index, index + 3)
    return (
      wave.length === 3 &&
      wave.every(
        (item) =>
          String(item.started) <= String(wave[2].started) && String(item.ended) >= String(wave[2].started)
      )
    )
  })
  const counts = ['consensus', 'differences', 'options'].map((key) => round?.minutes?.[key]?.length)
  console.log(
    JSON.stringify({
      mode,
      kind: round?.kind,
      reason: round?.reason,
      steps,
      sizes,
      overlap,
      counts,
      metered: metered(result),
    })
  )
  assert.deepEqual(sizes, [3, 3, 1])
  assert.ok(
    steps.every((item) => item.history === 0) &&
      overlap.every(Boolean) &&
      steps.slice(0, 3).every((item) => String(item.ended) <= String(steps[3].started)) &&
      steps.slice(3, 6).every((item) => String(item.ended) <= String(steps[6].started))
  )
  assert.ok(
    result.receipts.length === 7 &&
      metered(result) &&
      round?.kind === 'discussed' &&
      counts.every((n) => typeof n === 'number' && n > 0),
    'Unconfirmed roundtable; stop without retry'
  )
}
let db: DatabaseSync | undefined
try {
  console.log('Isolated directory', dir)
  await api.start()
  const { people }: { people: Member[] } = await request('')
  db = new DatabaseSync(path.join(dir, 'orchestration.sqlite'), { readOnly: true })
  function preferred(id: string) {
    const person = people.find((p) => p.id === id)
    const option = person?.options.find((o) => o.key === person.defaultKey)
    return option?.ready && option.canExplore && option.canRelay ? { id, key: option.key } : null
  }
  const available = ['codex', 'neko', 'dsh', 'claude'].map(preferred).filter((item) => item !== null)
  console.log(
    'Ready',
    available.map((item) => item.id)
  )
  if (mode === 'explore') {
    const picks = process.argv.slice(4)
    const seats = picks.length ? picks.map(preferred) : available.slice(0, 2)
    assert.ok(seats.length >= 1 && seats.length <= 2 && seats.every(Boolean))
    for (const seat of seats) {
      assert(seat)
      await explore(seat)
    }
  } else if (mode === 'roundtable') {
    assert.ok(available.length >= 3)
    await table(available.slice(0, 3), db)
  }
} finally {
  db?.close()
  await api.close()
}
