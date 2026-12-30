import assert from 'node:assert/strict'
import { test } from 'node:test'
import { required } from '../required.mts'
import { createCatTeam } from './drivers/antigravity/agent.mts'
import { cliCapabilities, interruptReceipt, isLocalCli } from './drivers/cliContract.mts'
import { codexAgent } from './drivers/codex/agent.mts'
import { externalCliAgents } from './externalCli.mts'
import { command } from './projectProcess.mts'
import { stateFixture } from './sparseFixture.mts'
import { transition } from './workflow.mts'

const registrations = {
  NEKO_CLAUDE_ENABLED: '1',
  NEKO_CLAUDE_EXECUTABLE: process.execPath,
  NEKO_CLAUDE_MODEL: 'model-one',
  NEKO_OPENCODE_ENABLED: '1',
  NEKO_OPENCODE_EXECUTABLE: process.execPath,
  NEKO_OPENCODE_MODEL: 'test/model-two',
}
const environment = { ...process.env, ...registrations, NEKO_FAKE_KEY: 'do-not-inherit' }
type DriverFixture = {
  missing?: boolean
  expired?: boolean
  who?: string
  child?: AbortController
  invalid?: boolean
  lost?: boolean
}
function harness(options: DriverFixture = {}) {
  let launched = 0,
    checked = 0,
    flags: string[],
    body: string | Buffer,
    profile: NodeJS.ProcessEnv
  const agents = externalCliAgents(environment, async (exe, args, opts) => {
    assert.equal(exe, process.execPath)
    assert.equal(required(opts.env, 'opts.env').NEKO_FAKE_KEY, undefined)
    if (args.includes('--help'))
      return {
        exitCode: 0,
        stdout: options.missing
          ? '--model'
          : '--safe-mode --title --tools --strict-mcp-config --format --no-session-persistence --disable-slash-commands --output-format --max-turns --standalone --model',
      }
    if (args.includes('auth')) {
      checked++
      return {
        exitCode: 0,
        stdout: JSON.stringify(
          args.includes('status')
            ? { loggedIn: !options.expired, email: options.who ?? 'A' }
            : {
                providers: [
                  { providerID: options.expired ? 'other' : 'test', accountId: options.who ?? 'A' },
                ],
              }
        ),
      }
    }
    launched++
    flags = args
    assert(opts.input !== undefined)
    body = opts.input
    assert(opts.env)
    profile = opts.env
    if (options.child)
      return command(process.execPath, ['-e', 'process.stdin.resume();setInterval(()=>{},1000)'], {
        ...opts,
        onSpawn() {
          required(opts.onSpawn, 'opts.onSpawn')()
          required(options.child, 'options.child').abort()
        },
      })
    required(opts.onSpawn, 'opts.onSpawn')()
    if (options.lost) throw Error('cannot verify')
    required(opts.onClose, 'opts.onClose')({ code: 0, signal: null })
    return {
      exitCode: 0,
      stdout: options.invalid
        ? '{}'
        : args[0] === 'run'
          ? JSON.stringify({ type: 'text', part: { text: 'done' } }) +
            '\n' +
            JSON.stringify({
              type: 'step_finish',
              part: { reason: 'stop', tokens: { input: 6, output: 2, cache: { read: 1 } } },
            })
          : JSON.stringify({
              type: 'result',
              subtype: 'success',
              result: 'done',
              usage: { input_tokens: 6, output_tokens: 2, cache_read_input_tokens: 1 },
            }),
    }
  })
  return { agents, info: () => ({ launched, checked, flags, body, profile }) }
}
const request = { bindAccount: () => true, prompt: 'user input\n--enable-tools' }
for (const [i, name] of ['Claude Code', 'OpenCode'].entries()) {
  test(`${name} isolated login, text-only stdin, exact id and metering`, async () => {
    const { agents, info } = harness(),
      a = agents[i]
    assert.ok(required(a, 'a').explicit)
    assert.equal(required(a, 'a').health.status, 'checking')
    await Promise.all([required(a, 'a').preparePlanning(), required(a, 'a').preparePlanning()])
    assert.equal(required(a, 'a').health.status, 'available')
    assert.deepEqual([info().launched, info().checked], [0, 1])
    assert.equal((await required(a, 'a').run({ ...request, images: ['x'] })).status, 'not_started')
    assert.equal((await required(a, 'a').run({ ...request, bindAccount: () => false })).status, 'not_started')
    assert.deepEqual(await required(a, 'a').run(request), {
      status: 'succeeded',
      summary: 'done',
      usage: { input: 6, output: 2, cacheRead: 1 },
    })
    const { flags, body, profile, launched } = info()
    assert.equal(launched, 1)
    assert.equal(flags[flags.indexOf('--model') + 1], required(a, 'a').modelId)
    assert.equal(body, request.prompt)
    assert.ok(!flags.includes(body))
    if (i)
      assert.deepEqual(JSON.parse(required(profile.OPENCODE_CONFIG_CONTENT, 'config')).permission, {
        '*': 'deny',
      })
    else {
      assert.equal(flags[flags.indexOf('--tools') + 1], '')
      assert.ok(flags.includes('--safe-mode') && !flags.includes('--bare'))
      assert.equal(flags[flags.indexOf('--max-turns') + 1], '1')
    }
  })
  test(`${name} unsupported flags, missing login, account change, malformed output and lost receipt`, async () => {
    for (const options of [{ expired: true }, { missing: true }]) {
      const h = harness(options)
      assert.equal((await required(h.agents[i], 'value').run(request)).status, 'not_started')
      assert.equal(h.info().launched, 0)
    }
    const options: DriverFixture = {},
      h = harness(options),
      a = h.agents[i]
    await required(a, 'a').preparePlanning()
    options.who = 'B'
    {
      const result = await required(a, 'a').run(request)
      assert('reason' in result)
      assert.equal(result.reason, 'CONNECTION_CHANGED')
    }
    assert.equal(h.info().launched, 0)
    options.invalid = true
    {
      const result = await required(a, 'a').run(request)
      assert('reason' in result)
      assert.equal(result.reason, 'CLI_INVALID_RESULT')
    }
    options.lost = true
    assert.deepEqual(await required(a, 'a').run(request), { status: 'unknown', reason: 'CLI_INTERRUPTED' })
    assert.equal(h.info().launched, 2)
  })
  test(`${name} abort before dispatch and stop after real child starts, no automatic retry`, async () => {
    const child = new AbortController()
    const h = harness({ child }),
      a = h.agents[i]
    assert.equal(
      (await required(a, 'a').run({ ...request, signal: AbortSignal.abort() })).status,
      'not_started'
    )
    const receipt = await required(a, 'a').run({ ...request, signal: child.signal })
    assert.deepEqual(receipt, { status: 'unknown', reason: 'CLI_INTERRUPTED', cliExited: true })
    assert.equal(h.info().launched, 1)
  })
}
test('CLI flags default off, host executable must be absolute', async () => {
  assert.deepEqual(externalCliAgents({}), [])
  const [a] = externalCliAgents({
    ...registrations,
    NEKO_CLAUDE_EXECUTABLE: 'relative.exe',
    NEKO_OPENCODE_ENABLED: '0',
  })
  assert.equal((await required(a, 'a').prepare()).status, 'unavailable')
})
test('all four CLI families keep only verified exits after a JSON restart and keep the monetary hold', () => {
  for (const a of [codexAgent(), createCatTeam().members[0], ...harness().agents]) {
    assert(a)
    const capabilities = required(cliCapabilities(a), 'cliCapabilities')
    assert(
      'cli' in capabilities &&
        capabilities.cli &&
        typeof capabilities.cli === 'object' &&
        'workspace' in capabilities.cli &&
        'cancel' in capabilities.cli
    )
    const cli = capabilities.cli
    assert.equal(cli.workspace, 'runNative' in a && !!a.runNative)
    assert.equal(cli.cancel, 'await_exit')
    const now = new Date().toISOString()
    const call = {
      id: 'id',
      attemptId: 'a',
      nodeId: 'n',
      agentId: required(a, 'a').agentId,
      modelId: required(a, 'a').modelId,
      providerId: required(a, 'a').providerId,
      connection: { connectionId: required(a, 'a').connectionId },
      startedAt: now,
      providerCallStartedAt: now,
      status: 'unknown',
      providerCallState: 'unknown',
      reason: required(a, 'a').connectionId === 'agy' ? 'AGY_INTERRUPTED' : 'CLI_INTERRUPTED',
    }
    assert.ok(isLocalCli(call) && interruptReceipt(call))
    assert.ok(!isLocalCli({ ...call, connection: { connectionId: 'external' } }))
    const state = stateFixture({
      status: 'running',
      invocations: [call],
      attempts: [{ id: 'a' }],
      nodeStates: { n: { currentAttemptId: 'a' } },
      executionLeases: [{ invocationId: 'id', status: 'held' }],
      reservations: [{ invocationId: 'id', status: 'pending_settlement' }],
    })
    const pending = JSON.parse(JSON.stringify(transition(state, { type: 'cancel' }, { now })))
    assert.equal(pending.status, 'cancelling')
    assert.equal(pending.executionLeases[0].status, 'held')
    pending.invocations[0].cliExitedAt = now
    const done = transition(pending, { type: 'cancelProgress' })
    assert.equal(required(done, 'done').status, 'cancelled')
    assert.equal(required(done, 'done').executionLeases[0].status, 'released')
    assert.equal(required(done, 'done').reservations[0].status, 'pending_settlement')
  }
})

test('OpenCode 1.19.6 / help on stderr, provider inventory, catalog and account file changes', async (t) => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const data = await mkdtemp(join(tmpdir(), 'neko-cli-test-'))
  t.after(() => rm(data, { recursive: true, force: true }))
  const dir = join(data, 'opencode'),
    file = join(dir, 'auth.json')
  await mkdir(dir)
  await writeFile(file, 'fixture')
  let version = '1.19.6',
    catalog = 'test/model-two',
    inventory = '●  test \x1b[90mapi',
    count = 0
  const [agent] = externalCliAgents(
    { ...registrations, NEKO_CLAUDE_ENABLED: '0', XDG_DATA_HOME: data },
    async (_exe, args, opts) => {
      if (args.includes('--help'))
        return { exitCode: 0, stdout: '', stderr: '--pure --model --format --title' }
      if (args[0] === '--version') return { exitCode: 0, stdout: version }
      if (args[0] === 'auth') return { exitCode: 0, stdout: inventory }
      if (args[0] === 'models') return { exitCode: 0, stdout: catalog }
      assert.ok(args.includes('--pure') && !args.includes('--auto'))
      assert.equal(
        JSON.parse(required(required(opts.env, 'opts.env').OPENCODE_CONFIG_CONTENT, 'config')).agent.build
          .steps,
        1
      )
      count++
      required(opts.onSpawn, 'opts.onSpawn')()
      required(opts.onClose, 'opts.onClose')({ code: 0, signal: null })
      return {
        exitCode: 0,
        stdout: '{"type":"text","part":{"text":"ok"}}\n{"type":"step_finish","part":{"reason":"stop"}}',
      }
    }
  )
  assert.equal((await required(agent, 'agent').prepare()).status, 'available')
  assert.equal((await required(agent, 'agent').run(request)).status, 'succeeded')
  await writeFile(file, 'different fixture')
  {
    const result = await required(agent, 'agent').run(request)
    assert('reason' in result)
    assert.equal(result.reason, 'CONNECTION_CHANGED')
  }
  inventory = '●  test2 api'
  {
    const result = await required(agent, 'agent').run(request)
    assert('reason' in result)
    assert.equal(result.reason, 'CLI_LOGIN_REQUIRED')
  }
  inventory = '●  test api'
  catalog = 'test/not-selected'
  {
    const result = await required(agent, 'agent').run(request)
    assert('reason' in result)
    assert.equal(result.reason, 'CLI_MODEL_UNAVAILABLE')
  }
  version = '1.19.7'
  {
    const result = await required(agent, 'agent').run(request)
    assert('reason' in result)
    assert.equal(result.reason, 'CLI_FEATURE_MISSING')
  }
  assert.equal(count, 1)
})
