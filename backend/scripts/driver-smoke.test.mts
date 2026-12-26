import assert from 'node:assert/strict'
import test from 'node:test'
import { externalCliAgents } from '../src/orchestration/externalCli.mjs'
import { textAgents } from '../src/orchestration/textAgents.mjs'
import { channelDirectory } from '../src/orchestration/drivers/channelMembers.mjs'
import { memberRegistry } from '../src/orchestration/drivers/memberRegistry.mjs'
import { parseFlags, smoke } from './driver-smoke.mjs'

const env = {
  NEKO_CLAUDE_ENABLED: '1',
  NEKO_CLAUDE_EXECUTABLE: process.execPath,
  NEKO_CLAUDE_MODEL: 'cc-test',
  NEKO_OPENCODE_ENABLED: '1',
  NEKO_OPENCODE_EXECUTABLE: process.execPath,
  NEKO_OPENCODE_MODEL: 'test/model',
  NEKO_KIMI_ENABLED: '1',
  KIMI_MODEL: 'kimi-test',
  MOONSHOT_API_KEY: 'not-a-real-credential',
}
function answer(prompt: string) {
  const marker = prompt.match(/只输出 ([0-9a-f]{8}) 和十进制答案/)?.[1]
  assert.ok(marker)
  return `${marker} 58喵~`
}
test('smoke defaults to offline checks, never accepts ambiguous or duplicate targets', async () => {
  assert.equal(parseFlags([]).live, false)
  for (const flags of [
    ['--live', 'claude', 'claude'],
    ['--live', 'neko:claude'],
    ['--probe', '--live'],
    ['-live'],
  ])
    assert.throws(() => parseFlags(flags))
  const report = await smoke([], {})
  assert.equal(report.mode, 'probe')
  assert.equal(report.allLivePassed, false)
  assert.deepEqual(
    report.results.map((row) => row.status),
    ['blocked', 'blocked', 'blocked']
  )
  assert.ok(report.results.every((row) => row.reason === 'CONFIG_REQUIRED'))
})

test('simulation cannot produce live evidence or launch a driver', async () => {
  const report = await smoke(['--live'], { NEKO_SIMULATION: '1' })
  assert.equal(report.allLivePassed, false)
  assert.ok(report.results.every((row) => row.reason === 'SIMULATION_NOT_ALLOWED'))
})

test('directory labels experimental routes even before setup, without labelling Antigravity', () => {
  const { people, guides } = channelDirectory([
    { agentId: 'neko:claude-sonnet-medium', modelId: 'claude-sonnet-medium' },
  ])
  assert.equal(people[0].options[0].experimental, undefined)
  assert.deepEqual(
    guides
      .filter((g) => g.experimental)
      .map((g) => g.id)
      .sort(),
    ['claude', 'kimi', 'opencode']
  )
})

test('smoke uses actual isolated adapters, the selected direct route and recorded usage, without network', async (t) => {
  const sent: string[] = []
  const clients = externalCliAgents(env, async (_file, args, options) => {
    if (args.includes('--help'))
      return {
        exitCode: 0,
        stdout:
          '--model --format --title --standalone --safe-mode --tools --strict-mcp-config --no-session-persistence --disable-slash-commands --output-format --max-turns',
      }
    if (args.includes('auth'))
      return {
        exitCode: 0,
        stdout: JSON.stringify(
          args.includes('status')
            ? { loggedIn: true, email: 'private@example.invalid' }
            : { providers: [{ providerID: 'test', accountId: 'private-account' }] }
        ),
      }
    assert.ok(options.onSpawn && options.env && options.onClose && typeof options.input === 'string')
    options.onSpawn()
    assert.equal(options.env.MOONSHOT_API_KEY, undefined)
    const text = answer(options.input)
    const code = args[0] === 'run'
    sent.push(code ? 'opencode' : 'claude')
    options.onClose({ code: 0, signal: null })
    return {
      exitCode: 0,
      stdout: code
        ? [
            JSON.stringify({ type: 'text', part: { text } }),
            JSON.stringify({
              type: 'step_finish',
              part: { reason: 'stop', tokens: { input: 13, output: 4 } },
            }),
          ].join('\n')
        : JSON.stringify({
            type: 'result',
            subtype: 'success',
            result: text,
            usage: { input_tokens: 13, output_tokens: 4 },
          }),
    }
  })
  await Promise.all(
    clients.map((agent) => {
      assert(agent)
      return agent.prepare()
    })
  )
  const saved = [process.env.KIMI_MODEL, process.env.MOONSHOT_API_KEY]
  t.after(() => {
    for (const [index, key] of ['KIMI_MODEL', 'MOONSHOT_API_KEY'].entries()) {
      if (saved[index] === undefined) delete process.env[key]
      else process.env[key] = saved[index]
    }
  })
  process.env.KIMI_MODEL = env.KIMI_MODEL
  process.env.MOONSHOT_API_KEY = env.MOONSHOT_API_KEY
  t.mock.method(
    globalThis,
    'fetch',
    async (url: string, opts: { headers: { authorization: string }; body: string }) => {
      assert.equal(url, 'https://api.moonshot.cn/v1/chat/completions')
      assert.equal(opts.headers.authorization, `Bearer ${env.MOONSHOT_API_KEY}`)
      const { messages, model } = JSON.parse(opts.body)
      assert.equal(model, env.KIMI_MODEL)
      assert.equal(messages.length, 1)
      sent.push('kimi')
      return Response.json({
        choices: [{ message: { content: answer(messages[0].content) } }],
        usage: { prompt_tokens: 13, completion_tokens: 4 },
      })
    }
  )
  assert.equal(textAgents({ ...env, NEKO_KIMI_ENABLED: '0' }, [], undefined).length, 0)
  assert.equal(textAgents({ ...env, MOONSHOT_API_KEY: 'different' }, [], undefined).length, 0)
  const [kimi] = textAgents(env, [], undefined)
  assert(kimi?.connection.accountKey)
  assert.equal(kimi.metered, true)
  assert.equal(memberRegistry([kimi])[0].canPlan, false)
  const agents = [...clients.filter((client) => client !== undefined), kimi]
  const directory = channelDirectory(agents)
  assert.ok(directory.people.every((person) => person.options[0].experimental))
  assert.ok(!JSON.stringify(directory.people).includes(kimi.connection.accountKey))
  const preflight = await smoke(['--probe'], env, agents)
  assert.equal(preflight.mode, 'fixture')
  assert.equal(sent.length, 0)
  const report = await smoke(['--live'], env, agents)
  assert.equal(report.mode, 'fixture')
  assert.equal(report.allLivePassed, false)
  assert.deepEqual(sent, ['claude', 'kimi', 'opencode'])
  assert.deepEqual(
    report.results.map((row) => [row.status, row.input, row.output]),
    Array.from({ length: 3 }, () => ['passed', 13, 4])
  )
  assert.doesNotMatch(JSON.stringify(report), /私聊|喵|private|credential|example|十进制/)
})

test('smoke refuses another route with the same member name and never retries incomplete receipts', async () => {
  let sent = 0
  const check = (agents: Parameters<typeof smoke>[2]) =>
    smoke(['--live', 'claude'], env, agents).then((report) => report.results[0])
  const run = async ({ prompt }: { prompt: string }) => {
    sent++
    return { status: 'succeeded', summary: answer(prompt) }
  }
  assert.equal(
    (await check([{ agentId: 'neko:claude-sonnet-medium', modelId: 'other', run }])).status,
    'blocked'
  )
  assert.equal(sent, 0)
  const agent = { agentId: 'claude', providerId: 'anthropic', modelId: 'cc-test', run }
  assert.equal((await check([{ ...agent, modelId: 'other' }])).status, 'blocked')
  assert.equal(sent, 0)
  assert.equal((await check([agent])).reason, 'USAGE_UNCONFIRMED')
  assert.equal(sent, 1)
  agent.run = async () => {
    sent++
    return { status: 'succeeded', summary: 'unexpected' }
  }
  assert.equal((await check([agent])).reason, 'ANSWER_UNCONFIRMED')
  assert.equal(sent, 2)
})

test('a valid challenge and usage from a different provider cannot validate this account', async () => {
  const agent = {
    agentId: 'claude',
    modelId: env.NEKO_CLAUDE_MODEL,
    providerId: 'another',
    async run({ prompt }: { prompt: string }) {
      return { status: 'succeeded', summary: answer(prompt), usage: { input: 13, output: 4 } }
    },
  }
  const result = await smoke(['--live', 'claude'], env, [agent])
  assert.equal(result.results[0].reason, 'ROUTE_OR_RECEIPT_MISMATCH')
  assert.equal(result.allLivePassed, false)
})
