// Each verification starts with a fresh ESM cache. A query on the entry
// module alone does not invalidate its transitive imports across upgrades.
import assert from 'node:assert/strict'
import { sampleProject } from './release-fixture.mts'
import path from 'node:path'
import { mkdir, writeFile, readFile, realpath, lstat } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'
import { verificationRoot } from '../../backend/scripts/verification-temp.mts'

const [directory, operation, version, file] = process.argv.slice(2)
const root = await realpath(directory)
assert.equal(path.dirname(root), await realpath(verificationRoot))
assert.match(path.basename(root), /^(?:win3-(?:fresh|adapter|upgrade)|installed)-[a-z0-9]{6}$/i)
const windows = process.platform === 'win32'
const mac = process.platform === 'darwin'
const install = windows
  ? path.join(root, 'Neko Relay Studio')
  : mac
    ? '/Applications/Neko Relay Studio.app/Contents'
    : '/opt/neko-relay-studio'
const app = path.join(install, mac ? 'Resources/app' : 'resources/app')
const profile = path.join(root, windows ? 'User/AppData/Roaming/Neko Relay Studio' : 'test-profile')
const nativeSite = path.join(root, '试算工具')
const title = '工程联合验收 · 单价'
const json = async (file: string) => JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''))
const load = (name: string) => import(pathToFileURL(path.join(app, 'desktop', name)).href)
assert.equal((await json(path.join(app, 'package.json'))).version, version)
const config = await json(path.join(app, 'desktop/release.json'))
if (operation === 'manifest') {
  const { parseManifest, checkSetup } = await load('updates.mjs')
  const release = parseManifest(await json(`${file}.update.json`), config)
  assert.equal(release.version, version)
  await checkSetup(file, release)
} else if (operation === 'text') {
  assert.ok(windows && path.basename(root).startsWith('win3-upgrade-'))
  await textTask()
} else {
  assert.ok(['candidate', 'deliver'].includes(operation))
  await assert.rejects(lstat(nativeSite), { code: 'ENOENT' })
  await nativeTask(operation === 'deliver')
}

// Exercise the installed application on systems without compilers or Git.
// A second ledger entry makes a stale database after restore detectable.
async function textTask() {
  const { createOrchestrationApi } = await load('../backend/src/orchestration/api.mjs')
  const workspacePath = path.join(root, '离线 验证')
  await mkdir(workspacePath)
  let calls = 0
  const agent = {
    agentId: 'receipt',
    modelId: 'fixture',
    health: { status: 'available' },
    capabilities: { tags: ['text'] },
    async run() {
      calls++
      return { status: 'succeeded', summary: 'OK', usage: { input: 7, output: 1 } }
    },
  }
  const api = createOrchestrationApi({
    localAgents: [agent],
    checks: { delivery: (prompt: string, out: string) => prompt === 'reply OK' && out === 'OK' },
    broadcast() {},
    dataFile: path.join(profile, 'data', 'tasks.json'),
  })
  try {
    const route = '/api/orchestration/tasks'
    const r = await api.handle('POST', route, {
      workspacePath,
      mode: 'single',
      singleAgent: agent.agentId,
      title: '离线验收',
      command: 'reply OK',
      approvalPolicy: { plan: 'auto', merge: 'auto' },
      idempotencyKey: 'installed-text',
    })
    assert.equal(r.status, 201, r.body.error)
    const task = `${route}/${r.body.task.id}`
    for (let i = 0; i < 600; i++) {
      await wait(100)
      const { orchestration: s } = (await api.handle('GET', task)).body.task
      if (s.status === 'completed') {
        assert.equal(calls, 1)
        const { ledger } = (await api.handle('GET', `${task}/ledger`)).body
        assert.equal(ledger.length, 1)
        assert.equal(ledger[0].invocationId, s.invocations[0].id)
        assert.deepEqual([ledger[0].inputTokens, ledger[0].outputTokens], [7, 1])
        console.log('PASS second installed task with a single fixture response')
        return
      }
      if (['blocked', 'failed', 'needs_revision'].includes(s.status))
        throw Error(s.blockedReason ?? s.failureReason ?? s.status)
    }
    throw Error('timeout waiting for text receipt')
  } finally {
    await api.close()
  }
}

async function nativeTask(deliver = false) {
  // Create a normal task with an injected member in the installed backend,
  // then resume through the actual desktop application and its own runtime.
  const { createOrchestrationApi } = await load('../backend/src/orchestration/api.mjs')
  const { files, outputs } = await sampleProject(nativeSite)
  const agent = {
    agentId: 'warehouse',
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
          why: '验证计算结果',
          acceptance: ['按件计算总价'],
          steps: [{ slot: 1, goal: '按件计算', after: [], duty: 'developer', files }],
        }),
      }
    },
    async runNative({ native }: { native: { workspacePath: string; onThread: (id: string) => void } }) {
      native.onThread('fixture')
      for (const [i, file] of files.entries())
        await writeFile(path.join(native.workspacePath, file), outputs[i])
      return { status: 'succeeded', summary: '单价计算完成' }
    },
  }
  await mkdir(path.join(profile, 'data'), { recursive: true })
  const api = createOrchestrationApi({
    localAgents: [agent],
    broadcast() {},
    dataFile: path.join(profile, 'data', 'tasks.json'),
  })
  try {
    const base = '/api/orchestration/tasks'
    const r = await api.handle('POST', base, {
      workspacePath: nativeSite,
      mode: 'smart',
      command: '每件单价为 2，按件数计算总价。',
      title,
      idempotencyKey: 'example',
      planning: {
        engineering: true,
        native: true,
        adapter: 'mixed',
        files,
        targets: [
          { id: 'go', root: 'api' },
          { id: 'rust', root: 'cli' },
        ],
      },
      team: { mode: 'fixed', size: 1, parallelism: 1, roles: { warehouse: 'developer' } },
      selection: { candidates: ['warehouse'] },
      automation: { maxReworks: 1, autoDeliver: false },
      budgets: { maxCalls: 8, maxWallMs: 240000 },
    })
    assert.equal(r.status, 201, r.body.error)
    const id = r.body.task.id
    for (let i = 0; i < 1200; i++) {
      await wait(150)
      const { task: t } = (await api.handle('GET', `${base}/${id}`)).body,
        s = t.orchestration
      if (s.status === 'awaiting_approval')
        await api.desktopProject({
          action: 'approval',
          id,
          body: {
            gate: 'plan',
            decision: 'approve',
            idempotencyKey: 'approve',
            planVersion: 1,
            planHash: s.planHash,
            expectedUpdatedAt: t.updatedAt,
          },
        })
      if (s.status === 'awaiting_merge_approval') {
        assert.equal(s.testResult.passed, 2)
        assert.equal(s.testResult.skipped, 1)
        assert.equal(s.invocations.length, 2)
        if (deliver)
          await api.desktopProject({
            action: 'approval',
            id,
            body: {
              gate: 'merge',
              decision: 'approve',
              idempotencyKey: 'deliver',
              subjectHash: s.subjectHash,
              expectedUpdatedAt: t.updatedAt,
            },
          })
        console.log('PASS packaged Go and Rust, 2 passed and 1 ignored')
        return
      }
      if (['blocked', 'failed', 'needs_revision'].includes(s.status))
        throw Error(s.blockedReason ?? s.failureReason ?? s.testResult?.detail ?? s.status)
    }
    throw Error('timeout waiting for native candidate')
  } finally {
    await api.close()
  }
}
