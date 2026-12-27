import type { Option, Member, Message } from './verification-evidence.mts'
import { evidence as readEvidence } from './verification-evidence.mts'
import type { Driver } from '../src/orchestration/drivers/runtime.mts'
// No project data, no history, no automatic retry or fallback to another provider.
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createOrchestrationApi } from '../src/orchestration/api.mts'
import { registration } from '../src/orchestration/drivers/catalog.mts'

const targets: Record<string, { provider: string; model: string }> = {
  claude: { provider: 'anthropic', model: 'NEKO_CLAUDE_MODEL' },
  kimi: { provider: 'moonshot', model: 'KIMI_MODEL' },
  opencode: { provider: 'opencode', model: 'NEKO_OPENCODE_MODEL' },
}
const drivers = Object.keys(targets)
const base = '/api/orchestration/channels'
const off = {
  NEKO_CODEX_ENABLED: '0',
  NEKO_AGY_ENABLED: '0',
  NEKO_CLAUDE_ENABLED: '0',
  NEKO_OPENCODE_ENABLED: '0',
  NEKO_KIMI_ENABLED: '0',
  NEKO_BAILIAN_ENABLED: '0',
  NEKO_LOCAL_MODEL: '',
  NEKO_WEBHOOKS: '',
}
const approvedReasons = new Set([
  'CLI_LOGIN_REQUIRED',
  'CLI_NOT_READY',
  'CLI_FEATURE_MISSING',
  'CLI_MODEL_UNAVAILABLE',
])

export function parseFlags(args: string[]) {
  const [mode = '--probe', ...chosen] = args
  if (
    !['--probe', '--live'].includes(mode) ||
    chosen.some((id) => !drivers.includes(id)) ||
    new Set(chosen).size !== chosen.length
  )
    throw Error('Usage: node backend/scripts/driver-smoke.mts [--probe|--live] [claude kimi opencode]')
  return { live: mode === '--live', ids: chosen.length ? chosen : drivers }
}

function selectHost(id: string, env: NodeJS.ProcessEnv) {
  const prefix = `NEKO_${id.toUpperCase()}_`
  const enabled = `${prefix}ENABLED`
  const entry = registration(id)
  if (!entry) throw Error('Unsupported driver')
  const required = entry.requires ?? [enabled, `${prefix}EXECUTABLE`, `${prefix}MODEL`]
  const missing = required.filter((name) => (name === enabled ? env[name] !== '1' : !env[name]?.trim()))
  const scoped: NodeJS.ProcessEnv = { ...env, ...off, [enabled]: env[enabled] }
  if (id !== 'kimi') {
    delete scoped.MOONSHOT_API_KEY
    delete scoped.KIMI_MODEL
  }
  return { missing, scoped }
}

async function request(
  api: ReturnType<typeof createOrchestrationApi>,
  suffix = '',
  body?: Record<string, unknown>
) {
  const result = await api.handle(body ? 'POST' : 'GET', base + suffix, body)
  if (result.status !== 200) throw Error('Unexpected channel status')
  return readEvidence(result.body)
}

function matchesProfile(message: Message, id: string, option: Option) {
  const profile = message?.profile
  return profile?.memberId === id && profile.driverId === option.driver && profile.modelId === option.modelId
}

// Public receipts intentionally omit the provider. Only inspect this run's isolated ledger.
async function matchesLedger(root: string, key: string, channelId: string, provider: string) {
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(path.join(root, 'orchestration.sqlite'), { readOnly: true })
  try {
    return !!db
      .prepare(`SELECT 1 FROM core_ledger WHERE invocation_id=? AND provider=?
      AND json_extract(snapshot,'$.channelId')=? AND json_extract(snapshot,'$.context.history')=0`)
      .get(`chat-${key}`, provider, channelId)
  } finally {
    db.close()
  }
}

async function sendOnce(
  api: ReturnType<typeof createOrchestrationApi>,
  id: string,
  option: Option,
  root: string
) {
  const { channel } = await request(api, '', {
    action: 'create',
    kind: 'direct',
    title: '工友连接验收',
    members: [{ id, key: option.key }],
  })
  const key = randomUUID()
  const marker = randomUUID().slice(0, 8)
  const suffix = `/${channel.id}/room`
  const message = `计算 41 加 17。只输出 ${marker} 和十进制答案，中间用一个空格隔开。无需解释、查文件或调用工具。`
  await request(api, suffix, {
    key,
    target: id,
    optionKey: option.key,
    revision: channel.revision,
    message,
  })
  // Re-read the persisted channel. Never retry on a missing reply, ambiguous exit, or incomplete usage.
  const { messages, receipts } = await request(api, suffix)
  const [row] = receipts
  const [ask, reply] = messages
  if (
    receipts.length !== 1 ||
    row.messageId !== key ||
    row.agentId !== id ||
    !(await matchesLedger(root, key, channel.id, targets[id].provider)) ||
    row.driver !== option.driver ||
    row.memberId !== id ||
    row.model !== option.modelId
  )
    return { status: 'failed', reason: 'ROUTE_OR_RECEIPT_MISMATCH' }
  if (
    messages.length !== 2 ||
    ask.id !== key ||
    ask.kind !== 'ask' ||
    ask.sender !== 'user' ||
    ask.target !== id ||
    ask.text !== message ||
    !matchesProfile(ask, id, option) ||
    reply.kind !== 'reply' ||
    reply.quote !== key ||
    reply?.sender !== id ||
    !matchesProfile(reply, id, option) ||
    !new RegExp(`^${marker}\\s+58(?:[。.!！]|喵[~～]?)?$`, 'iu').test(reply.text.trim())
  )
    return { status: 'failed', reason: 'ANSWER_UNCONFIRMED' }
  if (
    row.phase !== 'usage_recorded' ||
    ![row.input, row.output].every((n) => Number.isSafeInteger(n) && n > 0)
  )
    return { status: 'failed', reason: 'USAGE_UNCONFIRMED' }
  return { status: 'passed', input: row.input, output: row.output }
}

async function runOne(root: string, id: string, live: boolean, env: NodeJS.ProcessEnv, fixture?: Driver[]) {
  if (live && env.NEKO_SIMULATION === '1') return { status: 'blocked', reason: 'SIMULATION_NOT_ALLOWED' }
  const { scoped, missing } = selectHost(id, env)
  if (missing.length) return { status: 'blocked', reason: 'CONFIG_REQUIRED', missing }
  const api = createOrchestrationApi({
    dataFile: path.join(root, 'tasks.json'),
    broadcast() {},
    env: fixture ? {} : scoped,
    localAgents: fixture ?? [],
  })
  try {
    await api.start()
    const { people }: { people: Member[] } = await request(api)
    const expected = registration(id)
    const route = people
      .find((person) => person.id === id)
      ?.options.find(
        (option) =>
          option.agentId === id &&
          option.driver === expected?.label &&
          option.modelId === env[targets[id].model]?.trim()
      )
    if (!route?.ready)
      return {
        status: 'blocked',
        reason: route?.reason && approvedReasons.has(route.reason) ? route.reason : 'DRIVER_NOT_READY',
      }
    if (!live) return { status: id === 'kimi' ? 'configured' : 'authenticated' }
    return await sendOnce(api, id, route, root)
  } finally {
    await api.close()
  }
}

// Fixtures are only injected in tests and can never produce a live report.
export async function smoke(args: string[], env = process.env, fixture?: Driver[]) {
  const { live, ids } = parseFlags(args)
  const mode = fixture ? 'fixture' : live ? 'live' : 'probe'
  const startedAt = new Date().toISOString()

  const results: Array<{
    id: string
    transport: string
    status: string
    reason?: string
    missing?: string[]
    input?: number
    output?: number
    elapsedMs: number
  }> = []
  for (const id of ids) {
    const start = performance.now()
    const root = await mkdtemp(path.join(tmpdir(), 'neko-driver-check-'))
    let result: Awaited<ReturnType<typeof runOne>> | { status: 'failed'; reason: string }
    try {
      result = await runOne(root, id, live, env, fixture)
    } catch {
      result = { status: 'failed', reason: 'CHANNEL_CHECK_FAILED' }
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 3 })
    }
    results.push({
      id,
      transport: id === 'kimi' ? 'moonshot-api' : `${id}-cli`,
      ...result,
      elapsedMs: Math.round(performance.now() - start),
    })
  }
  const allLivePassed =
    mode === 'live' && results.length === drivers.length && results.every((row) => row.status === 'passed')
  return { mode, startedAt, platform: process.platform, allLivePassed, results }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const report = await smoke(process.argv.slice(2))
    console.log(JSON.stringify(report, null, 2))
    if (report.results.some((row) => ['blocked', 'failed'].includes(row.status))) process.exitCode = 1
  } catch {
    console.error(
      'Driver check failed. Usage: node backend/scripts/driver-smoke.mts [--probe|--live] [claude kimi opencode]'
    )
    process.exitCode = 2
  }
}
