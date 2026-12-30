import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileTypes, trainDecision } from '../../scripts/experiments/decisionNetwork.mts'
import { writeWorkspaceText } from '../handoffBuilder.mts'
import { required } from '../required.mts'
import { childEnv, gitArgs, localWorkspace, redact } from '../runtimeSafety.mts'
import { createRelayServer } from '../server.mts'
import { tcpPort } from '../tcpPort.mts'
import { createApiStore } from './apiStore.mts'
import { testCandidate } from './project.mts'
import { installSemanticMemory } from './semanticMemory.mts'
import { stateFixture, taskFixture } from './sparseFixture.mts'

async function scratch(t: import('node:test').TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), 'neko-safe-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }))
  return dir
}

test('desktop session, dev origin and empty profile persistence', async (t) => {
  const root = await scratch(t),
    sessionToken = randomBytes(32).toString('hex')
  const dataFile = path.join(root, 'data', 'tasks.json')
  const server = await createRelayServer({
    port: 0,
    dataFile,
    env: { NEKO_DEV_CORS: '1' },
    seedDemo: false,
    sessionToken,
    projectRoot: root,
  })
  try {
    const base = `http://127.0.0.1:${tcpPort(server)}`

    const headers: Record<string, string> = {
      'X-Neko-Session': sessionToken,
      'Content-Type': 'application/json',
    }
    assert.equal((await fetch(`${base}/api/health`)).status, 401)
    const health = await fetch(`${base}/api/health`, { headers })
    assert.equal(health.status, 200)
    assert.equal(health.headers.get('x-frame-options'), 'DENY')
    assert.equal(
      (await fetch(`${base}/api/health`, { headers: { ...headers, Origin: 'http://localhost:5173' } }))
        .status,
      403
    )
    const route = '/api/tasks/missing/neko-complete'
    const callback = {
      'X-Neko-Callback': createHmac('sha256', sessionToken).update(`POST ${route}`).digest('hex'),
      'Content-Type': 'application/json',
    }
    const send = (url: string, body: unknown, h = headers) =>
      fetch(base + url, { method: 'POST', headers: h, body: JSON.stringify(body) })
    assert.equal((await send(route, {}, callback)).status, 401)
    assert.equal((await send('/api/tasks', {}, callback)).status, 401)
    assert.equal((await send('/api/tasks', {}, { ...headers, 'Content-Type': 'text/plain' })).status, 415)
    assert.equal(
      (await send('/api/mcp', { op: 'add', url: 'http://127.0.0.1:9876/mcp', name: 'test' })).status,
      200
    )
    await assert.rejects(readFile(`${dataFile}.mcp.json`), { code: 'ENOENT' })
    const settings = new DatabaseSync(path.join(path.dirname(dataFile), 'local-settings.sqlite'), {
      readOnly: true,
    })
    try {
      assert.equal(
        required(
          settings
            .prepare(
              "SELECT json_array_length(body,'$.servers') AS count FROM local_settings WHERE profile=? AND kind=?"
            )
            .get('tasks.json', 'mcp'),
          'get'
        ).count,
        1
      )
    } finally {
      settings.close()
    }
    assert.equal(
      (
        await send('/api/skills', {
          op: 'import',
          source: '---\nname: Writing\ndescription: Try\n---\nWrite simply.',
          scope: 'global',
          models: ['claude'],
        })
      ).status,
      200
    )
    assert.equal((await send('/api/extensions', { op: 'enable', id: 'task-overview' })).status, 200)
  } finally {
    await server.shutdown()
  }
})

test('workspace boundaries, internal handoff and child process policy', async (t) => {
  const root = await scratch(t)
  for (const file of [
    '.git/config',
    'src/.GIT/hooks/test',
    '.relay/NEKO_BRIEF.md',
    '.vscode/tasks.json',
    '.env',
    '.ssh/id_rsa',
  ])
    await assert.rejects(writeWorkspaceText(root, file, 'ignored'), { status: 403 })
  await writeWorkspaceText(root, 'src/one & two.md', 'ok')
  for (const file of ['NEKO_BRIEF.md', 'team-draft.txt', 'check-123456789012.js']) {
    await assert.rejects(writeWorkspaceText(root, `.relay/${file}`, 'retired', { internal: true }), {
      status: 403,
    })
    await assert.rejects(readFile(path.join(root, '.relay', file)), { code: 'ENOENT' })
  }
  assert.equal(localWorkspace('\\\\server\\share'), false)
  assert.equal(childEnv().BAILIAN_API_KEY, undefined)
  assert.ok(gitArgs(['status']).includes('core.fsmonitor=false'))
  assert.doesNotMatch(redact('Bearer abc.def.123 github_pat_abcdefghijklmnop'), /abc|github/)
})

test('list uses literal keys and failed derived indexing cannot lose a task', async (t) => {
  const file = path.join(await scratch(t), 'data.sqlite')
  const store = createApiStore(file)
  await store.open()
  for (const id of ['foo.bar', 'step-1', 'step[1]', 'task"part']) {
    const state = {
      status: 'planning',
      invocations: [],
      attempts: [],
      plan: { nodes: [{ id }, { id: 'end.1' }] },
      assignments: { [id]: 'writer' },
      handoffs: { 'end.1': { to: 'reviewer' } },
    }
    store.commit(null, null, () => taskFixture({ id, orchestration: state }))
  }
  for (const row of store.list()) {
    assert('author' in row && 'reviewer' in row)
    assert.equal(row.author, 'writer')
    assert.equal(row.reviewer, 'reviewer')
  }
  assert(store.experience)
  store.experience.index = () => {
    throw Error('test index failure')
  }
  const task = store.read('step-1')
  assert(task)
  task.orchestration.status = 'failed'
  store.commit('once', 'same', () => task)
  assert.equal(store.read(task.id)?.orchestration.status, 'failed')
  await store.close()
  await store.open()
  try {
    assert.equal(store.commit('once', 'same', () => assert.fail()).replay, true)
  } finally {
    await store.close()
  }
})

test('constant features do not beat a smoothed success rate', () => {
  const data = Array.from({ length: 24 }, (_, i) => [
    {
      features: ['developer', 'frontend', 'fix', 'low', 'web'],
      target: [0, 1, 18].includes(i) ? 0 : 1,
      reworks: 0,
    },
  ])
  const { stats } = trainDecision(data)
  assert.equal(stats.status, 'shadow')
  assert.ok('baseline' in stats && Math.abs(stats.baseline - 0.140625) < 1e-8)
  assert.deepEqual(fileTypes(['Makefile', 'go', 'a.TS', 'a.ts']), ['ts'])
})

test('semantic retry reuses committed batches after an interrupted batch', async () => {
  const db = new DatabaseSync(':memory:')
  const sizes: unknown[] = []
  const model = installSemanticMemory(db, {
    async encode(texts) {
      sizes.push(texts.length)
      if (sizes.length === 2) return null
      return texts.map(() => {
        const v = new Float32Array(512)
        v[0] = 1
        return v
      })
    },
    async close() {},
  })
  const book = { notes: Array.from({ length: 10 }, (_, i) => ({ id: String(i), text: `n${i}` })) }
  const run = () => model.search('demo', book, 'query', async () => true)
  try {
    assert.equal((await run()).status, 'unavailable')
    const reused = await run()
    assert.ok('reused' in reused)
    assert.equal(reused.reused, 8)
    assert.deepEqual(sizes, [8, 2, 2, 2])
  } finally {
    await model.close()
    db.close()
  }
})

test('native snapshot runner blocks ordinary network APIs', async () => {
  const file = 'offline.test.mjs'
  const source =
    "import test from 'node:test';import assert from 'node:assert/strict';test('offline',async()=>{assert.throws(()=>fetch(),{code:'NETWORK_BLOCKED'});await assert.rejects(import('node:http'),{code:'NETWORK_BLOCKED'})})"
  const { result } = await testCandidate(
    stateFixture({
      policy: {},
      project: { files: [], test: file, baseline: { [file]: 'snapshot' }, source: { [file]: source } },
      documents: {},
    })
  )
  assert(result && typeof result === 'object' && 'status' in result)
  assert.equal(result.status, 'passed', 'detail' in result ? String(result.detail) : undefined)
})

test('写回所有权与进程号解耦，存活的持有者禁止接管，已关闭实例可以恢复', async (t) => {
  const { ownership } = await import('./ownership.mts')
  const file = path.join(await scratch(t), 'db')
  const a = ownership(file, DatabaseSync),
    b = ownership(file, DatabaseSync)
  try {
    const token = a.acquire()
    assert.equal(b.active(process.pid, token), true)
    a.close()
    assert.equal(b.active(process.pid, token), false)
    assert.equal(b.active(process.pid, undefined), true)
  } finally {
    a.close()
    b.close()
  }
})

test('旧版归档只提供快照，读取与修改副本都不会覆盖磁盘或其他实例', async (t) => {
  const { readTaskArchive } = await import('../legacy/archiveReader.mts')
  const { archiveFixture } = await import('../archiveFixture.mts')
  const root = await scratch(t)
  const dataFile = path.join(root, 'tasks.json')
  const empty = await readTaskArchive(dataFile)
  assert.deepEqual(empty.list(), [])
  await assert.rejects(readFile(dataFile), { code: 'ENOENT' })
  const task = archiveFixture(root)
  const source = JSON.stringify([task])
  await writeFile(dataFile, source)
  const [first, second] = await Promise.all([readTaskArchive(dataFile), readTaskArchive(dataFile)])
  for (const archive of [first, second]) {
    assert.equal('insert' in archive, false)
    assert.equal('update' in archive, false)
    archive.get(task.id).stage = 'FAILED'
    const first = archive.list()[0]
    assert('timeline' in first && Array.isArray(first.timeline))
    first.timeline.length = 0
    const copy = archive.get(task.id)
    assert('timeline' in copy)
    assert.deepEqual(copy.timeline, task.timeline)
    assert.equal(archive.get(task.id).stage, task.stage)
  }
  assert.deepEqual(empty.list(), [])
  assert.equal(await readFile(dataFile, 'utf8'), source)
})

test('四类配置均可独立创建空资料目录，冷启动仍可读取', async (t) => {
  const root = await scratch(t)
  for (const [kind, body] of Object.entries({
    mcp: { op: 'add', url: 'http://127.0.0.1:9876/mcp', name: 'initial' },
    skills: {
      op: 'import',
      source: '---\nname: Writing\ndescription: Try\n---\nWrite simply.',
      scope: 'global',
      models: ['claude'],
    },
    extensions: { op: 'enable', id: 'task-overview' },
    ecosystem: { op: 'program', name: 'initial', version: '1.0.0', args: [] },
  })) {
    const start = () =>
      createRelayServer({
        port: 0,
        projectRoot: root,
        env: {},
        seedDemo: false,
        dataFile: path.join(root, kind, 'data', 'tasks.json'),
        orchestration: { pickAcp: async () => process.execPath },
      })
    let server = await start()
    const request = async (input?: { op: string }) => {
      const res = await fetch(
        `http://127.0.0.1:${tcpPort(server)}/api/${kind}`,
        input && {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(input),
        }
      )
      assert.equal(res.status, 200, kind)
      return res.json()
    }
    try {
      if (kind === 'ecosystem') {
        const { preview } = await required(server.desktopExtensions, 'server.desktopExtensions')(body)
        await required(
          server.desktopExtensions,
          'server.desktopExtensions'
        )({ op: 'install', token: required(preview, 'preview').token, confirm: true })
      } else await request(body)
      await server.shutdown()
      server = await start()
      if (kind === 'ecosystem') {
        const { items } = await required(server.desktopExtensions, 'server.desktopExtensions')({ op: 'list' })
        assert.equal(items.length, 1)
      } else if (kind === 'extensions') {
        assert.equal(
          (await request(undefined)).find((e: { id: string }) => e.id === 'task-overview').enabled,
          true
        )
      } else {
        const rows = await request({ op: 'list' })
        assert.match(JSON.stringify(rows), kind === 'mcp' ? /initial/ : /Writing/)
      }
    } finally {
      await server.shutdown()
    }
  }
})
