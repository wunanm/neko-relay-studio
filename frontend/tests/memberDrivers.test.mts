import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm, readFile, writeFile, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createOrchestrationApi } from '../../backend/src/orchestration/api.mts'
import { memberCenter } from '../../desktop/memberCenter.mts'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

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
