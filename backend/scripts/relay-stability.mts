// Paid opt-in integration exercise. Only synthetic content enters disposable channels.

import { randomUUID } from 'node:crypto'
import { mkdtemp, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { ChannelRequest, RoomRequest } from '../../packages/protocol/index.mts'
import { createOrchestrationApi } from '../src/orchestration/api.mjs'
import { bailianResources } from '../src/orchestration/ledger.mjs'
import { chatQuestion, contextCase, gradeChatAnswer, repairPlan, sourceCase } from './relay-context.mjs'
import { gradeRepair, hasUsage, loadRange, type RelayMessage, repairCases, wave } from './relay-load.mjs'

type Seat = { id: string; key: string }
type Send = Pick<RoomRequest, 'revision' | 'target' | 'optionKey' | 'key' | 'message' | 'quote'> & {
  attachments?: ReturnType<typeof sourceCase>['attachments']
  relay?: { members: Seat[]; limit: number; reviewer: string; reworks: number }
}
type Directory = {
  people: { id: string; defaultKey: string; options: { key: string; ready: boolean; canRelay?: boolean }[] }[]
}
type Room = {
  messages: RelayMessage[]
  receipts: {
    memberId: string
    model: string
    phase: string
    input: number | null
    output: number | null
    billed: number | null
    at: string
    history?: number
  }[]
}
type Sample = {
  mode: string
  index: number
  chars: number
  elapsedMs: number
  passed: boolean
  steps: ReturnType<typeof receipts>
  grades?: ReturnType<typeof gradeChatAnswer>[]
}

const scenario = process.argv[3]
const check = scenario === 'check-repair'
const inline = scenario === 'quoted-text' || scenario === 'load-text'
const load = ['load-chat', 'load-text', 'load-circle', 'load-repair'].includes(scenario)
const long = check || load || ['long-circle', 'long-repair'].includes(scenario)
const conversational = inline || scenario === 'quoted-chat' || scenario === 'load-chat'
const mode = conversational ? 'full-context' : long ? scenario.split('-')[1] : scenario
if (
  process.argv[2] !== '--live' ||
  !['pairs', 'relay', 'reverse', 'repair', 'circle', 'full-context'].includes(mode)
)
  throw Error(
    'Use --live pairs|relay|reverse|repair|circle|long-circle|long-repair|full-context|quoted-chat|quoted-text|load-chat|load-text|load-circle|load-repair|check-repair'
  )
// An explicit range allows exercising fresh orders without replaying an uncertain call.
const cases = check ? repairCases(process.argv.slice(4)) : load ? loadRange(process.argv.slice(4)) : null
const startIndex = Number(process.argv[4] ?? 0)
const endIndex = Number(process.argv[5] ?? (mode === 'full-context' ? startIndex + 1 : 4))
if (
  !cases &&
  (!Number.isInteger(startIndex) ||
    !Number.isInteger(endIndex) ||
    startIndex < 0 ||
    startIndex >= endIndex ||
    endIndex > 4)
)
  throw Error('Expected a half-open range within [0,4)')
const ids = ['neko', 'codex', 'claude', 'dsh']
const env = { ...process.env, NEKO_CODEX_ENABLED: '1', NEKO_AGY_ENABLED: '1', NEKO_BAILIAN_ENABLED: '1' }
const dir = await mkdtemp(path.join(os.tmpdir(), 'neko-stability-'))
const resources = await bailianResources(env)
const api = createOrchestrationApi({ dataFile: path.join(dir, 'tasks.json'), broadcast() {}, env, resources })
const records: Sample[] = []
let flush = Promise.resolve()
const audit = async () => {
  await writeFile(path.join(dir, 'metrics.json'), JSON.stringify(records, null, 2))
}
function request(suffix: ''): Promise<Directory>
function request(suffix: '', body: ChannelRequest): Promise<{ channel: { id: string; revision: number } }>
function request(suffix: string, body?: Send): Promise<Room>
async function request(suffix: string, body?: Send | ChannelRequest) {
  const result: unknown = await api.handle(
    body ? 'POST' : 'GET',
    `/api/orchestration/channels${suffix}`,
    body
  )
  if (!result || typeof result !== 'object' || !('status' in result) || !('body' in result))
    throw Error('Invalid channel response')
  const { status, body: response } = result
  if (status !== 200) {
    const code = response && typeof response === 'object' && 'code' in response ? response.code : status
    throw Object.assign(Error('channel failed'), { code })
  }
  return response
}
function receipts(room: Room) {
  return room.receipts
    .slice()
    .reverse()
    .map((item) => ({
      id: item.memberId,
      model: item.model,
      phase: item.phase,
      input: item.input,
      output: item.output,
      billedMicros: item.billed,
      at: item.at,
      history: item.history,
    }))
}
async function extract(index: number, starter: Seat) {
  const { attachments, expected, message } = sourceCase(index)
  const { channel } = await request('', {
    action: 'create',
    kind: 'group',
    title: `合成清单 ${index + 1}`,
    members: [starter],
  })
  const route = `/${channel.id}/room`
  const key = randomUUID(),
    started = Date.now()
  await request(route, {
    revision: channel.revision,
    key,
    message,
    attachments,
    target: starter.id,
    optionKey: starter.key,
  })
  const room = await request(route)
  const actual = room.messages.find((m) => m.id === `${key}-reply`)?.text.trim()
  const steps = receipts(room)
  const passed = actual === expected && steps.length === 1 && hasUsage(steps[0]) && steps[0].id === starter.id
  const chars = attachments.reduce((sum, a) => sum + a.text.length, 0)
  await record({ mode: 'sources', index, chars, elapsedMs: Date.now() - started, passed, steps })
  if (!passed) throw Error('Unverified source extraction, stopping without replay')
  return actual
}
async function record(row: Sample) {
  records.push(row)
  console.log(JSON.stringify(row))
  flush = flush.then(audit)
  await flush
}
// This path uses a sequence of explicit, quoted group consultations. Automatic
// relay grants deliberately exclude attachments; never forward them implicitly.
async function fullContext(index: number, members: Seat[]) {
  const { attachments, expected, message } = sourceCase(index + (conversational ? 20 : 10), true)
  const material = attachments.map((file) => file.text).join('\n')
  const [a, b, c] = expected.split('/').map(Number)
  const tasks = [
    [message, expected],
    [
      '复核引文中三个数值是否与三份原件的有效清单一致。一致则计算甲加乙，只给整数；不一致只给 ERROR。',
      String(a + b),
    ],
    [
      '确认引文中甲乙小计与三份原件的有效清单一致。若一致从小计减去丙，只给整数；不一致只给 ERROR。',
      String(a + b - c),
    ],
    [
      '审查引文。独立从三份原件的有效清单计算甲加乙减丙。若与引文值一致，输出 OK/结果（例如 OK/41），不一致只给 ERROR。',
      `OK/${a + b - c}`,
    ],
  ]
  const { channel } = await request('', { action: 'create', kind: 'group', title: '全文引用验收', members })
  const route = `/${channel.id}/room`
  const grades = []
  let quote: string | undefined,
    steps: ReturnType<typeof receipts> = [],
    passed = true
  const started = Date.now()
  for (const [i, seat] of members.entries()) {
    const key = randomUUID()
    const instruction = conversational ? chatQuestion(tasks[i][0], i) : tasks[i][0]
    await request(route, {
      revision: channel.revision,
      key,
      target: seat.id,
      optionKey: seat.key,
      ...(inline ? { message: `${material}\n${instruction}` } : { message: instruction, attachments }),
      quote,
    })
    const room = await request(route)
    steps = receipts(room)
    const reply = room.messages.find((m) => m.id === `${key}-reply`)
    const last = steps.at(-1)
    const grade = gradeChatAnswer(reply?.text, tasks[i][1], conversational ? i : undefined)
    grades.push(grade)
    passed =
      steps.length === i + 1 &&
      last?.id === seat.id &&
      hasUsage(last) &&
      (last.input ?? 0) >= 16000 &&
      (i === 0 || last.history === 1) &&
      grade.matched
    if (!passed || !reply) break
    quote = reply.id
  }
  await record({
    mode: scenario,
    index,
    chars: attachments.reduce((sum, file) => sum + file.text.length, 0),
    elapsedMs: Date.now() - started,
    steps,
    grades,
    passed,
  })
  if (!passed) throw Error('Full-context verification failed; no replay')
}
function errorCode(error: unknown) {
  return error instanceof Error && 'code' in error ? String(error.code) : 'request'
}
async function exercise(index: number, members: Seat[]) {
  const order = Array.from(
    { length: 4 },
    (_, offset) => members[(index + (mode === 'reverse' ? 4 - offset : offset)) % 4]
  )
  if (mode === 'full-context') return fullContext(index, order)
  const [starter, author, inspector] = order
  const repair = mode === 'repair'
  const team = mode === 'circle' ? order : order.slice(0, repair || mode === 'pairs' ? 2 : 3)
  const routePlan = repair ? [...team, ...team] : team
  const reviewer = team[team.length - 1].id
  const left = 21 + index * 3 + (mode === 'pairs' ? 0 : mode === 'relay' ? 19 : 42)
  const right = 13 + index
  const sample = long
    ? contextCase(
        index,
        order,
        repair,
        repair ? undefined : load ? sourceCase(index).expected : await extract(index, starter)
      )
    : null
  const expected = sample?.expected ?? (mode === 'circle' ? String((left - right) * 3) : String(left + right))
  const message =
    sample?.message ??
    (mode === 'circle'
      ? `四人分工接力。仓库有 ${left} 箱，退回 ${right} 箱，每箱 3 件，最终交付剩余件数，只给阿拉伯数字。第 1 步 ${starter.id} 用 next 交给 ${author.id}，text 提取箱数，question 要求计算剩余箱数。第 2 步 ${author.id} 在 text 写剩余箱数，必须用 next 交给 ${inspector.id}，question 要求乘 3 得件数。第 3 步 ${inspector.id} 用 done 提交最终件数。第 4 步 ${reviewer} 独立核对，正确用 verified。`
      : repair
        ? `最终交付要求是十进制加法 ${left} + ${right} 的正确结果，无单位。${repairPlan}`
        : mode === 'pairs'
          ? `请计算 ${left} + ${right}，完成用 done，正文仅填十进制结果，交由独立核对人检查。`
          : `接力测试。第一步仅由 ${starter.id} 负责拆题，用 next 交给 ${author.id}，to 填 ${author.id}，question 写出加法题，text 写任务说明。第二步仅由 ${author.id} 负责计算 ${left} + ${right}，用 done 提交，最终正文只含十进制结果。${inspector.id} 只核对最终答案，正确用 verified。`)
  const { channel } = await request('', {
    action: 'create',
    kind: 'group',
    title: `合成测试 ${index}`,
    members: team,
  })
  const route = `/${channel.id}/room`
  const started = Date.now()
  let reason: string | undefined
  try {
    await request(route, {
      revision: channel.revision,
      key: randomUUID(),
      message,
      target: starter.id,
      optionKey: starter.key,
      relay: { members: team, limit: routePlan.length, reviewer, reworks: repair ? 1 : 0 },
    })
  } catch (error) {
    reason = errorCode(error)
  }
  const room = await request(route)
  const notices = room.messages.filter((item) => item.relay)
  const round = notices.at(-1)?.relay
  const answer = room.messages.find((item) => item.id === round?.candidate)
  const steps = receipts(room)
  const matched = answer?.text?.trim() === expected
  const routed =
    steps.length === routePlan.length &&
    steps.every((step, i) => step.id === routePlan[i].id && hasUsage(step))
  const repairGrade = repair ? gradeRepair(room.messages, starter.id, reviewer) : undefined
  const passed =
    (!repairGrade || (repairGrade.firstZero && repairGrade.revision)) &&
    !reason &&
    routed &&
    matched &&
    round?.kind === 'reviewed' &&
    notices.length === 1
  const row = {
    mode: scenario,
    chars: message.length,
    index,
    order: routePlan.map((seat) => seat.id),
    elapsedMs: Date.now() - started,
    passed,
    reason: reason ?? round?.kind ?? 'missing',
    matched,
    routed,
    ...repairGrade,
    steps,
  }
  await record(row)
  if (!passed) process.exitCode = 1
  if (steps.some((step) => !hasUsage(step)) || steps.length > routePlan.length)
    throw Error('Unsettled usage, stopping without replay')
}
try {
  await api.start()
  const { people } = await request('')
  const members = ids.map((id) => {
    const person = people.find((p) => p.id === id)
    const option = person?.options.find((o) => o.key === person.defaultKey)
    if (!option?.ready || !option.canRelay) throw Error(`${id} not ready`)
    return { id, key: option.key }
  })
  if (cases) {
    const report = await wave(
      cases,
      (index: number) => exercise(index, members),
      path.join(dir, 'orchestration.sqlite'),
      records
    )
    console.log(JSON.stringify(report))
    if (!report.passed) process.exitCode = 1
  } else for (let i = startIndex; i < endIndex; i++) await exercise(i, members)
} finally {
  await api.close()
}
