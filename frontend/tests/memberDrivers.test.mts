import assert from 'node:assert/strict'
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { createOrchestrationApi } from '../../backend/src/orchestration/api.mts'
import { memberCenter } from '../../desktop/memberCenter.mts'
import { parseResponse } from '../../packages/protocol/index.mts'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/components/smokeDriver.ts', import.meta.url))],
  write: false,
  bundle: true,
  platform: 'node',
  format: 'esm',
})
const { smokeDriver } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
)
test('connection check verifies the saved model and only enables a disabled member, without sending a chat', async () => {
  const check = await build({
    entryPoints: [fileURLToPath(new URL('../src/components/driverCheck.ts', import.meta.url))],
    write: false,
    bundle: true,
    format: 'esm',
  })
  const { checkDriver, driverCapability } = await import(
    `data:text/javascript;base64,${Buffer.from(check.outputFiles[0].contents).toString('base64')}`
  )
  const member = { id: 'kimi-code', model: 'saved', enabled: false, status: 'unknown' }
  const enabled = { ...member, enabled: true, status: 'available' }
  const calls: unknown[] = []
  const invoke = async (body: unknown) => {
    calls.push(body)
    return { members: [enabled] }
  }
  assert.equal(driverCapability(member.id), '仅对话与接力')
  assert.equal(await checkDriver(member, invoke), enabled)
  assert.deepEqual(calls, [
    { action: 'toggle', id: member.id, enabled: true },
    { action: 'test', id: member.id },
  ])
  calls.length = 0
  await checkDriver(enabled, invoke)
  assert.deepEqual(calls, [{ action: 'test', id: member.id }])
  calls.length = 0
  await assert.rejects(checkDriver({ ...member, model: 'changed' }, invoke), /已变化/)
  assert.equal(calls.length, 1)
  await assert.rejects(
    checkDriver(member, async () => ({ members: [] })),
    /已变化/
  )
})

function checkDirectory(value: Record<string, unknown>): asserts value is Record<string, unknown> & {
  people: unknown[]
  channels: { id: string }[]
} {
  assert(Array.isArray(value.people))
  assert(Array.isArray(value.channels))
  value.channels.forEach((channel: unknown) => {
    assert(channel && typeof channel === 'object' && 'id' in channel && typeof channel.id === 'string')
  })
}
function checkRoom(value: Record<string, unknown>): asserts value is Record<string, unknown> & {
  messages: unknown[]
  receipts: { phase: string; history?: unknown; agentId?: unknown }[]
} {
  assert(Array.isArray(value.messages))
  assert(Array.isArray(value.receipts))
  value.receipts.forEach((receipt: unknown) => {
    assert(receipt && typeof receipt === 'object' && 'phase' in receipt && typeof receipt.phase === 'string')
  })
}
async function createHub(t: import('node:test').TestContext, opts = {}) {
  const folder = await mkdtemp(path.join(tmpdir(), 'neko-driver-'))
  const program = await realpath(process.execPath)
  const records = new Map()
  // Simulate asynchronous safeStorage IPC with binary values, not process credentials.
  const vault = {
    isEncryptionAvailable: () => true,
    async encryptString(text: string) {
      const cipher = Buffer.from(crypto.randomUUID())
      records.set(cipher.toString(), text)
      return new Uint8Array(cipher)
    },
    async decryptString(bytes: Uint8Array) {
      return records.get(Buffer.from(bytes).toString())
    },
  }
  const setup = { pickExecutable: async () => program, ...opts }
  let host: ReturnType<typeof createOrchestrationApi>
  const init = async () => {
    await host?.close()
    const hub = memberCenter(folder, vault, setup)
    host = createOrchestrationApi({
      dataFile: path.join(folder, 'tasks.json'),
      env: {},
      memberHub: hub,
      broadcast() {},
    })
    return hub
  }
  t.after(async () => {
    await host?.close()
    await rm(folder, { force: true, recursive: true, maxRetries: 3 })
  })
  const api = async (url: string, body?: Record<string, unknown>) => {
    const result = await host.handle(body ? 'POST' : 'GET', `/api/orchestration/channels${url}`, body)
    assert.equal(result.status, 200, JSON.stringify(result.body))
    return result.body
  }
  return {
    hub: await init(),
    currentHost: () => host,
    init,
    folder,
    program,
    api: {
      async local() {
        const result = await api('/local')
        checkDirectory(result)
        return result
      },
      save: (body: Record<string, unknown>) => api('', body),
      async room(id: string, body?: Record<string, unknown>) {
        const result = await api(`/${id}/room`, body)
        checkRoom(result)
        return result
      },
    },
  }
}
for (const id of ['claude', 'opencode']) {
  test(`desktop ${id} accepts only native choices, restores config and runs one ledger-backed smoke`, async (t) => {
    let paid = 0
    const model = id === 'claude' ? 'model' : 'fixture/model'
    const { hub, init, api, program } = await createHub(t, {
      async execute(
        file: string,
        args: string[],
        options: { env: NodeJS.ProcessEnv; input: string; onSpawn: () => void; onClose: () => void }
      ) {
        assert.equal(file, program)
        assert.equal(options.env.MOONSHOT_API_KEY, undefined)
        if (args.includes('--help'))
          return {
            exitCode: 0,
            stdout:
              '--safe-mode --title --tools --strict-mcp-config --format --no-session-persistence --disable-slash-commands --output-format --max-turns --standalone --model',
          }
        if (args.includes('auth'))
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              loggedIn: true,
              accountId: 'dummy',
              providers: [{ providerID: 'fixture', accountId: 'dummy' }],
            }),
          }
        assert.match(options.input, /连接自检/)
        assert.ok(args.includes(model))
        options.onSpawn()
        paid++
        options.onClose()
        return {
          exitCode: 0,
          stdout:
            id === 'claude'
              ? JSON.stringify({
                  type: 'result',
                  subtype: 'success',
                  result: 'OK',
                  model,
                  usage: { input_tokens: 8, output_tokens: 1 },
                })
              : [
                  JSON.stringify({ type: 'text', part: { text: 'OK' } }),
                  JSON.stringify({
                    type: 'step_finish',
                    part: { reason: 'stop', tokens: { input: 8, output: 1 } },
                  }),
                ].join('\n'),
        }
      },
    })
    const config = { action: 'saveDriver', id, model }
    await assert.rejects(hub.invoke({ ...config, executable: program }), /系统选择框/)
    await assert.rejects(hub.invoke({ ...config, ticket: 'forged' }), /失效/)
    const choice = await hub.invoke({ action: 'chooseDriver', id })
    assert.ok(
      choice &&
        'choice' in choice &&
        typeof choice.choice === 'object' &&
        choice.choice &&
        'ticket' in choice.choice
    )
    const request = { ...config, ticket: choice.choice.ticket }
    await assert.rejects(hub.invoke({ ...request, model: '--bad' }), /模型/)
    const result = await hub.invoke(request)
    assert.ok(result && 'drivers' in result)
    assert.equal(result.drivers.find((r) => r.id === id)?.configured, true)
    await assert.rejects(hub.invoke(request), /失效/)
    const next = await init()
    const tested = await next.invoke({ action: 'test', id })
    assert.ok(tested && 'members' in tested)
    assert.equal(tested.members.find((r) => r.id === id)?.status, 'available')
    assert.equal(paid, 0)
    const smoke = { id, label: id, model }
    assert.match(await smokeDriver(smoke, api), /收到/)
    const { channels } = await api.local()
    const room = await api.room(channels[0].id)
    assert.equal(room.receipts[0].phase, 'usage_recorded')
    assert.equal(room.receipts[0].history, 0)
    assert.equal(room.receipts[0].agentId, id)
    await next.invoke({ action: 'removeDriver', id })
    await assert.rejects(smokeDriver(smoke, api), /尚未就绪/)
    assert.equal(paid, 1)
  })
}
test('Kimi keeps keys sealed, contacts only the bound endpoint and separates probe from paid smoke', async (t) => {
  const token = 'not-a-credential'
  const model = 'moon-fixture'
  let paid = 0,
    checked = 0
  t.mock.method(
    globalThis,
    'fetch',
    async (url: string, opts: { headers: { authorization: string }; body: string; redirect: string }) => {
      assert.equal(opts.headers.authorization, `Bearer ${token}`)
      assert.equal(opts.redirect, 'error')
      if (url === 'https://api.moonshot.cn/v1/models') {
        checked++
        return Response.json({ data: [{ id: model }] })
      }
      assert.equal(url, 'https://api.moonshot.cn/v1/chat/completions')
      const body = JSON.parse(opts.body)
      assert.equal(body.model, model)
      assert.equal(body.messages.length, 1)
      assert.match(body.messages[0].content, /连接自检/)
      paid++
      return Response.json({
        choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 1 },
      })
    }
  )
  const { hub, init, api } = await createHub(t)
  const id = 'kimi'
  const result = await hub.invoke({
    action: 'saveDriver',
    id,
    model,
    key: token,
    base: 'https://wrong.invalid',
  })
  assert.ok(!JSON.stringify(result).includes(token))
  assert.ok(!(await readFile(hub.file, 'utf8')).includes(token))
  const next = await init()
  await next.invoke({ action: 'test', id })
  assert.equal(paid, 0)
  assert.equal(checked, 1)
  await smokeDriver({ id, model, label: 'Kimi' }, api)
  await smokeDriver({ id, model, label: 'Kimi' }, api)
  assert.equal(paid, 2)
  const { channels } = await api.local()
  assert.equal(channels.length, 1)
  const room = await api.room(channels[0].id)
  assert.deepEqual(
    room.receipts.map((item: { history?: unknown }) => item.history),
    [0, 0]
  )
  assert.deepEqual(
    room.receipts.map((item: { phase: string }) => item.phase),
    ['usage_recorded', 'usage_recorded']
  )
  await next.invoke({ action: 'toggle', id, enabled: false })
  await assert.rejects(smokeDriver({ id, model, label: 'Kimi' }, api), /尚未就绪/)
  assert.equal(paid, 2)
})
test('desktop binding rejects a modified row, missing secure storage and arbitrary program paths', async (t) => {
  let runs = 0
  const { hub, init, folder } = await createHub(t, {
    execute: async () => {
      runs++
      throw Error()
    },
  })
  const id = 'claude'
  const result = await hub.invoke({ action: 'chooseDriver', id })
  assert.ok(
    result &&
      'choice' in result &&
      typeof result.choice === 'object' &&
      result.choice &&
      'ticket' in result.choice
  )
  await hub.invoke({ action: 'saveDriver', id, ticket: result.choice.ticket, model: 'fixture' })
  const data = JSON.parse(await readFile(hub.file, 'utf8'))
  data.drivers[0].model = 'changed'
  await writeFile(hub.file, JSON.stringify(data))
  const reloaded = await init()
  const state = await reloaded.invoke({ action: 'test', id })
  assert.ok(state && 'members' in state)
  assert.equal(state.members.find((item) => item.id === id)?.status, 'unavailable')
  assert.equal(runs, 0)
  const unencrypted = memberCenter(folder, { isEncryptionAvailable: () => false })
  await assert.rejects(
    unencrypted.invoke({ action: 'saveDriver', id: 'kimi', key: 'fixture', model: 'fixture' }),
    /加密不可用/
  )
})

async function installFixtures(t: import('node:test').TestContext) {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), 'neko-discovery-')))
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 4 }))
  const roots = {
    home,
    programFiles: path.join(home, 'Program Files'),
    local: path.join(home, 'Local'),
    roaming: path.join(home, 'Roaming'),
  }
  const exe = (name: string) => (process.platform === 'win32' ? `${name}.exe` : name)
  const bin = path.join(home, '.local', 'bin')
  const profile = path.join(home, '.kimi')
  const npm = path.join(roots.roaming, 'npm')
  const pkg = path.join(npm, 'node_modules', '@agentclientprotocol', 'claude-agent-acp')
  async function put(file: string, value = 'fixture program') {
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, value)
    return file
  }
  return { home, roots, exe, bin, profile, npm, pkg, put }
}
async function detect(hub: ReturnType<typeof memberCenter>, id: string) {
  const result = await hub.invoke({ action: 'discoverDrivers', id })
  assert(result && 'discovery' in result)
  return result.discovery
}
test('Kimi Code discovery / only login models, redacted previews, one-use tickets and sealed profiles', async (t) => {
  const { roots, home, profile, bin, exe, put } = await installFixtures(t)
  const { hub, init } = await createHub(t, { roots })
  const id = 'kimi-code'
  assert.match((await detect(hub, id)).hint, /CLI/)
  await put(path.join(bin, exe('kimi')))
  assert.match((await detect(hub, id)).hint, /登录/)
  const oauth = await put(path.join(profile, 'credentials', 'kimi-code.json'), 'do-not-open-token')
  await put(
    path.join(profile, 'config.toml'),
    [
      'default_model = "kimi-code/fast"',
      '[models."kimi-code/foreign"]',
      'provider = "thirdparty"',
      'model = "foreign"',
      'max_context_size = 5000',
      '[models."kimi-code/fast"]',
      'provider = "managed:kimi-code"',
      'model = "fast"',
      'max_context_size = 10000',
      '[providers.thirdparty]',
      'api_key = "do-not-export-this-secret"',
    ].join('\n')
  )
  const found = await detect(hub, id)
  assert.equal(found.choices.length, 1)
  const choice = found.choices[0]
  assert.deepEqual(choice.models, ['kimi-code/fast'])
  assert(!JSON.stringify(found).includes(home))
  assert.doesNotMatch(JSON.stringify(found), /do-not-|foreign|config\.toml|credentials/)
  const model = choice.models[0],
    save = { action: 'saveDriver', id, model, discovery: choice.ticket }
  await assert.rejects(hub.invoke({ ...save, path: home }))
  await assert.rejects(hub.invoke({ ...save, model: 'kimi-code/foreign' }))
  await assert.rejects(hub.invoke(save))
  const valid = { ...save, discovery: (await detect(hub, id)).choices[0].ticket }
  const result = await hub.invoke(valid)
  assert(result && 'drivers' in result && result.drivers.find((d) => d.id === id)?.acp)
  await assert.rejects(hub.invoke(valid))
  const stored = await readFile(hub.file, 'utf8')
  assert.doesNotMatch(stored, /do-not-|foreign|\.kimi|\.local|credentials|kimi\.exe/)
  assert(!stored.includes(valid.discovery))
  const reloaded = await init()
  const snapshot = await reloaded.invoke({ action: 'list' })
  assert(snapshot && 'members' in snapshot && snapshot.members.some((m) => m.id === id && m.model === model))
  await writeFile(oauth, 'rotated')
  const changed = await reloaded.invoke({ action: 'test', id })
  assert(changed && 'members' in changed)
  assert.equal(changed.members.find((m) => m.id === id)?.reason, 'ACP_BINDING_CHANGED')
})
test('Claude ACP discovery / official npm entry with an absolute runtime, no shim or automatic execution', async (t) => {
  const { roots, bin, exe, put, npm, pkg } = await installFixtures(t)
  const id = 'claude'
  const client = await put(path.join(roots.local, 'Programs', 'Claude', exe('claude')))
  await put(path.join(npm, 'claude-agent-acp.cmd'))
  const calls: string[][] = []
  const { hub, init, currentHost } = await createHub(t, {
    roots,
    async execute(file: string, args: string[]) {
      assert.equal(file, client)
      calls.push(args)
      if (args.includes('--help'))
        return {
          exitCode: 0,
          stdout:
            '--safe-mode --tools --model --strict-mcp-config --no-session-persistence --disable-slash-commands --output-format --max-turns',
        }
      assert(args.includes('auth'))
      return { exitCode: 0, stdout: JSON.stringify({ loggedIn: true, accountId: 'local-user' }) }
    },
  })
  assert.equal((await detect(hub, id)).choices.length, 0)
  await put(path.join(roots.programFiles, 'nodejs', exe('node')))
  const entry = await put(path.join(pkg, 'dist', 'index.js'), 'throw Error("not executed by detection")')
  const meta = await put(path.join(pkg, 'package.json'), '{}')
  assert.equal((await detect(hub, id)).choices.length, 0)
  await put(
    meta,
    JSON.stringify({
      name: '@agentclientprotocol/claude-agent-acp',
      bin: { 'claude-agent-acp': 'dist/index.js' },
    })
  )
  const [choice] = (await detect(hub, id)).choices
  assert.match(choice.label, /npm/)
  const save = { action: 'saveDriver', id, discovery: choice.ticket, model: 'sonnet' }
  await assert.rejects(hub.invoke({ ...save, id: 'kimi-code', model: 'kimi-code/test' }))
  await assert.rejects(hub.invoke(save))
  const fresh = (await detect(hub, id)).choices[0]
  await hub.invoke({ ...save, discovery: fresh.ticket })
  assert.equal(calls.length, 0)
  const restarted = await init()
  const first = await restarted.invoke({ action: 'test', id })
  assert(first && 'members' in first)
  assert.equal(first.members.find((m) => m.id === id)?.status, 'available')
  assert.equal(calls.length, 2)
  const host = currentHost()
  const cached = await host.handle('GET', '/api/orchestration/registry/cached')
  const binding = parseResponse('cachedRegistry', cached.body).agents.find(
    (agent) => agent.agentId === id
  )?.acpBinding
  assert(binding && /^[a-f0-9]{64}$/.test(binding))
  const task = {
    title: '确认连接',
    command: 'summarize',
    workspacePath: '',
    mode: 'single',
    singleAgent: id,
    approvalPolicy: { plan: 'required', merge: 'required' },
    idempotencyKey: 'bound',
  }
  const create = () => host.handle('POST', '/api/orchestration/tasks', structuredClone(task))
  await restarted.invoke({ action: 'permit', task, bindings: ['0'.repeat(64)] })
  assert.equal((await create()).body.code, 'MEMBER_CONSENT')
  await restarted.invoke({ action: 'permit', task, bindings: [binding] })
  const created = await create()
  assert.equal(created.status, 201, JSON.stringify(created.body))
  const pending = parseResponse('create', created.body).task
  assert.equal(pending.orchestration.status, 'awaiting_approval')
  assert.deepEqual(pending.orchestration.acpFileMembers, [id])
  assert(!JSON.stringify(created.body).includes(binding))
  assert.equal(calls.length, 2, 'manual approval must not spend a request')
  await put(entry, 'tampered after consent')
  const after = await restarted.invoke({ action: 'test', id })
  assert(after && 'members' in after)
  assert.equal(after.members.find((m) => m.id === id)?.status, 'unavailable')
  assert.equal(calls.length, 2)
  await put(path.join(bin, exe('claude-agent-acp')))
  assert((await detect(hub, id)).choices.some((hit) => hit.label.includes('.local/bin')))
})
test('desktop ACP discovery ignores junctions, hardlinks and stale choices', async (t) => {
  const { roots, bin, exe, put, home } = await installFixtures(t)
  const { hub } = await createHub(t, { roots })
  const id = 'claude'
  await put(path.join(bin, exe('claude')))
  const untrusted = await put(path.join(home, 'other', exe('claude-agent-acp')))
  await link(untrusted, path.join(bin, exe('claude-agent-acp')))
  await mkdir(roots.local)
  await symlink(
    path.dirname(untrusted),
    path.join(roots.local, 'bin'),
    process.platform === 'win32' ? 'junction' : 'dir'
  )
  assert.equal((await detect(hub, id)).choices.length, 0)
  const real = await put(path.join(roots.local, exe('claude-agent-acp')))
  const ticket = (await detect(hub, id)).choices[0].ticket
  await put(real, 'replaced')
  await assert.rejects(hub.invoke({ action: 'saveDriver', id, model: 'sonnet', discovery: ticket }), /已变化/)
})
