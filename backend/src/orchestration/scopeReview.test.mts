import type { StepSpec, JobRecord } from '../contracts.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile, rename, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fixture, tasks, waitFor } from './fixture.mts'

for (const decision of ['accept', 'discard', 'return', 'risk'])
  test(`scope / ${decision} on an immutable checkpoint, original tests and manual approval`, async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), 'neko scope-'))
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }))
    const suite =
      (decision === 'risk'
        ? "import {existsSync} from 'node:fs';if(['package.json','package-lock.json','extras.test.mjs'].some(f=>existsSync(f)))throw Error('supplements leaked into acceptance');"
        : '') +
      "import test from 'node:test';import assert from 'node:assert/strict';import {n} from './index.mjs';test('index.mjs',()=>assert.equal(n,42));"
    await writeFile(path.join(root, 'index.mjs'), 'export const n=0')
    await writeFile(path.join(root, 'run.test.mjs'), suite)
    const risky = decision === 'risk'
    const files = [
      'retired.js',
      'old.mjs',
      'new.mjs',
      'package.json',
      'package-lock.json',
      'extras.test.mjs',
      'notes.md',
    ]
    const packageText = JSON.stringify({ private: true, scripts: { postinstall: 'exit 91' } })
    if (risky) {
      await writeFile(path.join(root, 'retired.js'), 'export const old=1')
      await writeFile(path.join(root, 'old.mjs'), 'export const keep=1')
      await writeFile(path.join(root, 'notes.md'), 'Old notes')
    }
    const calls: unknown[] = []
    const agent = {
      agentId: 'author',
      modelId: 'sim',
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
            why: '修复数值',
            acceptance: ['返回42'],
            steps: [{ slot: 1, duty: 'developer', files: ['index.mjs'], goal: '修复数值', after: [] }],
          }),
        }
      },
      async runNative({ native }: { native: { workspacePath: string } }) {
        calls.push(native.workspacePath)
        await writeFile(path.join(native.workspacePath, 'index.mjs'), 'export const n=42')
        if (calls.length === 1) {
          await writeFile(path.join(native.workspacePath, 'extra.js'), 'export const extra=1')
          if (risky) {
            const at = (file: string) => path.join(native.workspacePath, file)
            await unlink(at('retired.js'))
            await rename(at('old.mjs'), at('new.mjs'))
            await writeFile(at('package.json'), packageText)
            await writeFile(at('package-lock.json'), '{"lockfileVersion":3}')
            await writeFile(at('extras.test.mjs'), 'throw Error("not an authorized test")')
            await writeFile(at('notes.md'), 'Reviewed note')
            await writeFile(at('config.json'), '{"password":"synthetic-field"}')
          }
          await writeFile(path.join(native.workspacePath, 'run.test.mjs'), 'throw Error("changed")')
        }
        return { status: 'succeeded', summary: 'candidate' }
      },
    }
    const { request, input, desktopProject, restart } = await fixture(t, null, { localAgents: [agent] })
    const { task } = await request(
      tasks,
      {
        ...input,
        workspacePath: root,
        mode: 'smart',
        planning: { engineering: true, native: true, proposeFiles: true, test: 'run.test.mjs' },
        selection: { candidates: ['author'] },
        team: { mode: 'fixed', roles: { author: 'developer' }, size: 1, parallelism: 1, alternates: [] },
        automation: { maxReworks: 2, autoDeliver: false },
        budgets: { maxCalls: 8 },
      },
      201
    )
    const id = task.id,
      route = `${tasks}/${id}`
    const approve = (plan: JobRecord) =>
      desktopProject({
        action: 'approval',
        id,
        body: {
          expectedUpdatedAt: plan.updatedAt,
          idempotencyKey: `plan-${plan.orchestration.planVersion}`,
          decision: 'approve',
          gate: 'plan',
          planVersion: plan.orchestration.planVersion,
          planHash: plan.orchestration.planHash,
        },
      })
    const plan = await waitFor(request, route, 'awaiting_approval', 20000)
    await approve(plan)
    const blocked = await waitFor(request, route, 'blocked', 20000)
    assert.equal(blocked.orchestration.blockedReason, 'SCOPE_REVIEW')
    await restart()
    const preview = await desktopProject({ action: 'scopePreview', id })
    const row = preview.rows[0]
    assert.equal(row.changes.find((c: { path: string }) => c.path === 'run.test.mjs').allowed, false)
    assert.equal(row.changes.find((c: { path: string }) => c.path === 'extra.js').allowed, true)
    const submit = (action: string, files: string[], digest = preview.digest) => ({
      expectedUpdatedAt: blocked.updatedAt,
      idempotencyKey: 'decide',
      planVersion: plan.orchestration.planVersion,
      digest,
      choices: [{ callId: row.callId, action, files }] as {
        callId: string
        action: string
        files: string[]
        confirmRisk?: boolean
      }[],
    })
    await request(`${route}/scope`, submit('discard', []), 403)
    await assert.rejects(
      desktopProject({ action: 'scope', id, body: submit('accept', ['run.test.mjs']) }),
      /保护/
    )
    await assert.rejects(
      desktopProject({ action: 'scope', id, body: submit('discard', [], 'changed') }),
      /版本/
    )
    if (risky) {
      assert.equal(row.changes.find((c: { path: string }) => c.path === 'config.json').allowed, false)
      assert.ok(!JSON.stringify(preview).includes('synthetic-field'))
      assert.equal(row.changes.find((c: { path: string }) => c.path === 'old.mjs').renamePeer, 'new.mjs')
      assert.equal(
        row.changes.find((c: { path: string }) => c.path === 'package-lock.json').kind,
        'dependency'
      )
      const pair = submit('accept', ['old.mjs'])
      pair.choices[0].confirmRisk = true
      await assert.rejects(desktopProject({ action: 'scope', id, body: pair }), /两个路径/)
      await assert.rejects(desktopProject({ action: 'scope', id, body: submit('accept', files) }), /高风险/)
      await writeFile(path.join(root, 'notes.md'), 'User edit')
      await assert.rejects(
        desktopProject({ action: 'scope', id, body: submit('discard', []) }),
        /外部改动|改变/
      )
      await writeFile(path.join(root, 'notes.md'), 'Old notes')
    }
    const body = risky ? submit('accept', files) : submit(decision, decision === 'accept' ? ['extra.js'] : [])
    if (risky) body.choices[0].confirmRisk = true
    const next = (await desktopProject({ action: 'scope', id, body })).task
    assert.equal(next.orchestration.status, 'awaiting_approval')
    assert.notEqual(next.orchestration.planHash, plan.orchestration.planHash)
    assert.equal(next.orchestration.planVersion, plan.orchestration.planVersion + 1)
    assert.equal((await desktopProject({ action: 'scope', id, body })).task.updatedAt, next.updatedAt)
    assert.equal(await readFile(path.join(root, 'index.mjs'), 'utf8'), 'export const n=0')
    let consents: { confirmFileOps: boolean; reviewedExtras: unknown } | undefined
    if (risky) {
      const p = next.orchestration.project
      assert.equal(p.fileOps.length, 2)
      assert.equal(p.reviewedExtras.length, 4)
      assert.ok(!next.orchestration.plan.nodes.some((n: StepSpec) => n.writeScope.includes('package.json')))
      const reviewedExtras = p.reviewedExtras.map(({ path, hash }: { path: string; hash: string }) => ({
        path,
        hash,
      }))
      consents = { confirmFileOps: true, reviewedExtras }
      const planBody = {
        expectedUpdatedAt: next.updatedAt,
        idempotencyKey: 'new-plan',
        decision: 'approve',
        gate: 'plan',
        planVersion: next.orchestration.planVersion,
        planHash: next.orchestration.planHash,
      }
      const pass = (data: object) =>
        desktopProject({ action: 'approval', id, body: { ...planBody, ...data } })
      await assert.rejects(pass({ confirmFileOps: true, reviewedExtras: reviewedExtras.slice(1) }), /逐项/)
      await assert.rejects(pass({ reviewedExtras }), /删除/)
      await restart()
      await pass(consents)
    } else await approve(next)
    const ready = await waitFor(request, route, 'awaiting_merge_approval', 30000)
    assert.equal(ready.orchestration.testResult.status, 'passed')
    assert.equal(calls.length, decision === 'return' ? 2 : 1)
    if (decision === 'return') assert.notEqual(calls[0], calls[1])
    const final = {
      decision: 'approve',
      gate: 'merge',
      subjectHash: ready.orchestration.subjectHash,
      expectedUpdatedAt: ready.updatedAt,
      idempotencyKey: 'deliver',
    }
    if (risky) {
      await request(`${route}/approval`, { ...final, ...consents }, 403)
      await assert.rejects(
        desktopProject({ action: 'approval', id, body: { ...final, confirmFileOps: true } }),
        /逐项/
      )
      assert.equal(await readFile(path.join(root, 'notes.md'), 'utf8'), 'Old notes')
      assert.equal(ready.orchestration.documents['retired.js'], null)
      assert.equal(ready.orchestration.documents['package.json'], packageText)
      assert.equal(
        ready.orchestration.testResult.testHash,
        ready.orchestration.project.baseline['run.test.mjs']
      )
      const { task: delivered } = await desktopProject({
        action: 'approval',
        id,
        body: { ...final, ...consents },
      })
      const decisions = delivered.orchestration.decisions.filter(
        (d: { kind: string }) => d.kind === 'reviewedExtras'
      )
      assert.deepEqual(
        decisions.map((d: { actor: string; gate: unknown; files: string }) => [
          d.actor,
          d.gate,
          d.files.length,
        ]),
        [
          ['desktop', 'plan', 4],
          ['desktop', 'merge', 4],
        ]
      )
      for (const f of ['old.mjs', 'retired.js', 'config.json'])
        await assert.rejects(readFile(path.join(root, f)), { code: 'ENOENT' })
      assert.equal(await readFile(path.join(root, 'new.mjs'), 'utf8'), 'export const keep=1')
      assert.equal(await readFile(path.join(root, 'package.json'), 'utf8'), packageText)
      assert.equal(await readFile(path.join(root, 'notes.md'), 'utf8'), 'Reviewed note')
      assert.equal(
        await readFile(path.join(root, 'extras.test.mjs'), 'utf8'),
        'throw Error("not an authorized test")'
      )
    } else await request(`${route}/approval`, final)
    assert.equal(await readFile(path.join(root, 'run.test.mjs'), 'utf8'), suite)
    assert.equal(await readFile(path.join(root, 'index.mjs'), 'utf8'), 'export const n=42')
    assert.equal(
      await readFile(path.join(root, 'extra.js'), 'utf8').catch(() => null),
      decision === 'accept' ? 'export const extra=1' : null
    )
  })

test('scope / discovery proposal survives restart, integrates only approved files and requires every batch', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'neko proposal-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }))
  await writeFile(path.join(root, 'api.ts'), 'export const broken=0')
  await writeFile(path.join(root, 'rate.ts'), 'export const rate=1')
  const requests: { agentId: string; prompt: string }[] = []
  const responses = [
    {
      strategy: 'team',
      deliverable: 'project',
      taskType: 'bug_fix',
      difficulty: 'low',
      why: '核对总价',
      acceptance: ['3 件共 6 元'],
      steps: [
        { slot: 1, goal: '修复金额', duty: 'developer', after: [], files: ['api.ts'] },
        { slot: 2, goal: '汇总金额', duty: 'integrator', after: [1], files: ['total.ts'] },
      ],
      cases: [
        { criterion: 1, title: '总价', kind: 'call', file: 'total.ts', input: '["total",3]', expected: '6' },
      ],
    },
    {
      tool: 'write',
      path: 'api.ts',
      content: "import {rate} from './rate';export const cost=(n:number)=>n*rate",
    },
    {
      tool: 'propose',
      files: [
        { path: 'rate.ts', content: 'export const rate=2' },
        { path: 'unused.js', content: 'export const n=42' },
      ],
    },
    { tool: 'write', path: 'total.ts', content: "export {cost as total} from './api'", done: true },
  ]
  const people = ['author', 'integrator'].map((agentId) => ({
    agentId,
    modelId: agentId,
    health: { status: 'available' },
    capabilities: { tags: ['text'] },
    async run({ prompt }: { prompt: string }) {
      requests.push({ agentId, prompt })
      return { status: 'succeeded', summary: JSON.stringify(responses.shift() ?? {}) }
    },
  }))
  const { request, input, desktopProject, restart } = await fixture(t, null, { localAgents: people })
  const { task } = await request(
    tasks,
    {
      ...input,
      workspacePath: root,
      mode: 'smart',
      command: '修复 broken',
      planning: {
        engineering: true,
        proposeFiles: true,
        generateTests: true,
        exploration: { exclude: [] },
        batchReview: { paths: 1, kib: 32 },
      },
      selection: { candidates: ['author', 'integrator'] },
      team: {
        mode: 'fixed',
        roles: { author: 'developer', integrator: 'integrator' },
        size: 2,
        parallelism: 1,
      },
      budgets: { maxCalls: 12, maxWallMs: 90000 },
    },
    201
  )
  const id = task.id,
    route = `${tasks}/${id}`
  const approve = (plan: JobRecord) =>
    desktopProject({
      action: 'approval',
      id,
      body: {
        expectedUpdatedAt: plan.updatedAt,
        idempotencyKey: `plan-${plan.orchestration.planVersion}`,
        decision: 'approve',
        gate: 'plan',
        planVersion: plan.orchestration.planVersion,
        planHash: plan.orchestration.planHash,
      },
    })
  const plan = await waitFor(request, route, 'awaiting_approval', 20000)
  await approve(plan)
  const blocked = await waitFor(request, route, 'blocked', 20000)
  assert.equal(blocked.orchestration.blockedReason, 'SCOPE_REVIEW')
  await restart()
  const {
    rows: [row],
    digest,
  } = await desktopProject({ action: 'scopePreview', id })
  assert.equal(row.changes[0].before, 'export const rate=1')
  assert.equal(row.changes[0].value, 'export const rate=2')
  assert.ok(row.changes.every((c: { allowed: unknown }) => c.allowed))
  assert.equal(await readFile(path.join(root, 'rate.ts'), 'utf8'), 'export const rate=1')
  const resolve = (files: string[]) =>
    desktopProject({
      action: 'scope',
      id,
      body: {
        digest,
        choices: [{ callId: row.callId, action: 'accept', files }],
        expectedUpdatedAt: blocked.updatedAt,
        idempotencyKey: 'review',
        planVersion: 1,
      },
    })
  await assert.rejects(resolve(['other.ts']), /保护/)
  const { task: replanned } = await resolve(['rate.ts'])
  assert.equal(replanned.orchestration.planVersion, 2)
  assert.equal(replanned.orchestration.status, 'awaiting_approval')
  assert.equal(requests.length, 3)
  await approve(replanned)
  const ready = await waitFor(request, route, 'awaiting_merge_approval', 20000)
  const s = ready.orchestration
  assert.equal(s.testResult.status, 'passed')
  assert.equal(s.testResult.engine, 'QuickJS WASM')
  assert.equal(requests[requests.length - 1].agentId, 'integrator')
  assert.match(requests[requests.length - 1].prompt, /跨模块改动/)
  assert.match(requests[requests.length - 1].prompt, /rate=2/)
  assert.equal(s.reviewBatches.length, 3)
  const merge = (ids: string[]) =>
    desktopProject({
      action: 'approval',
      id,
      body: {
        decision: 'approve',
        gate: 'merge',
        subjectHash: s.subjectHash,
        expectedUpdatedAt: ready.updatedAt,
        idempotencyKey: 'deliver',
        reviewedBatches: ids,
      },
    })
  const batches = s.reviewBatches.map((row: { id: string }) => row.id)
  await assert.rejects(merge(batches.slice(1)), /批次/)
  await merge(batches)
  assert.equal(await readFile(path.join(root, 'rate.ts'), 'utf8'), 'export const rate=2')
  await assert.rejects(readFile(path.join(root, 'unused.js')), { code: 'ENOENT' })
  assert.equal(requests.length, 4)
})
