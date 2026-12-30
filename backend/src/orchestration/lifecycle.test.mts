import assert from 'node:assert/strict'
import { mkdtemp, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import type { JobRecord } from '../contracts.mjs'
import { required } from '../required.mts'
import { checkOperations, checkOpsBase, requestedOps } from './fileOps.mts'
import { fixture, tasks, waitFor } from './fixture.mts'
import { generateSuite } from './generatedTests.mts'
import { quote } from './ledger.mts'
import { integrate, integratedFiles, resolveMerge } from './merge.mts'
import { integrationBuild } from './moduleBuild.mts'
import { applyProject, snapshot } from './project.mts'
import { stateFixture, taskFixture } from './sparseFixture.mts'
import { fishTools, toolTurn } from './toolExchange.mts'

const a = 'a.mjs',
  b = 'b.mjs',
  c = 'c.mjs',
  d = 'entry.mjs'
const files = [a, b, c, d],
  fileOps = [
    { kind: 'rename', from: a, to: b },
    { kind: 'delete', from: c },
  ]
const source = 'export const n=1;\n'
test('file operations / require explicit disjoint pairs, existing source, vacant destination and positive deletion evidence', () => {
  const opts = { native: true, engineering: true, files }
  assert.deepEqual(requestedOps(fileOps, opts), fileOps)
  for (const ops of [
    [{ kind: 'delete', from: 'x' }],
    [...fileOps, fileOps[0]],
    [{ kind: 'rename', from: b, to: b }],
    [{ kind: 'delete', from: a, to: c }],
  ]) {
    assert.throws(() => requestedOps(ops, opts), { code: 'INVALID_FILE_OPERATION' })
  }
  const baseline = { [a]: 'yes', [b]: null, [c]: 'yes' },
    p = { fileOps, files, baseline }
  checkOpsBase(p, baseline)
  for (const invalid of [
    { ...baseline, [b]: 'occupied' },
    { ...baseline, [a]: null },
  ])
    assert.throws(() => checkOpsBase(p, invalid), { code: 'FILE_OPERATION_CONFLICT' })
  const good = { [a]: null, [b]: '', [c]: null, [d]: '' }
  checkOperations(p, good)
  for (const invalid of [{ [d]: null }, { [c]: undefined }, { [c]: '' }, { [a]: 'x' }, { [b]: null }])
    assert.throws(() => checkOperations(p, { ...good, ...invalid }), { code: 'INCOMPLETE_DELIVERY' })
})

for (const renew of [false, true])
  test(
    'file operations / rename vs edit, delete vs edit, TAP regression, ' +
      (renew ? 'restart at repair limit and replan' : 'automatic rollback') +
      ', restart and commit',
    async (t) => {
      const site = await mkdtemp(path.join(tmpdir(), 'neko-files-'))
      t.after(() => rm(site, { recursive: true, force: true, maxRetries: 5 }))
      for (const f of [a, c]) await writeFile(path.join(site, f), source)
      await writeFile(
        path.join(site, 'both.test.mjs'),
        `import test from 'node:test';
 import assert from 'node:assert/strict';
 import {n,ok} from './entry.mjs';
 test('entry.mjs stable',()=>assert(ok));
 test('entry.mjs number',()=>assert.equal(n,6));`
      )
      const ids = ['one', 'two', 'last'],
        roles = ['developer', 'backend', 'integrator'],
        scopes = [[a, b, c], [a, c], files],
        calls: string[] = [],
        inputs: { a: string | null; b: string | null; c: string | null; d: string | null; cwd: string }[] = []
      const plan = {
        strategy: 'team',
        deliverable: 'project',
        taskType: 'integration',
        difficulty: 'medium',
        why: 'parallel',
        acceptance: ['both'],
        steps: ids.map((goal, i) => ({
          goal,
          slot: i + 1,
          duty: roles[i],
          files: scopes[i],
          after: i === 2 ? [1, 2] : [],
        })),
      }
      const agents = ids.map((agentId, i) => ({
        agentId,
        modelId: 'fixture',
        capabilities: { tags: ['text'] },
        health: { status: 'available' },
        async run() {
          return { status: 'succeeded', summary: JSON.stringify(plan) }
        },
        async runNative({ native }: { native: { workspacePath: string; onThread: (arg1: string) => void } }) {
          const cwd = native.workspacePath,
            p = (name: string) => path.join(cwd, name)
          native.onThread(`turn-${agentId}`)
          calls.push(agentId)
          if (i === 0) {
            await rename(p(a), p(b))
            await writeFile(p(b), source.replace('1', '2'))
            await unlink(p(c))
          }
          if (i === 1) for (const f of [a, c]) await writeFile(p(f), source.replace('1', '4'))
          if (i === 2) {
            const read = (f: string) =>
              readFile(p(f), 'utf8').catch((e) => {
                if (e.code !== 'ENOENT') throw e
                return null
              })
            inputs.push({ cwd, a: await read(a), b: await read(b), c: await read(c), d: await read(d) })
            if (inputs.length === 1) await unlink(p(c))
            await writeFile(
              p(b),
              source.replace('1', inputs.length === 2 ? '8' : inputs.length === 1 ? '5' : '6')
            )
            await writeFile(p(d), `export {n} from './b.mjs';export const ok=${inputs.length !== 2};`)
          }
          return { status: 'succeeded', summary: 'prepared' }
        },
      }))
      const f = await fixture(t, null, { localAgents: agents })
      const { task } = await f.request(
        tasks,
        {
          ...f.input,
          workspacePath: site,
          mode: 'smart',
          planning: { engineering: true, native: true, files, fileOps, test: 'both.test.mjs' },
          selection: { candidates: ids },
          team: {
            mode: 'fixed',
            roles: Object.fromEntries(ids.map((id, i) => [id, roles[i]])),
            size: 3,
            parallelism: 2,
            alternates: [],
          },
          automation: { maxReworks: renew ? 1 : 2, autoDeliver: false },
          budgets: { maxCalls: 12 },
        },
        201
      )
      const route = `${tasks}/${task.id}`
      const approve = async (gate: string, t: JobRecord) => {
        const s = t.orchestration
        const cmd = (confirmFileOps: boolean) =>
          f.desktopProject({
            id: task.id,
            action: 'approval',
            body: {
              gate,
              decision: 'approve',
              confirmFileOps,
              expectedUpdatedAt: t.updatedAt,
              idempotencyKey: gate + s.planVersion + confirmFileOps,
              ...(gate === 'plan'
                ? { planVersion: s.planVersion, planHash: s.planHash }
                : { subjectHash: s.subjectHash }),
            },
          })
        await assert.rejects(cmd(false), { code: 'FILE_OPERATION_CONSENT' })
        return cmd(true)
      }
      await approve('plan', await waitFor(f.request, route, 'awaiting_approval', 15000))
      if (renew) {
        const halted = await waitFor(f.request, route, 'needs_revision', 45000)
        assert.equal(halted.orchestration.failureReason, 'REWORK_LIMIT')
        assert.deepEqual(halted.orchestration.pendingRollback.rerun, ['work3'])
        assert.equal(halted.orchestration.documents[b], source.replace('1', '5'))
        await f.restart()
        const current = await waitFor(f.request, route, 'needs_revision', 15000)
        await f.request(`${route}/replan`, { expectedUpdatedAt: current.updatedAt, idempotencyKey: 'again' })
        const proposal = await waitFor(f.request, route, 'awaiting_approval', 15000)
        assert.equal(calls.length, 4)
        await approve('plan', proposal)
      }
      const ready = await waitFor(f.request, route, 'awaiting_merge_approval', 45000),
        s = ready.orchestration
      if (!renew) assert.equal(s.repairs[1].rollbackRound, 1)
      assert.deepEqual(calls.sort(), ['last', 'last', 'last', 'one', 'two'])
      assert(inputs[0].b && inputs[0].c && inputs[2].d)
      assert.match(inputs[0].b, /<<<<<<< NEKO:/)
      assert.match(inputs[0].c, / DELETE/)
      assert.equal(inputs[0].a, null)
      assert.notEqual(inputs[2].cwd, inputs[1].cwd)
      assert.equal(inputs[2].b, source.replace('1', '5'))
      assert.match(inputs[2].d, /ok=true/)
      assert.equal(inputs[2].c, null)
      assert.equal(s.documents[c], null)
      assert.equal(s.documents[a], null)
      assert.equal(s.testResult.status, 'passed')
      assert.equal(
        s.integration.filter(
          (g: { status: string; conflicts: unknown }) => g.status === 'integrated' && g.conflicts
        ).length,
        2
      )
      await f.restart()
      for (const name of [a, c]) assert.equal(await readFile(path.join(site, name), 'utf8'), source)
      await approve('merge', await waitFor(f.request, route, 'awaiting_merge_approval', 15000))
      await waitFor(f.request, route, 'completed', 15000)
      for (const name of [a, c]) await assert.rejects(readFile(path.join(site, name)), { code: 'ENOENT' })
      assert.equal(await readFile(path.join(site, b), 'utf8'), s.documents[b])
    }
  )

test('file operations / external occupation or edit blocks writes, transaction abort restores original bytes', async (t) => {
  const site = await mkdtemp(path.join(tmpdir(), 'neko-rollback-'))
  t.after(() => rm(site, { recursive: true, force: true, maxRetries: 5 }))
  const write = (name: string, text: string) => writeFile(path.join(site, name), text),
    read = (name: string) => readFile(path.join(site, name), 'utf8')
  await write(a, '\ufeffhello\r\n')
  await write(c, '')
  await write(d, 'entry')
  const options = { includeOutputs: [], protectedPaths: [] }
  const initialProject = { files, fileOps, references: [] },
    project: typeof initialProject & { source?: Record<string, string> } = initialProject,
    task = taskFixture({
      workspacePath: site,
      orchestration: {
        project,
        documents: { [a]: null, [b]: 'moved', [c]: null, [d]: 'new entry' },
      },
    })
  Object.assign(project, await snapshot(task, options))
  const tx: Parameters<typeof applyProject>[2] = []
  for (const name of [b, c]) {
    await write(name, 'outside')
    await assert.rejects(applyProject(task, options, tx), { code: 'WORKSPACE_CHANGED' })
    assert.equal(await read(name), 'outside')
    assert.equal(await read(a), '\ufeffhello\r\n')
    assert.equal(await read(d), 'entry')
    if (name === b) await unlink(path.join(site, b))
    else await write(c, '')
  }
  await applyProject(task, options, tx)
  assert.equal(tx.length, 1)
  assert.equal(await read(b), 'moved')
  for (const f of [a, c]) await assert.rejects(read(f), { code: 'ENOENT' })
  await tx[0].rollback()
  await assert.rejects(read(b), { code: 'ENOENT' })
  for (const f of [a, c, d]) assert.equal(await read(f), required(project.source, 'project.source')[f])
})

test('file operations / delete vs unchanged is clean, delete vs empty needs a bound decision after restart', () => {
  const s = stateFixture({
    project: {
      files: [c],
      fileOps: [{ kind: 'delete', from: c, owner: 'x' }],
      source: { [c]: source },
      shared: [{ file: c, writers: ['x', 'y'] }],
    },
    plan: { nodes: ['x', 'y'].map((id) => ({ id, writeScope: [c] })) },
    planHash: 'fixed',
    planVersion: 1,
    invocations: [],
    decisions: [],
    outputs: { x: { files: { [c]: null } }, y: { files: { [c]: source } } },
    nodeStates: { x: { status: 'succeeded' }, y: { status: 'succeeded' } },
  })
  const ids = new Set(['x', 'y'])
  assert.equal(integrate(s), undefined)
  assert.equal(integratedFiles(s, ids)[c], null)
  s.outputs.y.files[c] = ''
  const blocked = integrate(s)
  assert.equal(required(blocked, 'blocked').blockedReason, 'MERGE_CONFLICT')
  const pending = required(required(blocked, 'blocked').mergePending, 'pending')
  assert(Array.isArray(pending.files))
  const {
    id: conflictId,
    files: [
      {
        conflicts: [{ id, options }],
      },
    ],
  } = pending
  assert.deepEqual(
    options.map((o: { text: string }) => o.text),
    [null, '']
  )
  for (const nodeId of ids) {
    const copy = JSON.parse(JSON.stringify(blocked))
    resolveMerge(copy, { conflictId, choices: [{ id, nodeId }] }, new Date().toISOString())
    assert.equal(integratedFiles(copy, ids)[c], nodeId === 'x' ? null : '')
  }
  const stale = structuredClone(blocked)
  required(required(stale, 'stale').outputs.y.files, 'files')[c] = 'updated'
  assert.throws(() => resolveMerge(stateFixture(stale), { conflictId, choices: [{ id, nodeId: 'x' }] }), {
    code: 'ORCHESTRATION_CONFLICT',
  })
})

test('file operations / Fish tool grants bind both paths, reject overwrite and deny unrelated deletion', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'neko-ops-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))
  for (const name of files) await writeFile(path.join(root, name), name)
  const exchange = { messages: [{ role: 'user', content: 'demo' }], tools: fishTools }
  const req = {
    exchange,
    signal: new AbortController().signal,
    native: { workspacePath: root, onThread() {}, onEvent() {} },
    toolContext: { assigned: files, operations: fileOps, policy: { includeOutputs: [], protectedPaths: [] } },
    quote: quote(JSON.stringify(exchange), { maxCost: { amount: 1, currency: 'CNY' } }),
  }
  const send = async (name: string, args: object) => {
    const call = { id: 'tool', type: 'function', function: { name, arguments: JSON.stringify(args) } }
    const r = await toolTurn(async () => ({ toolCalls: [call] }), req)
    return JSON.parse(
      required(
        required(r.history, 'r.history').find((m) => m.role === 'tool'),
        'find'
      ).content
    )
  }
  assert((await send('delete_file', { path: d })).error)
  assert((await send('rename_file', { path: a, to: b })).error)
  assert((await send('rename_file', { path: a, to: d })).error)
  for (const name of files) assert.equal(await readFile(path.join(root, name), 'utf8'), name)
  await unlink(path.join(root, b))
  assert(!(await send('rename_file', { path: a, to: b })).error)
  assert(!(await send('delete_file', { path: c })).error)
  assert.equal(await readFile(path.join(root, b), 'utf8'), a)
  for (const f of [a, c]) await assert.rejects(readFile(path.join(root, f)), { code: 'ENOENT' })
})

test('file operations / generated coverage follows destinations and rejects stale test paths', () => {
  const call = (file: string) => ({
    file,
    criterion: 1,
    kind: 'call',
    title: 'example',
    input: '["value"]',
    expected: '1',
  })
  const suite = generateSuite([call(b), call(d)], { files, fileOps }, ['value'], false, 1)
  assert.equal(required(suite, 'suite').complete, true)
  for (const f of [a, c]) assert.throws(() => generateSuite([call(f)], { files, fileOps }, ['value']))
})

test('file operations / deleting only entry builds surviving callers and detects stale imports', async () => {
  const p = { files: [c], references: [d], source: { [d]: source }, fileOps: [fileOps[1]] }
  const s = stateFixture({ project: p, documents: { [c]: null } })
  const built = await integrationBuild(s)
  assert.equal(built.status, 'passed')
  assert.deepEqual(built.entries, [d])
  p.source[d] = "import './c.mjs';"
  assert.equal((await integrationBuild(s)).status, 'failed')
})
