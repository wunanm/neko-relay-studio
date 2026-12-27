import { taskFixture, stateFixture, stepFixture } from './sparseFixture.mts'

import { required } from '../required.mts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { fixture, tasks, waitFor } from './fixture.mts'
import { mergeText, sharedFiles, verifyContributors, hasConflictMarkers } from './merge.mts'
import { teamPlan } from './team.mts'
import { mergeCandidateTrees } from './workspace/gitMerge.mts'
import { hostTools } from './hostTools.mts'

test('Git merge-tree / batch preserves CRLF, handles new files and isolates real conflicts', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'neko-git-test-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))
  if (!hostTools(root).find('git')) return t.skip('Git unavailable')
  const base = '一\r\n二\r\n三\r\n'
  const left = base.replace('一', 'X')
  const right = base.replace('三', 'Y')
  const rows = [
    { file: 'a', key: 'A', base, left, right },
    { file: 'b', key: 'B', base, left, right: base.replace('一', 'other') },
    { file: 'c', key: 'C', base: null, left: 'same', right: 'same' },
    { file: 'd', key: 'D', base: null, left: 'start', right: 'end' },
  ]
  const result = await mergeCandidateTrees(root, rows)
  assert(Array.isArray(result))
  if (!result.length) return t.skip('git merge-tree --write-tree unavailable')
  assert.deepEqual(
    result.sort((a: { file: string }, b: { file: string }) => a.file.localeCompare(b.file)),
    [
      { file: 'a', key: 'A', text: 'X\r\n二\r\nY\r\n' },
      { file: 'b', key: 'B', conflict: true },
      { file: 'c', key: 'C', text: 'same' },
      { file: 'd', key: 'D', conflict: true },
    ]
  )
  await assert.rejects(mergeCandidateTrees(root, rows, AbortSignal.abort()), { name: 'AbortError' })
})

const proposals = (...texts: string[]) => texts.map((text, i) => ({ nodeId: `n${i}`, text }))
test('three-way / same delta, independent insertions, adjacent changes, deletion and line endings', () => {
  const base = 'alpha\r\nbeta\r\ngamma'
  for (const rows of [
    proposals('A\r\nbeta\r\ngamma', 'alpha\r\nB\r\ngamma', 'alpha\r\nbeta\r\n'),
    proposals('alpha\r\nbeta\r\n', 'A\r\nB\r\ngamma', 'A\r\nbeta\r\ngamma'),
  ]) {
    assert.deepEqual(mergeText(base, rows), { text: 'A\r\nB\r\n', conflicts: [] })
  }
  assert.equal(mergeText('a\nb\n', proposals('x\na\nb\n', 'a\nb\nz\n')).text, 'x\na\nb\nz\n')
  assert.equal(mergeText(null, proposals('a', 'a')).text, 'a')
  assert.equal(mergeText(null, proposals('a', 'b')).conflicts.length, 1)
  assert.equal(mergeText('a\nb\n', proposals('b\n', 'A\nb\n')).conflicts.length, 1)
  const long = Array.from({ length: 3000 }, (_, i) => `${i}\n`).join('')
  assert.equal(
    mergeText(long, proposals(long.toUpperCase(), long.replace('500\n', 'a\n'))).conflicts.length,
    0
  )
})

test('three-way / seeded edits are independent of completion order and each same-line choice is exact', () => {
  let seed = 22480
  function rand() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 2 ** 32
  }
  for (let round = 0; round < 1200; round++) {
    const eol = round % 2 ? '\r\n' : '\n'
    const base = Array.from({ length: 15 + Math.floor(rand() * 50) }, (_, i) => `字 ${i}${eol}`)
    const props = [base.slice(), base.slice(), base.slice()],
      want = base.slice()
    for (let i = 0; i < base.length; i++) {
      const owner = Math.floor(rand() * 4)
      if (owner === 3) continue
      const replacement = rand() < 0.25 ? '' : `changed ${owner} ${i}${eol}`
      props[owner][i] = want[i] = replacement
    }
    const rows = props.map((p, i) => ({ nodeId: `person${i}`, text: p.join('') }))
    for (const order of [rows, rows.slice().reverse()]) {
      const result = mergeText(base.join(''), order)
      assert.deepEqual(result.conflicts, [])
      assert.equal(result.text, want.join(''))
    }
    const start = Math.floor(rand() * base.length)
    const conflict = rows.map((r, i) => ({
      nodeId: r.nodeId,
      text: base.map((v, j) => (j === start ? `chosen ${i}${eol}` : v)).join(''),
    }))
    const result = mergeText(base.join(''), conflict)
    assert.equal(result.conflicts.length, 1)
    const pick = round % 3
    assert.equal(
      mergeText(base.join(''), conflict, 'local', [
        { id: result.conflicts[0].id, nodeId: conflict[pick].nodeId },
      ]).text,
      conflict[pick].text
    )
  }
})

test('three-way / two conflicts can be decided independently without losing clean hunks', () => {
  const base = 'a\nb\nc\nd\ne\n'
  const variants = proposals('A\nb\nC\nd\ne\n', 'X\nb\nY\nd\nE\n')
  const r = mergeText(base, variants)
  assert.equal(r.conflicts.length, 2)
  const selected = r.conflicts.map(({ id }, i) => ({ id, nodeId: `n${i}` }))
  assert.deepEqual(mergeText(base, variants, 'local', selected), { conflicts: [], text: 'A\nb\nY\nd\nE\n' })
  assert.equal(mergeText(base, variants, 'other', selected).conflicts.length, 2)
})

test('three-way / reject partial consumers, path aliases and non-native overlap', () => {
  const nodes = [
    { id: 'a', writeScope: ['f'], dependsOn: [] },
    { id: 'b', writeScope: ['f'], dependsOn: [] },
    { id: 'c', writeScope: ['g'], dependsOn: ['a'] },
  ]
  assert.throws(
    () =>
      sharedFiles(
        nodes.map((n) => stepFixture(n)),
        ['f', 'g']
      ),
    { code: 'INVALID_DEPENDENCY' }
  )
  const plan = (native: boolean, other: string) =>
    teamPlan(
      taskFixture({
        command: 'edit',
        orchestration: {
          planning: {
            team: { mode: 'fixed', size: 2, roles: {} },
            engineering: true,
            native,
            files: [],
            references: [],
            proposeFiles: true,
          },
        },
      }),
      {
        deliverable: 'project',
        steps: ['a.js', other].map((file, i) => ({
          slot: i + 1,
          files: [file],
          after: [],
          duty: 'developer',
        })),
      },
      2
    )
  assert.throws(() => plan(false, 'a.js'), { code: 'WRITE_CONFLICT' })
  assert.throws(() => plan(true, 'A.js'), { code: 'WRITE_CONFLICT' })
  assert.throws(() => plan(true, 'a.js/b.js'), { code: 'WRITE_CONFLICT' })
})

test('three-way / mismatched contributor checkpoint and unresolved conflict syntax are rejected', () => {
  const hash = JSON.stringify
  const files = { f: 'ok' },
    s = stateFixture({
      project: { shared: [{ file: 'f', writers: ['a'] }] },
      nodeStates: { a: { status: 'succeeded', currentAttemptId: 'a1' } },
      attempts: [{ id: 'a1', nodeId: 'a', status: 'succeeded', files, resultHash: hash({ files }) }],
      outputs: { a: { files: { ...files } } },
    })
  verifyContributors(s, hash)
  s.outputs.a.files.f = 'changed'
  assert.throws(() => verifyContributors(s, hash), { code: 'MERGE_INPUT_MISSING' })
  assert(hasConflictMarkers('<<<<<<< HEAD\nA\n=======\nB\n>>>>>>> branch\n'))
  assert(!hasConflictMarkers('Title\n=======\n'))
})

const file = 'values.mjs',
  entry = 'result.mjs',
  baseline = 'export const a=0;\nexport const b=0;\nexport const c=0;\n'
async function run(
  t: import('node:test').TestContext,
  { conflict = false, resolver = false, repair = false, leaveMarkers = 0, review = false } = {}
) {
  const site = await mkdtemp(path.join(tmpdir(), 'neko-merge-'))
  t.after(() => rm(site, { recursive: true, force: true, maxRetries: 5 }))
  const original = path.join(site, file)
  await writeFile(original, baseline)
  await writeFile(
    path.join(site, 'math.test.mjs'),
    "import test from 'node:test';import assert from 'node:assert/strict';import {sum} from './result.mjs';test('result.mjs',()=>assert.equal(sum,6));"
  )
  const ids = ['one', 'two', 'last'],
    roles = ['developer', 'backend', 'integrator']
  if (review) {
    ids.push('judge')
    roles.push('reviewer')
  }
  const calls: string[] = [],
    inputs: string[] = [],
    dirs: unknown[] = [],
    reviews: string[] = []
  const plan = {
    strategy: 'team',
    deliverable: 'project',
    taskType: 'integration',
    difficulty: 'medium',
    why: 'parallel',
    acceptance: ['sum'],
    steps: ids.map((goal, i) => ({
      goal,
      slot: i + 1,
      duty: roles[i],
      files: i === 3 ? [] : i === 2 ? (resolver ? [file, entry] : [entry]) : [file],
      after: i === 2 ? [1, 2] : [],
    })),
  }
  const agents = ids.map((agentId, i) => ({
    agentId,
    modelId: 'fixture',
    capabilities: { tags: ['text'] },
    health: { status: 'available' },
    async run({ kind, prompt }: { kind: string; prompt: string }) {
      if (kind === 'review') {
        reviews.push(prompt)
        return { status: 'succeeded', summary: 'PASS' }
      }
      return { status: 'succeeded', summary: JSON.stringify(plan) }
    },
    async runNative({ native }: { native: { workspacePath: string; onThread: (arg1: string) => void } }) {
      const cwd = native.workspacePath
      calls.push(agentId)
      dirs.push(cwd)
      native.onThread(`turn-${agentId}`)
      const p = path.join(cwd, file),
        text = await readFile(p, 'utf8')
      if (i === 0) await writeFile(p, text.replace('a=0', 'a=1'))
      if (i === 1) await writeFile(p, text.replace('b=0', 'b=2').replace('a=0', conflict ? 'a=9' : 'a=0'))
      if (i === 2) {
        inputs.push(text)
        if (inputs.length <= leaveMarkers) await writeFile(p, text.replaceAll(/^(?=[<|=>]{7} NEKO:)/gm, '  '))
        else if (resolver) await writeFile(p, baseline.replace('a=0', 'a=1').replace('b=0', 'b=2'))
        const value = repair && inputs.length === 1 ? 0 : 3
        await writeFile(
          path.join(cwd, entry),
          `import {a,b} from './values.mjs';export const sum=a+b+${value};\n`
        )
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
      planning: { engineering: true, native: true, files: [file, entry], test: 'math.test.mjs' },
      selection: { candidates: ids },
      team: {
        mode: 'fixed',
        roles: Object.fromEntries(ids.map((id, i) => [id, roles[i]])),
        size: ids.length,
        parallelism: 2,
        alternates: [],
      },
      automation: { maxReworks: 2, autoDeliver: false },
      budgets: { maxCalls: 12 },
    },
    201
  )
  const route = `${tasks}/${task.id}`
  const current = await waitFor(f.request, route, 'awaiting_approval', 15000)
  assert.equal(current.orchestration.project.shared[0].file, file)
  const cmd = (action: string, body: Record<string, unknown>) =>
    f.desktopProject({ action, id: task.id, body })
  await cmd('approval', {
    expectedUpdatedAt: current.updatedAt,
    idempotencyKey: 'allow',
    decision: 'approve',
    gate: 'plan',
    planVersion: current.orchestration.planVersion,
    planHash: current.orchestration.planHash,
  })
  const wait = (status: string) => waitFor(f.request, route, status, 40000)
  return { ...f, cmd, wait, original, site, calls, inputs, dirs, route, reviews }
}

test('native merge / downstream gets both changes, targeted repair preserves upstream, external edit blocks write', async (t) => {
  const r = await run(t, { repair: true })
  const ready = await r.wait('awaiting_merge_approval'),
    s = ready.orchestration
  assert.deepEqual(r.calls.sort(), ['last', 'last', 'one', 'two'])
  assert.equal(new Set(r.dirs).size, 3)
  assert.equal(s.integration[0].status, 'merged')
  assert.equal(s.documents[file], baseline.replace('a=0', 'a=1').replace('b=0', 'b=2'))
  assert.equal(r.inputs[0], s.documents[file])
  assert.equal(r.inputs[1], s.documents[file])
  assert.equal(await readFile(r.original, 'utf8'), baseline)
  await writeFile(r.original, `// edit\n${baseline}`)
  await r.request(
    `${r.route}/approval`,
    {
      expectedUpdatedAt: ready.updatedAt,
      idempotencyKey: 'write',
      decision: 'approve',
      gate: 'merge',
      subjectHash: s.subjectHash,
    },
    409
  )
  assert.equal(await readFile(r.original, 'utf8'), `// edit\n${baseline}`)
})

test('native merge / independent reviewer sees the integrated revision again after a targeted repair', async (t) => {
  const r = await run(t, { repair: true, review: true })
  const { orchestration: s } = await r.wait('awaiting_merge_approval')
  assert.equal(r.reviews.length, 2)
  for (const prompt of r.reviews) {
    assert.match(prompt, /a=1/)
    assert.match(prompt, /b=2/)
  }
  assert.notEqual(s.reviews[0].subjectHash, s.reviews[1].subjectHash)
  assert.equal(s.reviews[1].subjectHash, s.subjectHash)
  assert.deepEqual(s.reviews[0].authorAttemptIds.slice(0, 2), s.reviews[1].authorAttemptIds.slice(0, 2))
  assert.deepEqual(r.calls.sort(), ['last', 'last', 'one', 'two'])
  assert.equal(s.testResult.status, 'passed')
})

test('native merge / runtime delegates overlap to approved integrator without changing either author', async (t) => {
  const r = await run(t, { conflict: true, resolver: true })
  const { orchestration: s } = await r.wait('awaiting_merge_approval')
  assert.equal(r.calls.length, 3)
  assert.equal(s.integration[0].status, 'integrated')
  assert.equal(s.integration[0].conflicts, 1)
  assert.match(r.inputs[0], /<<<<<<< NEKO:/)
  assert.match(s.outputs.work1.files[file], /a=1/)
  assert.match(s.outputs.work2.files[file], /a=9/)
  assert(!s.documents[file].includes('NEKO:'))
  assert.equal(s.testResult.status, 'passed')
})

test('native merge / unfinished integration retries only the resolver in the same session', async (t) => {
  const r = await run(t, { conflict: true, resolver: true, leaveMarkers: 1 })
  const { orchestration: s } = await r.wait('awaiting_merge_approval')
  assert.equal(s.testResult.status, 'passed')
  assert.deepEqual(r.calls.slice(2), ['last', 'last'])
  assert.equal(r.dirs[2], r.dirs[3])
  assert.equal(s.invocations.at(-1).native.resumed, true)
  assert.equal(s.repairs[0].reason, 'merge')
  assert.equal(await readFile(r.original, 'utf8'), baseline)
})

test('native merge / persistent markers require a decision, then only clean inputs reach a new resolver workspace', async (t) => {
  const r = await run(t, { conflict: true, resolver: true, leaveMarkers: 2 })
  const blocked = await r.wait('blocked')
  assert.equal(blocked.orchestration.blockedReason, 'MERGE_CONFLICT')
  assert.equal(blocked.orchestration.integration[0].status, 'conflict')
  const { id, files } = blocked.orchestration.mergePending
  await r.cmd('resolve', {
    expectedUpdatedAt: blocked.updatedAt,
    idempotencyKey: 'resolve',
    conflictId: id,
    choices: [{ id: files[0].conflicts[0].id, nodeId: 'work1' }],
  })
  const { orchestration: s } = await r.wait('awaiting_merge_approval')
  assert.equal(s.testResult.status, 'passed')
  assert.deepEqual(r.calls.slice(2), ['last', 'last', 'last'])
  assert.notEqual(r.dirs[3], r.dirs[4])
  assert.equal(r.inputs[2], baseline.replace('a=0', 'a=1').replace('b=0', 'b=2'))
  assert.equal(await readFile(r.original, 'utf8'), baseline)
})

test('native merge / conflict persists across restart, exact desktop decisions only, resume downstream and commit once', async (t) => {
  const r = await run(t, { conflict: true })
  const blocked = await r.wait('blocked')
  assert.equal(blocked.orchestration.blockedReason, 'MERGE_CONFLICT')
  assert.equal(r.calls.length, 2)
  assert.equal(await readFile(r.original, 'utf8'), baseline)
  await r.restart()
  const next = await r.wait('blocked'),
    s = next.orchestration
  assert.deepEqual(s.mergePending, blocked.orchestration.mergePending)
  const { id, files } = s.mergePending
  const body = {
    expectedUpdatedAt: next.updatedAt,
    idempotencyKey: 'resolve',
    conflictId: id,
    choices: [{ id: files[0].conflicts[0].id, nodeId: 'work1' }],
  }
  await r.request(`${r.route}/resolve`, body, 403)
  await assert.rejects(r.cmd('resolve', { ...body, conflictId: 'stale' }), { code: 'ORCHESTRATION_CONFLICT' })
  await assert.rejects(r.cmd('resolve', { ...body, choices: [] }), { code: 'INVALID_RESOLUTION' })
  await assert.rejects(r.cmd('resolve', { ...body, choices: [{ ...body.choices[0], nodeId: 'work3' }] }), {
    code: 'INVALID_RESOLUTION',
  })
  await r.cmd('resolve', body)
  const ready = await r.wait('awaiting_merge_approval')
  assert.equal(ready.orchestration.integration[0].status, 'resolved')
  assert.equal(ready.orchestration.mergeDecisions.length, 1)
  assert.equal(r.calls.length, 3)
  await r.cmd('resolve', body)
  assert.equal(r.calls.length, 3)
  const final = await r.request(`${r.route}/approval`, {
    expectedUpdatedAt: ready.updatedAt,
    idempotencyKey: 'write',
    decision: 'approve',
    gate: 'merge',
    subjectHash: ready.orchestration.subjectHash,
  })
  assert.equal(final.task.orchestration.status, 'completed')
  assert.equal(await readFile(r.original, 'utf8'), baseline.replace('a=0', 'a=1').replace('b=0', 'b=2'))
})

test('native merge / two shared paths and private imports converge before a transitive consumer', async () => {
  const { integrate, integratedFiles } = await import('./merge.mts')
  const { dependencies } = await import('./native.mts')
  const { testOwners } = await import('./repair.mts')
  const nodes = [
    { id: 'l', writeScope: ['config.ts', 'exports.ts', 'left.ts'], dependsOn: [] },
    { id: 'r', writeScope: ['config.ts', 'exports.ts', 'right.ts'], dependsOn: [] },
    { id: 'join', duty: 'integrator', writeScope: ['config.ts', 'exports.ts'], dependsOn: ['l', 'r'] },
    { id: 'view', writeScope: ['view.ts'], dependsOn: ['join'] },
  ]
  const groups = sharedFiles(
    nodes.map((n) => stepFixture(n)),
    [...new Set(nodes.flatMap((n) => n.writeScope))]
  )
  assert.equal(groups.length, 2)
  const initialS = {
      plan: { nodes },
      planHash: 'plan',
      project: { source: { 'config.ts': 'A\nB\nC\n' }, shared: groups },
      nodeStates: {
        l: { status: 'succeeded' },
        r: { status: 'succeeded' },
        join: { status: 'pending' },
        view: { status: 'pending' },
      },
      outputs: {
        l: { files: { 'left.ts': 'L', 'config.ts': 'LA\nB\nLC\n', 'exports.ts': 'export L' } },
        r: { files: { 'right.ts': 'R', 'config.ts': 'RA\nB\nRC\n', 'exports.ts': 'export R' } },
      },
    },
    s: typeof initialS & {
      integration?: { status: string; conflicts: string[] }[]
      outputs: Record<string, { files: Record<string, string> }>
    } = initialS
  assert.equal(integrate(stateFixture(s)), undefined)
  assert.deepEqual(
    required(s.integration, 's.integration').map((g) => [g.status, g.conflicts]),
    [
      ['delegated', 2],
      ['delegated', 1],
    ]
  )
  const staged = dependencies(stateFixture(s), stepFixture(nodes[2]))
  assert.equal(staged['config.ts'].match(/<<<<<<< NEKO:/g).length, 2)
  assert.match(staged['exports.ts'], /<<<<<<< NEKO:/)
  assert.equal(staged['left.ts'], 'L')
  assert.equal(staged['right.ts'], 'R')
  assert.throws(() => integratedFiles(stateFixture(s), new Set(['l'])), { code: 'MERGE_INPUT_MISSING' })
  s.outputs.join = { files: { 'config.ts': 'merged A\nB\nmerged C\n', 'exports.ts': 'export L, R' } }
  s.nodeStates.join.status = 'succeeded'
  assert.equal(integrate(stateFixture(s)), undefined)
  assert.deepEqual(
    { ...dependencies(stateFixture(s), stepFixture(nodes[3])) },
    { 'left.ts': 'L', 'right.ts': 'R', ...s.outputs.join.files }
  )
  assert.deepEqual(testOwners(stateFixture(s), ['exports.ts', 'config.ts']), ['join'])
  assert.deepEqual(testOwners(stateFixture(s), ['left.ts']), ['l'])
  assert.equal(s.outputs.l.files['config.ts'], 'LA\nB\nLC\n')
  assert.equal(s.outputs.r.files['config.ts'], 'RA\nB\nRC\n')
})

test('native merge / a preapproved JS test imports the integrated TypeScript graph', async () => {
  const { testCandidate } = await import('./project.mts')
  const test = 'sample.test.mjs'
  const result = await testCandidate(
    stateFixture({
      policy: { automation: {} },
      project: {
        test,
        baseline: { [test]: 'fixture' },
        source: {
          [test]:
            "import test from 'node:test';import assert from 'node:assert/strict';import {value} from './entry.ts';test('entry',()=>assert.equal(value,42));",
        },
      },
      documents: {
        'entry.ts': "import {n} from './data.ts';export const value:number=n+1;",
        'data.ts': 'export const n:number=41;',
      },
    })
  )
  assert.equal(result.result.status, 'passed', result.result.detail)
})
