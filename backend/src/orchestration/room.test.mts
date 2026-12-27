import type { FixtureRequest, JobRecord } from '../contracts.mjs'
const channels = 'orchestration/channels'
async function migrateRoom(request: FixtureRequest, task: JobRecord) {
  const { people } = await request(channels)
  const members = people.map((person: { id: string; defaultKey: unknown }) => ({
    id: person.id,
    key: person.defaultKey,
  }))
  const { channel } = await request(channels, {
    action: 'edit',
    kind: 'group',
    id: task.id,
    title: task.title,
    revision: 1,
    members,
  })
  const room = `${channels}/${task.id}/room`
  const send = (args: { target?: string; [field: string]: unknown }, status = 200) =>
    request(
      room,
      {
        key: randomUUID(),
        revision: channel.revision,
        taskId: task.id,
        optionKey: members.find((seat: { id: string }) => seat.id === args.target)?.key,
        ...args,
      },
      status
    )
  return { room, send, members }
}
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { fixture, tasks, waitFor } from './fixture.mts'

test('room / notes, mentions, thread scope, private boundaries, no replay and restart', async (t) => {
  const calls: string[] = []
  const agents = ['codex', 'local-text'].map((agentId) => ({
    agentId,
    modelId: `${agentId}-1`,
    async run({ prompt }: { prompt: string }) {
      calls.push(prompt)
      return { status: 'succeeded', summary: `answer ${calls.length}`, usage: { input: 23, output: 4 } }
    },
  }))
  const { request, input, restart } = await fixture(t, undefined, { localAgents: agents })
  const { task } = await request(tasks, input, 201)
  const path = `${tasks}/${task.id}`
  const { room, send: post, members } = await migrateRoom(request, task)
  await request(`${path}/room`, { key: randomUUID(), message: 'blocked' }, 410)
  assert.deepEqual((await request(`${path}/room`)).messages, [])
  const root = randomUUID(),
    privateKey = randomUUID()
  await post({ message: 'one secret unrelated note' })
  await post({ message: 'topic one', key: root })
  assert.equal(calls.length, 0)
  const ask = { target: 'codex', modelId: 'codex-1', message: '请解释' }
  const { channel: direct } = await request(channels, {
    action: 'create',
    kind: 'direct',
    title: 'private',
    members: [members.find((seat: { id: string }) => seat.id === 'codex')],
  })
  await request(`${channels}/${direct.id}/room`, {
    ...ask,
    revision: 1,
    optionKey: direct.members[0].key,
    message: 'private text',
    key: privateKey,
  })
  await post({ ...ask, quote: privateKey }, 400)
  await post({ ...ask, peer: 'local-text' }, 400)
  await post({ ...ask, optionKey: 'changed' }, 409)
  await post({ ...ask, context: true, contextAt: 'old' }, 409)
  const key = randomUUID()
  const turn = await post({ ...ask, key, thread: root, context: true, contextAt: task.updatedAt })
  assert.equal(turn.messages.at(-1).sender, 'codex')
  assert.match(calls[1], /topic one/)
  assert.match(calls[1], /检查项目/)
  assert.doesNotMatch(calls[1], /private text|unrelated note/)
  await post({ ...ask, key }, 409)
  const next = await post({
    ...ask,
    target: 'local-text',
    modelId: 'local-text-1',
    thread: root,
    quote: `${key}-reply`,
    handoff: true,
  })
  assert.match(calls[2], /answer 2/)
  assert.doesNotMatch(calls[2], /检查项目|private text|unrelated note/)
  assert.equal(next.messages.at(-2).kind, 'handoff')
  await restart()
  assert.deepEqual(await request(room), { ...next, taskId: null })
  assert.deepEqual((await request(path)).task.orchestration, task.orchestration)
  assert.deepEqual((await request('orchestration/search', { query: 'private text' })).ids, [])
  assert.deepEqual((await request('orchestration/search', { query: 'unrelated note' })).ids, [task.id])
  const { ledger } = await request(`${path}/ledger`)
  assert.equal(ledger.length, 2)
  assert.ok(
    ledger.every(
      (e: { inputTokens: number; outputTokens: number }) => e.inputTokens === 23 && e.outputTokens === 4
    )
  )
  const { usage } = await request('orchestration/budgets')
  assert.equal(usage.day.calls, 3)
  const { task: other } = await request(tasks, { ...input, idempotencyKey: 'other' }, 201)
  await (await migrateRoom(request, other)).send({ ...ask, quote: key, key: randomUUID() }, 400)
  assert.equal(calls.length, 3)
})
test('room / cancel remains visible, no second dispatch on reconnect', async (t) => {
  let ready: (value?: unknown) => void
  const started = new Promise((resolve) => {
    ready = resolve
  })
  const { request, input } = await fixture(t, undefined, {
    localAgents: [
      {
        agentId: 'codex',
        modelId: 'demo',
        run: ({ signal }: { signal: AbortSignal }) =>
          new Promise((resolve) => {
            ready()
            signal.addEventListener('abort', () => resolve({ status: 'unknown' }))
          }),
      },
    ],
  })
  const { task } = await request(tasks, input, 201)
  const { room, send } = await migrateRoom(request, task)
  const key = randomUUID(),
    body = { key, target: 'codex', modelId: 'demo', message: 'test' }
  const running = send(body)
  await started
  assert.equal((await request(room)).active, key)
  await send({ ...body, key: randomUUID() }, 409)
  await request(room, { key, action: 'cancel' })
  assert.equal((await running).messages.at(-1).kind, 'notice')
  await send(body, 409)
  assert.equal((await request(`${tasks}/${task.id}/ledger`)).ledger[0].phase, 'pending_usage')
})
test('room / shutdown cancels active HTTP turns before draining and persists unconfirmed usage once', async (t) => {
  const started = Promise.withResolvers<void>()
  let calls = 0
  let aborted = false
  const { request, input, restart } = await fixture(t, undefined, {
    localAgents: [
      {
        agentId: 'codex',
        modelId: 'demo',
        async run({
          signal,
          bindAccount,
        }: {
          signal: AbortSignal
          bindAccount: (account: object) => boolean
        }) {
          calls++
          started.resolve()
          assert.ok(bindAccount({ accountKey: null }))
          await new Promise<void>((resolve) => {
            // Fail deterministically instead of leaving the suite hung if close waits on this request.
            const guard = setTimeout(resolve, 3000)
            signal.addEventListener(
              'abort',
              () => {
                aborted = true
                clearTimeout(guard)
                setImmediate(resolve)
              },
              { once: true }
            )
          })
          return { status: 'unknown' }
        },
      },
    ],
  })
  const { task } = await request(tasks, input, 201)
  const { room, send } = await migrateRoom(request, task)
  const body = { key: randomUUID(), target: 'codex', modelId: 'demo', message: 'test' }
  const running = send(body)
  await started.promise
  const [reply] = await Promise.all([running, restart()])
  assert.ok(aborted)
  assert.equal(reply.messages.at(-1).kind, 'notice')
  const restored = await request(room)
  assert.equal(restored.messages.at(-1).kind, 'notice')
  const { ledger } = await request(`${tasks}/${task.id}/ledger`)
  assert.equal(ledger.length, 1)
  assert.equal(ledger[0].phase, 'pending_usage')
  assert.equal(ledger[0].inputTokens, null)
  assert.equal(ledger[0].outputTokens, null)
  await send(body, 409)
  assert.equal(calls, 1)
})
test('desktop archive / legacy running records remain byte-identical on launch and rejected edits', async (t) => {
  const { mkdtemp, rm, writeFile, readFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')
  const { createRelayServer } = await import('../server.mts')
  const { tcpPort } = await import('../tcpPort.mts')
  const root = await mkdtemp(path.join(tmpdir(), 'neko-archive-')),
    file = path.join(root, 'tasks.json')
  const original = JSON.stringify([
    {
      id: 'old',
      workspacePath: root,
      command: 'private',
      stage: 'GPT_WORKING',
      codexRunning: true,
      updatedAt: new Date().toISOString(),
      timeline: [],
      artifacts: [],
      reviewChecklist: [],
    },
  ])
  await writeFile(file, original)
  const server = await createRelayServer({
    port: 0,
    dataFile: file,
    projectRoot: root,
    env: {},
    seedDemo: false,
    orchestration: { memberHub: { file: path.join(root, 'members.json'), consume: () => false, bind() {} } },
  })
  t.after(async () => {
    await server.shutdown()
    await rm(root, { recursive: true, force: true })
  })
  const base = `http://127.0.0.1:${tcpPort(server)}/api/tasks`
  assert.equal((await (await fetch(base)).json()).tasks[0].legacyArchive, true)
  for (const [method, suffix] of [
    ['POST', ''],
    ['PATCH', '/old'],
    ['POST', '/old/chat'],
    ['POST', '/old/resume-team'],
  ]) {
    const result = await fetch(base + suffix, {
      method,
      body: '{}',
      headers: { 'Content-Type': 'application/json' },
    })
    assert.equal(result.status, 409)
  }
  assert.equal(await readFile(file, 'utf8'), original)
})

test('consultation / only channels deliver opt-in records to local and compatible members', async (t) => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')
  const { createRelayServer } = await import('../server.mts')
  const { tcpPort } = await import('../tcpPort.mts')
  const root = await mkdtemp(path.join(tmpdir(), 'neko-chat-context-'))
  const seen: unknown[] = []
  const server = await createRelayServer({
    port: 0,
    dataFile: path.join(root, 'tasks.json'),
    projectRoot: root,
    env: {},
    seedDemo: false,
    orchestration: {
      localAgents: ['local-text', 'api-test'].map((agentId) => ({
        agentId,
        providerId: agentId === 'api-test' ? 'compatible' : 'local',
        modelId: 'demo',
        health: { status: 'available' },
        capabilities: { tags: ['text'] },
        async run({ prompt, kind }) {
          if (kind === 'consultation') seen.push(JSON.parse(prompt.split('\n').at(-1) ?? '').context ?? [])
          return { status: 'succeeded', summary: 'ok', usage: { input: 2, output: 1 } }
        },
      })),
    },
  })
  assert.equal('memberChat' in server, false)
  t.after(async () => {
    await server.shutdown()
    await rm(root, { recursive: true, force: true })
  })
  async function request(
    endpoint: string,
    body: unknown | undefined = undefined,
    status = endpoint === tasks ? 201 : 200
  ) {
    const res = await fetch(
      `http://127.0.0.1:${tcpPort(server)}/api/${endpoint}`,
      body
        ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
        : {}
    )
    const data = await res.json()
    assert.equal(res.status, status, JSON.stringify(data))
    return data
  }
  const { task } = await request(tasks, {
    workspacePath: root,
    idempotencyKey: 'new',
    command: 'context sample',
    title: 'test',
    mode: 'single',
    singleAgent: 'local-text',
    approvalPolicy: { plan: 'auto' },
  })
  const route = `${tasks}/${task.id}`
  const ready = await waitFor(request, route, 'awaiting_merge_approval')
  assert.equal(ready.collaborationRecords.length, 1)
  const { send } = await migrateRoom(request, task)
  for (const context of [false, true]) {
    const args = { context, contextAt: ready.updatedAt, message: 'check', history: [] }
    await request(`tasks/${task.id}/chat`, { ...args, model: 'dsh', clientStreamId: randomUUID() }, 410)
    await send({ ...args, target: 'api-test', key: randomUUID() })
    await send({ ...args, target: 'local-text', modelId: 'demo', key: randomUUID() })
    await send({ ...args, target: 'local-text', modelId: 'demo', key: randomUUID(), incremental: true })
    for (const value of seen.slice(-3))
      assert.deepEqual(value, context ? [task.command, ...ready.collaborationRecords] : [])
  }
  assert.equal(seen.length, 6)
  assert.equal(
    (await request(`${route}/ledger`)).ledger.filter((e: { kind: string }) => e.kind === 'consultation')
      .length,
    6
  )
  assert.deepEqual((await request(route)).task.orchestration, ready.orchestration)
})
