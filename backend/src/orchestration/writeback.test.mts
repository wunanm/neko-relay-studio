import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { storedText } from '../required.mts'
import { createOrchestrationApi } from './api.mts'
import { expandDirectories, verifyDirectories } from './directoryOps.mts'
import { waitFor } from './fixture.mts'
import { unpackTask } from './taskStorage.mts'

const dirOps = [{ from: 'src/old', to: 'src/next' }]
const plan = {
  engineering: true,
  native: true,
  directoryOps: dirOps,
  files: ['main.mjs'],
  test: 'logic.test.mjs',
}
const template = 'export const answer=42;\r\n'
async function prepare(t: import('node:test').TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), 'neko-delivery-')),
    root = path.join(dir, 'site')
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  await mkdir(path.join(root, 'src/old/nested/empty'), { recursive: true })
  for (const [name, text] of Object.entries({
    'src/old/a.mjs': template,
    'src/old/nested/b.mjs': 'export const b=0;\n',
    'main.mjs': "export {answer} from './src/old/a.mjs';",
    'logic.test.mjs':
      "import test from 'node:test';import assert from 'node:assert/strict';import {answer} from './main.mjs';test('answer',()=>assert.equal(answer,42));",
  }))
    await writeFile(path.join(root, name), text)
  return { dir, root }
}

test('directories / exact membership, vacant target, links, aliases and protected descendants', async (t) => {
  const { dir, root } = await prepare(t)
  const { planning, moves } = await expandDirectories(root, plan)
  assert.equal(planning.files.length, 5)
  assert.equal(planning.fileOps.length, 2)
  assert.deepEqual(moves[0].dirs, ['', 'nested', 'nested/empty'])
  for (const to of ['src/OLD', 'src/old/other', 'src', '../unsafe', 'src/.hidden']) {
    await assert.rejects(expandDirectories(root, { ...plan, directoryOps: [{ ...dirOps[0], to }] }))
  }
  await assert.rejects(expandDirectories(root, { ...plan, directoryOps: [...dirOps, ...dirOps] }))
  const extra = path.join(root, 'src/old/extra.mjs')
  await writeFile(extra, '')
  await assert.rejects(verifyDirectories(root, { directoryOps: moves }, {}), { code: 'WORKSPACE_CHANGED' })
  await unlink(extra)
  for (const f of ['.env', 'private.pem', 'test.spec.mjs']) {
    const name = path.join(root, 'src/old', f)
    await writeFile(name, 'protected')
    await assert.rejects(expandDirectories(root, plan))
    await unlink(name)
  }
  const alias = path.join(root, 'src/old/alias')
  await symlink(dir, alias, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(expandDirectories(root, plan))
  await unlink(alias)
  await mkdir(path.join(root, 'src/next'))
  await assert.rejects(expandDirectories(root, plan))
})

const get = (dir: string, table: string) => {
  const db = new DatabaseSync(path.join(dir, 'orchestration.sqlite'), { readOnly: true })
  try {
    return db.prepare(`SELECT * FROM ${table}`).all()
  } finally {
    db.close()
  }
}
const persisted = (dir: string) => {
  const db = new DatabaseSync(path.join(dir, 'orchestration.sqlite'), { readOnly: true })
  try {
    return unpackTask(db, storedText(db.prepare('SELECT body FROM core_tasks').get()?.body)).orchestration
  } finally {
    db.close()
  }
}
const crash = async (dir: string, phase: string, retry = false) => {
  const fixture = fileURLToPath(new URL('writeback.fixture.mts', import.meta.url))
  const r = spawnSync(process.execPath, [fixture, dir, phase, retry ? 'restart' : 'merge'], {
    windowsHide: true,
    timeout: 25000,
    encoding: 'utf8',
  })
  assert(
    r.signal === 'SIGKILL' || (process.platform === 'win32' && r.status !== 0),
    r.stderr + String(r.status)
  )
  assert.equal(JSON.parse(await readFile(path.join(dir, `stop-${phase}.json`), 'utf8')).phase, phase)
}
const external = `// external edit\r\n${template}`
async function setup(t: import('node:test').TestContext, blend = false) {
  const { dir, root } = await prepare(t)
  const { planning } = await expandDirectories(root, plan)
  const api = createOrchestrationApi({
    dataFile: path.join(dir, 'tasks.json'),
    broadcast() {},
    env: {},
    localAgents: [
      {
        agentId: 'only',
        modelId: 'fixture',
        health: { status: 'available' },
        capabilities: { tags: ['text'] },
        async run() {
          return {
            status: 'succeeded',
            summary: JSON.stringify({
              strategy: 'team',
              deliverable: 'project',
              taskType: 'integration',
              difficulty: 'medium',
              why: 'migration',
              acceptance: ['answer'],
              steps: [{ slot: 1, duty: 'developer', files: planning.files, goal: 'move', after: [] }],
            }),
          }
        },
        async runNative({ native }) {
          const { rename } = await import('node:fs/promises')
          native.onThread('thread')
          await rename(
            path.join(native.workspacePath, 'src/old'),
            path.join(native.workspacePath, 'src/next')
          )
          await writeFile(
            path.join(native.workspacePath, 'main.mjs'),
            "export {answer} from './src/next/a.mjs';"
          )
          return { status: 'succeeded', summary: 'moved' }
        },
      },
    ],
  })
  const base = '/api/orchestration/tasks'
  const request = async (url: string, body?: object) => {
    const r = await api.handle(body ? 'POST' : 'GET', url, body && { ...body })
    assert(r.status < 400, String(r.body.error))
    return r.body
  }
  try {
    const { task } = await request(base, {
      workspacePath: root,
      command: 'migrate',
      mode: 'smart',
      title: 'directory',
      idempotencyKey: 'task',
      planning: plan,
      team: { mode: 'fixed', size: 1, parallelism: 1, roles: { only: 'developer' }, alternates: [] },
      selection: { candidates: ['only'] },
      automation: { maxReworks: 1, autoDeliver: false },
      budgets: { maxCalls: 6 },
    })
    assert(task && typeof task === 'object' && 'id' in task && typeof task.id === 'string')
    const route = `${base}/${task.id}`
    const p = await waitFor(request, route, 'awaiting_approval', 12000)
    assert.deepEqual(p.orchestration.project.directoryOps[0].files, ['a.mjs', 'nested/b.mjs'])
    await api.desktopProject({
      id: task.id,
      action: 'approval',
      body: {
        gate: 'plan',
        idempotencyKey: 'plan',
        decision: 'approve',
        planHash: p.orchestration.planHash,
        planVersion: 1,
        expectedUpdatedAt: p.updatedAt,
        confirmFileOps: true,
      },
    })
    const c = await waitFor(request, route, 'awaiting_merge_approval', 30000)
    await writeFile(path.join(root, 'unrelated.txt'), 'untouched')
    if (blend) await writeFile(path.join(root, 'src/old/a.mjs'), external)
    const preview = blend
      ? await api.desktopProject({
          action: 'writebackPreview',
          id: task.id,
          body: { expectedUpdatedAt: c.updatedAt, subjectHash: c.orchestration.subjectHash },
        })
      : undefined
    if (blend) assert(preview?.review)
    const command = {
      id: task.id,
      action: 'approval',
      body: {
        gate: 'merge',
        idempotencyKey: 'commit',
        ...(blend && { reviewedWriteback: preview.review }),
        decision: 'approve',
        subjectHash: c.orchestration.subjectHash,
        expectedUpdatedAt: c.updatedAt,
        confirmFileOps: true,
      },
    }
    await writeFile(path.join(dir, 'merge.json'), JSON.stringify(command))
    return { dir, root, command, route, calls: c.orchestration.invocations.map((c: { id: string }) => c.id) }
  } finally {
    api.close()
  }
}

for (const phase of ['staged', 'installed', 'recorded', 'verified', 'committed'])
  test(`writeback / real shutdown at ${phase} and exact restart`, async (t) => {
    const { dir, root, command, calls } = await setup(t, phase === 'verified')
    await crash(dir, phase)
    if (phase === 'verified') {
      await crash(dir, 'reverted', true)
      await crash(dir, 'restored', true)
      assert.equal(await readFile(path.join(root, 'src/old/a.mjs'), 'utf8'), external)
    }
    const api = createOrchestrationApi({ dataFile: path.join(dir, 'tasks.json'), broadcast() {}, env: {} })
    try {
      await api.start()
      assert.equal(get(dir, 'core_writebacks').length, 0)
      const s = persisted(dir)
      assert.equal(s.status, 'completed')
      assert.equal(
        s.decisions.filter((r: { kind: string }) => r.kind === 'writebackRecovery').length,
        phase === 'committed' ? 0 : 1
      )
      const replay = await api.desktopProject(command)
      assert.deepEqual(
        replay.task.orchestration.invocations.map((c: { id: string }) => c.id),
        calls
      )
      assert.equal(s.approvals.filter((a: { gate: string }) => a.gate === 'merge').length, 1)
      assert.equal(get(dir, 'core_ledger').length, calls.length)
      assert.equal(
        await readFile(path.join(root, 'src/next/a.mjs'), 'utf8'),
        phase === 'verified' ? external : template
      )
      assert.equal(await readFile(path.join(root, 'unrelated.txt'), 'utf8'), 'untouched')
      assert((await lstat(path.join(root, 'src/next/nested/empty'))).isDirectory())
      await assert.rejects(lstat(path.join(root, 'src/old')), { code: 'ENOENT' })
      assert(!(await readdir(root, { recursive: true })).some((p) => p.includes('.neko-stage-')))
    } finally {
      api.close()
    }
  })

test('writeback / external edit after host loss remains untouched, evidence retained and other tasks accessible', async (t) => {
  const { dir, root, route, command } = await setup(t)
  await crash(dir, 'verified')
  const target = path.join(root, 'main.mjs')
  await writeFile(target, 'outside')
  const api = createOrchestrationApi({ dataFile: path.join(dir, 'tasks.json'), broadcast() {}, env: {} })
  try {
    await api.start()
    assert.equal(get(dir, 'core_writebacks').length, 1)
    const r = await api.handle('GET', route)
    assert(
      r.body.task &&
        typeof r.body.task === 'object' &&
        'writebackIssue' in r.body.task &&
        r.body.task.writebackIssue
    )
    await assert.rejects(api.desktopProject(command), { code: 'WRITEBACK_PENDING' })
    assert.equal(await readFile(target, 'utf8'), 'outside')
  } finally {
    api.close()
  }
})

test('writeback / a failed approval reverts native files and nested empty folders without recording delivery', async (t) => {
  const { dir, root, command, calls } = await setup(t)
  const dataFile = path.join(dir, 'tasks.json')
  const api = createOrchestrationApi({
    dataFile,
    broadcast() {},
    env: {},
    onWriteback(e) {
      if (e.phase === 'verified') throw Error('reject just before database commit')
    },
  })
  try {
    await assert.rejects(api.desktopProject(command), /reject just before/)
    assert.equal(get(dir, 'core_writebacks').length, 0)
    const s = persisted(dir)
    assert.equal(s.status, 'awaiting_merge_approval')
    assert.equal(await readFile(path.join(root, 'src/old/a.mjs'), 'utf8'), template)
    assert((await lstat(path.join(root, 'src/old/nested/empty'))).isDirectory())
    await assert.rejects(lstat(path.join(root, 'src/next')), { code: 'ENOENT' })
    assert.match(await readFile(path.join(root, 'main.mjs'), 'utf8'), /old/)
  } finally {
    api.close()
  }
  const fresh = createOrchestrationApi({ dataFile, broadcast() {}, env: {} })
  try {
    const { task } = await fresh.desktopProject(command)
    assert.equal(task.orchestration.status, 'completed')
    assert.deepEqual(
      task.orchestration.invocations.map((c: { id: string }) => c.id),
      calls
    )
  } finally {
    fresh.close()
  }
})

test('writeback / an active owner and overlapping roots cannot be taken over, unrelated roots proceed', async (t) => {
  const { dir, root, command } = await setup(t)
  const { createApiStore } = await import('./apiStore.mts')
  const db = createApiStore(path.join(dir, 'orchestration.sqlite'))
  await db.open()
  const row = {
    id: command.id,
    input: command.body,
    actor: 'desktop',
    token: 'held',
    pid: process.pid,
    physical: root,
    key: 'key',
  }
  try {
    db.beginWrite(row)
    const rival = createOrchestrationApi({ dataFile: path.join(dir, 'tasks.json'), env: {}, broadcast() {} })
    try {
      await rival.start()
      await assert.rejects(rival.desktopProject(command), { code: 'WRITEBACK_PENDING' })
      assert.equal(db.pendingWrites()[0].token, row.token)
    } finally {
      rival.close()
    }
    const task = structuredClone(db.read(command.id))
    assert(task)
    task.id += '-peer'
    db.commit(null, null, () => {
      task.orchestration.invocations = []
      return task
    })
    for (const physical of [root, path.join(root, 'src'), dir]) {
      assert.throws(() => db.beginWrite({ ...row, id: task.id, token: 'other', physical, key: 'other' }), {
        code: 'WRITEBACK_PENDING',
      })
    }
    const peer = { ...row, id: task.id, token: 'other', physical: `${root}-sibling`, key: 'other' }
    db.beginWrite(peer)
    assert.equal(db.pendingWrites().length, 2)
    db.dropWrite(peer)
    db.dropWrite(row)
  } finally {
    db.close()
  }
})
