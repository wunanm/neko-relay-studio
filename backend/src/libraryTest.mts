import { required } from './required.mts'
import { randomUUID } from 'node:crypto'
import { tcpPort } from './tcpPort.mts'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { rankSources } from './rankSources.mts'
const paths = Object.freeze(['a.ts', 'README.md', '项目/订单.ts', 'a.ts', 'main.js', 'package.json', 'b.ts'])
assert.deepEqual(rankSources(paths, ''), [
  'README.md',
  'main.js',
  'package.json',
  'a.ts',
  '项目/订单.ts',
  'b.ts',
])
assert.deepEqual(rankSources(paths, '请看项目\\订单.ts', 1.8), ['项目/订单.ts'])
assert.equal(rankSources(paths, '', null).length, 6)
assert.deepEqual(rankSources(paths, '', -3), [])
assert.equal(
  rankSources(
    Array.from({ length: 110 }, (_, i) => String(i)),
    '',
    101
  ).length,
  100
)
const workspace = await mkdtemp(path.join(os.tmpdir(), 'neko-lib-'))
process.env.NEKO_LIBRARY = path.join(workspace, 'lib')
const { createRelayServer } = await import('./server.mts')
const dataFile = path.join(workspace, 'tasks.json')
const task = {
  id: 't1',
  command: 'test',
  title: 'test',
  stage: 'APPROVED',
  timeline: [],
  artifacts: [],
  reviewChecklist: [],
  workspacePath: workspace,
}
await writeFile(dataFile, JSON.stringify([task]))
let calls = 0
const server = await createRelayServer({
  projectRoot: workspace,
  dataFile,
  port: 0,
  env: {},
  orchestration: {
    localAgents: [
      {
        agentId: 'local-text',
        providerId: 'local',
        modelId: 'gpt-6.3-astra',
        async run(req) {
          if (!calls) assert.match(req.prompt, /资料 测试.md/)
          else assert.doesNotMatch(req.prompt, /资料 测试.md/)
          assert.match(req.prompt, /BLUE35/)
          const permissions = required(req.effectivePermissions, 'req.effectivePermissions')
          assert('toolClasses' in permissions)
          assert.deepEqual(permissions.toolClasses, [])
          calls++
          return { status: 'succeeded', summary: 'ok', usage: { input: 9, output: 3 } }
        },
        health: { status: 'available' },
        capabilities: { tags: ['text'] },
      },
    ],
  },
})
try {
  async function post(route: string, body: string | object, status = 200, binary = false) {
    const r = await fetch(`http://127.0.0.1:${tcpPort(server)}/api/${route}`, {
      method: 'POST',
      headers: { 'Content-Type': binary ? 'application/octet-stream' : 'application/json' },
      body:
        binary && Buffer.isBuffer(body)
          ? new Uint8Array(body)
          : binary && typeof body === 'string'
            ? body
            : JSON.stringify(body),
    })
    const v = await r.json()
    assert.equal(r.status, status, JSON.stringify(v).slice(0, 240))
    return v
  }
  const {
    task: { id: taskId, updatedAt: contextAt },
  } = await post(
    'orchestration/tasks',
    {
      mode: 'single',
      singleAgent: 'local-text',
      idempotencyKey: 'test',
      title: 'test',
      command: 'test',
      workspacePath: workspace,
    },
    201
  )
  const upload = (name: string, bytes: string | Buffer, status = 201, extra = {}) =>
    post(
      `library?options=${encodeURIComponent(JSON.stringify({ workspace, name, ...extra }))}`,
      bytes,
      status,
      true
    )
  const { id } = await upload('测试.md', `${'a'.repeat(150000)} BLUE35`)
  const manage = (op: string, fields = {}, status?: number) =>
    post('library', { id, workspace, taskId, op, models: [], ...fields }, status)
  const index = 'orchestration/channels'
  const { people } = await (await fetch(`http://127.0.0.1:${tcpPort(server)}/api/${index}`)).json()
  const members = people.map((person: { id: string; defaultKey: unknown }) => ({
    id: person.id,
    key: person.defaultKey,
  }))
  const { channel } = await post(index, {
    action: 'edit',
    kind: 'group',
    id: taskId,
    title: 'test',
    revision: 1,
    members,
  })
  const fields = {
    message: 'BLUE35',
    target: members[0].id,
    optionKey: members[0].key,
    revision: channel.revision,
    taskId,
    contextAt,
    context: false,
    libraryIds: [id],
  }
  const send = (status: number, patch = {}) =>
    post(`${index}/${taskId}/room`, { key: randomUUID(), ...fields, ...patch }, status)
  await post(`tasks/${taskId}/chat`, { message: 'BLUE35', libraryIds: [id] }, 410)
  await send(409, { contextAt: 'stale' })
  await send(403, { taskId: 'other' })
  for (const patch of [
    { groupHistory: true },
    { attachments: [] },
    { relay: {} },
    { batch: randomUUID() },
    { explore: {} },
    { libraryIds: [id, id] },
  ])
    await send(400, patch)
  assert.equal(calls, 0)
  await manage('inspect', { workspace: path.join(workspace, 'other') }, 404)
  await manage('update', { scope: 'local' })
  await send(403)
  await manage('update', { scope: 'project', models: ['dsh'] })
  await send(403)
  await manage('update', { scope: 'session', taskId: 't2' })
  await send(403)
  assert.equal((await manage('list')).length, 0)
  await manage('inspect', {}, 403)
  await manage('delete', {}, 403)
  await manage('update', { taskId: 't2', scope: 'project' })
  const result = await send(200)
  assert.equal(result.messages.at(-1).text, 'ok')
  assert.equal(result.receipts[0].phase, 'usage_recorded')
  assert.equal(result.receipts[0].history, 0)
  assert.doesNotMatch(JSON.stringify(result.messages), /a{100}/)
  const ask = result.messages.find((message: { kind: string }) => message.kind === 'ask')
  assert.equal(ask.profile.libraryCount, 1)
  const retry = await send(409, {
    taskId: undefined,
    contextAt: undefined,
    libraryIds: undefined,
    regenerate: ask.id,
    message: ask.text,
  })
  assert.match(retry.error, /重新选择资料/)
  assert.equal(calls, 1)
  const [row] = await manage('list')
  assert.equal(row.uses[0].usage.input, 9)
  assert.ok(row.uses[0].bytes <= 131072)
  await manage('delete')
  await send(404)
  // User-authored text can look exactly like an attachment marker. The saved
  // profile, not the text, determines whether reselection is required.
  const plain = { taskId: undefined, contextAt: undefined, libraryIds: undefined, message: ask.text }
  const original = await send(200, plain)
  const ordinary = original.messages.at(-2)
  assert.equal(ordinary.text, ask.text)
  assert.equal(ordinary.profile?.libraryCount, undefined)
  const replay = await send(200, { ...plain, regenerate: ordinary.id })
  assert.equal(replay.messages.at(-1).text, 'ok')
  assert.equal(calls, 3)
  await upload('proj', '[["../bad.js",3]]\nabc', 422, { folder: true })
  const folder = await upload('proj', '[["src/test.js",3],[".env",4]]\nabc1234', 201, { folder: true })
  assert.deepEqual((await manage('inspect', { id: folder.id })).names, ['src/test.js'])
  for (const name of process.argv.slice(2)) {
    const r = await upload(
      path.basename(name),
      await readFile(name),
      name.includes('bad.zip') || path.basename(name) === 'a.wav' ? 422 : 201,
      { ocr: true, visual: true, scene: true }
    )
    console.log(
      path.basename(name),
      r.entries,
      r.pics?.length,
      (r.id ? (await manage('inspect', { id: r.id })).text : r.error)?.slice(0, 120)
    )
  }
  console.log('PASS library HTTP, scopes, usage, ranking, folder and isolation')
} finally {
  await server.shutdown()
  await rm(workspace, { recursive: true, force: true })
}
