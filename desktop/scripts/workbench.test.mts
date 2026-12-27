import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { terminals } from '../terminals.mts'
const { build } = createRequire(new URL('../../frontend/package.json', import.meta.url))('esbuild')
const src = await build({
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
  define: { 'import.meta.env.VITE_API_BASE': 'undefined' },
  stdin: {
    contents:
      "export * from './services/pairLines';export * from './services/observe';export * from './services/taskDiff';",
    resolveDir: fileURLToPath(new URL('../../frontend/src', import.meta.url)),
  },
})
const { arrange, graphPoints, latestSubmission, pairLines, taskDiff, attemptSnapshot, difference, W, H } =
  await import(`data:text/javascript;base64,${Buffer.from(src.outputFiles[0].contents).toString('base64')}`)

const make = () => ({
  orchestration: {
    plan: {
      nodes: [
        { id: 'aggregate', goal: 'join', writeScope: ['file'], dependsOn: ['a', 'b'] },
        ...['a', 'b'].map((id) => ({ id, goal: id, writeScope: ['file'], dependsOn: [] })),
      ],
    },
    nodeStates: { aggregate: { status: 'pending' }, a: { status: 'running' }, b: { status: 'pending' } },
    handoffs: { a: { to: 'new' } },
    project: { source: { file: 'base' } },
    planning: { team: { parallelism: 1 } },
    planVersion: 2,
    selection: { candidates: [] },
    assignments: { a: 'old', b: 'second', aggregate: 'merge' },
    status: 'running',
    attempts: [],
    evidence: [],
    invocations: [
      { id: '1', planVersion: 1, agentId: 'old', nodeId: 'a', status: 'succeeded' },
      {
        id: '2',
        planVersion: 2,
        agentId: 'new',
        nodeId: 'a',
        status: 'running',
        activity: [{ kind: 'read', file: 'file', status: 'running' }],
      },
    ],
  },
})
test('graph / unsorted, parallel, queued, dependency wait and handoff', () => {
  const points = graphPoints(make())
  const [gate, a, b] = points
  assert.equal(a.owner, 'new')
  assert.equal(a.calls.length, 1)
  assert.equal(a.detail, '读取 file')
  assert.match(b.detail, /并发/)
  assert.match(gate.detail, /等待/)
  const { positions } = arrange(points)
  for (const p of positions)
    for (const d of p.p.deps) assert(p.x >= positions.find((n: { p: { id: string } }) => n.p.id === d).x + W)
  for (const p of positions)
    for (const q of positions) if (p !== q) assert(Math.abs(p.x - q.x) >= W || Math.abs(p.y - q.y) >= H)
})
test('graph / plan absent, bad references, pending approvals and blocked writeback', () => {
  const task: ReturnType<typeof make> & { writebackIssue?: string } = make(),
    s = task.orchestration
  s.status = 'awaiting_approval'
  assert.equal(graphPoints(task)[2].detail, '待确认计划')
  task.writebackIssue = '暂停写回'
  assert.equal(graphPoints(task).at(-1).detail, '暂停写回')
  s.plan.nodes[0].dependsOn = ['aggregate', 'missing']
  assert.equal(arrange(graphPoints(task)).positions.length, 4)
  Reflect.deleteProperty(s, 'plan')
  assert.equal(graphPoints(task).length, 1)
})
test('diff / follow completion time across concurrent writers, ignore unfinished and preserve legacy fallback', () => {
  const a = { files: { a: 'latest' }, endedAt: '2026-01-01T01:20:30.091Z' },
    b = { files: { b: 'early' }, endedAt: '2026-01-01T01:20:30.005Z' }
  assert.equal(latestSubmission([a, b, { endedAt: '2026-01-01T01:20:31.000Z' }]), a)
  assert.equal(latestSubmission([b, a]), a)
  assert.equal(latestSubmission([{ files: {} }, { files: {}, id: 'last' }]).id, 'last')
  assert.equal(latestSubmission([]), undefined)
})
test('diff / shared file repairs use the previous version of this step only', () => {
  const s = {
    ...make().orchestration,
    attempts: ['a', 'b', 'a'].map((nodeId, i) => ({
      nodeId,
      id: String(i),
      agentId: nodeId,
      planVersion: 2,
      files: { file: `v${i}` },
    })),
  }
  assert.equal(attemptSnapshot(s, '2', 'a').project.source.file, 'v0')
  assert.equal(attemptSnapshot(s, '1', 'b').project.source.file, 'base')
})
const file = (from: string | null, to: string | null) =>
  taskDiff({ project: { source: from == null ? {} : { file: from } }, documents: { file: to } }).files[0]
test('diff / mixed replacement with asymmetric lines, no newline, add/delete, empty', () => {
  for (const [a, b] of [
    ['a\nb\nc', 'A\nB'],
    ['hello', 'world\n'],
    ['one\n', 'one'],
    [null, 'a\nb\n'],
    ['a\nb\n', null],
    [null, ''],
    ['', null],
  ]) {
    type Side = { content: string; noNewline?: boolean; oldLine?: number; newLine?: number }
    const { rows }: { rows: Array<{ old?: Side; new?: Side }> } = pairLines(file(a, b))
    for (const [key, expected] of [
      ['old', a],
      ['new', b],
    ] as const) {
      const side = rows.map((r) => r[key]).filter((r) => !!r)
      assert.deepEqual(
        side.map((r) => r[`${key}Line`]),
        side.map((_, i) => i + 1)
      )
      assert.equal(side.map((r) => r.content + (r.noNewline ? '' : '\n')).join(''), expected ?? '')
    }
  }
  assert.deepEqual(difference('price=123', 'price=153'), ['price=1', '2', '3'])
})
test('diff / multiple hunks, 3,000-line rewrite and correct terminal line numbers', () => {
  const a = Array.from({ length: 3000 }, (_, i) => `x${i}`)
  const b = a.slice()
  b[5] = 'y'
  b[2802] = 'z'
  assert.equal(pairLines(file(a.join('\n'), b.join('\n'))).changes.length, 2)
  const before = performance.now()
  const { rows } = pairLines(file(`${a.join('\n')}\n`, `${a.map((x) => `new${x}`).join('\n')}\n`))
  console.log('3k rewrite ms', Math.round(performance.now() - before))
  assert.equal(rows.length, 3001)
  assert.equal(rows.at(-1).new.newLine, 3000)
})
test('local PTYs / reject invalid slots and do not resurrect stopped pending starts', async () => {
  const t = terminals(
    () => {
      throw Error('invalid')
    },
    () => {}
  )
  await assert.rejects(t.invoke({ id: 't', slot: '1', op: 'start' }), /编号/)
  const p = terminals(
    () => ({}),
    () => {}
  )
  const opening = p.invoke({ id: 't', slot: 1, op: 'start' })
  await p.invoke({ id: 't', slot: 1, op: 'stop' })
  assert.equal(await opening, null)
})

test('terminal reattach keeps 50000 short lines, bounds larger chunks and isolates the tail', async () => {
  const { TerminalTail } = await import('../terminals.mts')
  const history = new TerminalTail()
  for (let i = 0; i < 50000; i++) history.append(`终端输出 ${i}\r\n`)
  assert.ok(history.snapshot().startsWith('终端输出 0\r\n'))
  assert.ok(history.snapshot().endsWith('终端输出 49999\r\n'))
  assert.equal(history.snapshot().split('\n').length, 50001)
  const small = new TerminalTail(32)
  small.append('a'.repeat(100000))
  small.append('b'.repeat(12))
  assert.equal(small.snapshot(), 'a'.repeat(20) + 'b'.repeat(12))
})
