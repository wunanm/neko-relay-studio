import { consultationDeadline, consultationLimitMs } from './consultationDeadline.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fixture } from './fixture.mjs'
import { projectDecision } from './projectProtocol.mjs'
const usage = { input: 120, output: 40 }
const ok = (summary: string) => ({ status: 'succeeded', summary, usage })
const call = (name: string, args: object) => ({
  ...ok(''),
  toolCalls: [{ type: 'function', function: { name, arguments: JSON.stringify(args) } }],
})
const read = () => call('project_read', { path: 'example.ts', startLine: 1, endLine: 2 })
async function setup(t: import('node:test').TestContext, run: unknown) {
  const { request, input, restart } = await fixture(t, null, {
    localAgents: [
      {
        agentId: 'codex',
        modelId: 'demo',
        health: { status: 'available' },
        capabilities: { tags: ['text'] },
        run,
      },
    ],
  })
  const root = path.join(input.workspacePath, 'source')
  await mkdir(root)
  const source = path.join(root, 'example.ts')
  await writeFile(source, 'export const clue = 1249\n// a legitimate test file')
  const base = 'orchestration/channels'
  const member = (await request(base)).people.find((item: { id: string }) => item.id === 'codex')
  const seat = { id: 'codex', key: member.defaultKey }
  const { channel } = await request(base, { action: 'create', kind: 'group', title: '探查', members: [seat] })
  const route = `${base}/${channel.id}`,
    room = `${route}/room`
  const bind = () => request(`${route}/preferences`, { action: 'project', path: root })
  const binding = (await bind()).channel.preferences.project.id
  const ask = {
    key: randomUUID(),
    revision: channel.revision,
    message: '请查明线索',
    optionKey: seat.key,
    target: seat.id,
    explore: { binding },
  }
  return { ask, route, room, root, request, restart, source, bind }
}
test('project question uses one ledger row per model step, with persistent ranges and no raw evidence', async (t) => {
  const prompts: string[] = []
  const { ask, request, room, restart, source, root, route } = await setup(
    t,
    async ({
      tools,
      prompt,
      effectivePermissions,
    }: {
      tools: { function: { name: string } }[]
      prompt: string
      effectivePermissions: unknown
    }) => {
      assert.deepEqual(effectivePermissions, { toolClasses: [] })
      assert.deepEqual(
        tools.map((tool) => tool.function.name),
        ['project_list', 'project_search', 'project_read']
      )
      prompts.push(prompt)
      if (prompts.length === 1) return ok(JSON.stringify({ tool: 'project_list' }))
      if (prompts.length === 2) return call('project_search', { query: 'clue' })
      if (prompts.length === 3) return read()
      return ok(JSON.stringify({ tool: 'answer', answer: '找到了喵~' }))
    }
  )
  const result = await request(room, ask)
  assert.equal(result.messages.at(-1).text, '找到了喵~')
  assert.equal(prompts.length, 4)
  assert.ok(!prompts[0].includes('1249') && prompts[2].includes('1249'))
  assert.ok(prompts.every((prompt) => !prompt.includes(root)))
  assert.equal(result.receipts.length, 4)
  assert.equal(result.channel.usage.calls, 4)
  assert.ok(result.receipts.every((row: { phase: string }) => row.phase === 'usage_recorded'))
  const audit = result.messages.at(-1).profile.exploration
  assert.equal(audit.steps, 3)
  assert.ok(!result.messages[0].profile.exploration)
  assert.ok(audit.bytes > 0 && audit.bytes <= 40960)
  assert.ok(
    audit.records.some(
      (row: { path: string; startLine: number; endLine: number }) =>
        row.path === 'example.ts' && row.startLine === 1 && row.endLine === 2
    )
  )
  await request(room, ask, 409)
  await restart()
  const recovered = await request(room)
  assert.deepEqual(recovered.messages.at(-1).profile.exploration, audit)
  assert.ok(!JSON.stringify(recovered.messages).includes('1249'))
  assert.equal((await request(`${route}/files`, { ...ask.explore, taskDirectory: true })).workspacePath, root)
  assert.equal(await readFile(source, 'utf8'), 'export const clue = 1249\n// a legitimate test file')
})
test('no stale grant, attachments or regeneration can silently opt in', async (t) => {
  let runs = 0
  const { ask, request, room, route, bind } = await setup(t, async () => {
    runs++
    return read()
  })
  for (const invalid of [
    { explore: true },
    { explore: { binding: 'old' } },
    { batch: randomUUID() },
    { attachments: [] },
    { relay: {} },
    { quote: 'unknown' },
    { cards: true },
  ])
    await request(room, { ...ask, ...invalid }, 403)
  await bind()
  await request(room, ask, 403)
  await request(`${route}/files`, { ...ask.explore, taskDirectory: true }, 409)
  assert.equal(runs, 0)
  const result = await request(room, { ...ask, explore: undefined })
  assert.equal(result.receipts.length, 1)
  assert.ok(!result.messages.at(-1).profile.exploration)
})
test('changing the binding during a call prevents forwarding any source', async (t) => {
  let replace: () => Promise<void>,
    calls = 0
  const { bind, request, room, ask } = await setup(t, async () => {
    calls++
    await replace()
    return read()
  })
  replace = bind
  const result = await request(room, ask)
  assert.equal(calls, 1)
  assert.equal(result.messages.at(-1).kind, 'notice')
  assert.equal(result.messages.at(-1).profile.exploration.steps, 0)
})
test('an unmetered model response never has its file request honored', async (t) => {
  const { request, room, ask } = await setup(t, async () => ({ ...read(), usage: undefined }))
  const result = await request(room, ask)
  assert.equal(result.receipts.length, 1)
  assert.equal(result.receipts[0].phase, 'pending_usage')
  assert.equal(result.messages.at(-1).profile.exploration.bytes, 0)
})
test('even a model repeatedly asking to list gets eight reads and no tenth call', async (t) => {
  const { request, room, ask } = await setup(t, async () => call('project_list', {}))
  const result = await request(room, ask)
  assert.equal(result.receipts.length, 9)
  assert.equal(result.messages.at(-1).kind, 'notice')
  assert.equal(result.messages.at(-1).profile.exploration.steps, 8)
})
test('ambiguous tool requests never grant access', () => {
  const duplicate = read()
  duplicate.toolCalls.push(...read().toolCalls)
  for (const result of [
    duplicate,
    ok('{"tool":"answer","tool":"project_read"}'),
    call('shell', {}),
    ok('{"tool":"project_list","command":"test"}'),
  ])
    assert.throws(() => projectDecision(result))
})

test('revocation closes a pending dispatch and prevents a late answer from being published', async (t) => {
  let replace: () => Promise<void>,
    count = 0
  const { bind, request, room, ask } = await setup(
    t,
    async ({ bindAccount, signal }: { bindAccount: () => unknown; signal: AbortSignal }) => {
      if (!count++) return read()
      await replace()
      assert.ok(signal.aborted)
      assert.equal(bindAccount(), false)
      return ok('late answer')
    }
  )
  replace = bind
  const result = await request(room, ask)
  assert.equal(count, 2)
  assert.equal(result.messages.at(-1).kind, 'notice')
  assert.ok(!result.messages.some((message: { text: string }) => message.text.includes('late answer')))
  assert.equal(result.receipts.length, 2)
  assert.ok(result.receipts.every((item: { phase: string }) => item.phase === 'usage_recorded'))
})
test('read steps have independent timing within the one consultation deadline', () => {
  let now = 0,
    expire = () => {},
    schedules = 0
  const deadline = consultationDeadline(new AbortController().signal, {
    now: () => now,
    schedule: (fn) => {
      assert(typeof fn === 'function')
      expire = () => fn()
      schedules++
      return () => {}
    },
  })
  const first = deadline.startStep()
  now = 40
  deadline.progress('result')
  assert.equal(first().resultMs, 40)
  const second = deadline.startStep()
  now = 48
  deadline.progress('output')
  now = 52
  deadline.progress('result')
  assert.equal(second().firstOutputMs, 8)
  assert.equal(second().resultMs, 12)
  assert.equal(schedules, 1)
  now = consultationLimitMs
  expire()
  assert.ok(deadline.signal.aborted)
  deadline.dispose()
})
