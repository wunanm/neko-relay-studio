import { required } from './required.mts'
import { tcpPort } from './tcpPort.mts'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { mkdtemp, writeFile, mkdir, rm, symlink } from 'node:fs/promises'
import { createRelayServer } from './server.mts'
import { saveImage, decodeImage, references, imagePaths } from './media.mts'
const root = await mkdtemp(path.join(os.tmpdir(), 'neko-media-'))
const ws = path.join(root, 'sample')
const task = {
  id: 't1',
  command: 'test',
  title: 'test',
  stage: 'APPROVED',
  timeline: [],
  artifacts: [],
  reviewChecklist: [],
  workspacePath: ws,
}
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='
const dataFile = path.join(root, 'tasks.json')
let server: Awaited<ReturnType<typeof createRelayServer>> | undefined
try {
  await mkdir(ws)
  await writeFile(dataFile, JSON.stringify([task]))
  await writeFile(path.join(ws, '页面.ts'), '内容'.repeat(10000))
  const excerpt = await references(task, ['页面.ts', '页面.ts'])
  assert.ok(Buffer.byteLength(excerpt) <= 32768 && excerpt.includes('仅展示开头'))
  await assert.rejects(references(task, ['../x']))
  await assert.rejects(references(task, ['.env']))
  assert.throws(() => decodeImage('eA=='))
  assert.throws(() => decodeImage('a'.repeat(12 * 1024 * 1024)))
  await mkdir(path.join(ws, '.relay'))
  await symlink(root, path.join(ws, '.relay', 'attachments'), 'junction')
  await assert.rejects(saveImage(task, decodeImage(png)), /符号链接|联接/)
  await rm(path.join(ws, '.relay', 'attachments'), { recursive: true })
  server = await createRelayServer({
    port: 0,
    projectRoot: root,
    dataFile,
    env: {},
    orchestration: {
      localAgents: [
        {
          agentId: 'local-text',
          providerId: 'local',
          modelId: 'demo',
          health: { status: 'available' },
          capabilities: { tags: ['text'], inputTypes: ['image'] },
          async run(req) {
            assert.equal(required(req.images, 'req.images').length, 1)
            assert.ok(!required(req.images, 'req.images')[0].startsWith(ws))
            assert.match(req.prompt, /页面.ts/)
            return { status: 'succeeded', summary: 'ok', usage: { input: 2, output: 1 } }
          },
        },
        {
          agentId: 'dsh',
          modelId: 'dsh',
          capabilities: { tags: ['text'] },
        },
      ],
    },
  })
  async function post(route: string, body: unknown, status = 200) {
    assert(server)
    const r = await fetch(`http://127.0.0.1:${tcpPort(server)}/api/${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const v = await r.json()
    assert.equal(r.status, status, JSON.stringify(v).slice(0, 200))
    return v
  }
  const {
    task: { id: taskId },
  } = await post(
    'orchestration/tasks',
    {
      mode: 'single',
      singleAgent: 'local-text',
      idempotencyKey: 'test',
      title: 'test',
      command: 'test',
      workspacePath: ws,
    },
    201
  )
  const { id } = await post(`tasks/${taskId}/attachments`, { data: png }, 201)
  assert.equal((await post(`tasks/${taskId}/attachments`, { data: png }, 201)).id, id)
  await post(`tasks/${taskId}/attachments`, { data: 'abcd' }, 415)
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
  const send = (target: string, status: number, filename = '图.png') =>
    post(
      `${index}/${taskId}/room`,
      {
        message: 'check',
        key: randomUUID(),
        target,
        taskId,
        optionKey: members.find((m: { id: string }) => m.id === target).key,
        revision: channel.revision,
        attachments: [
          { name: filename, image: png },
          { name: '页面.ts', text: '内容' },
        ],
      },
      status
    )
  assert.equal((await send('local-text', 200)).messages.at(-1).text, 'ok')
  await send('dsh', 400)
  await send('local-text', 400, '../x')
  const files = await imagePaths({ ...task, id: taskId }, [id])
  assert.ok(files[0].startsWith(path.join(ws, '.relay', 'attachments')))
  await assert.rejects(imagePaths({ ...task, id: taskId }, ['../x']))
  await assert.rejects(imagePaths({ ...task, id: 't2' }, [id]))
  const list = await post('workspace/tree', { workspacePath: ws })
  assert.deepEqual(
    list.tree.map((x: { name: string }) => x.name),
    ['页面.ts']
  )
  console.log(
    'PASS attachment boundary, junction, validation, task isolation, UTF-8 budget, model dispatch and workspace lookup'
  )
} finally {
  await server?.shutdown()
  await rm(root, { recursive: true, force: true })
}
