import { stateFixture } from '../src/orchestration/sparseFixture.mjs'
import type { Invocation } from './verification-evidence.mjs'
import { unpackTask } from './verification-evidence.mjs'
// Held-out tests. Only inspect completed runs, using the same restricted test process.
import { DatabaseSync } from 'node:sqlite'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { generateSuite, generatedTestFile } from '../src/orchestration/generatedTests.mjs'
import { testCandidate } from '../src/orchestration/project.mjs'
import { projects } from './cross-projects.mjs'

const dir = process.argv[2]
const json = async (f: string) => JSON.parse(await readFile(path.join(dir, f), 'utf8'))
const { name, version, original } = await json('baseline.json')
assert(Object.hasOwn(projects, name))
const spec = projects[String(name)]
assert.equal(spec.version, version)
const db = new DatabaseSync(path.join(dir, 'orchestration.sqlite'), { readOnly: true })
const [row] = db.prepare('select body from core_tasks').all()
const s = unpackTask(db, row.body).orchestration
assert.equal(s.status, 'completed')
assert.equal(s.testResult.status, 'passed')
assert.equal(s.buildResult.status, 'passed')
assert.equal(
  new Set(
    s.invocations
      .filter((i: Invocation) => i.kind === 'execution' && i.status === 'succeeded')
      .map((i: Invocation) => i.agentId)
  ).size,
  3
)
const after = await json('after.json')
assert.deepEqual(Object.keys(after).sort(), [...Object.keys(original), ...spec.files].sort())
const inputs: Record<string, string> = {}
for (const f of Object.keys(after)) {
  const data = await readFile(path.join(dir, 'site', f))
  assert.equal(createHash('sha256').update(data).digest('hex'), after[f])
  if (Object.hasOwn(original, f)) assert.equal(after[f], original[f])
  else assert.equal(data.toString(), s.documents[f])
  const key = f.split(path.sep).join('/')
  if ([...spec.files, ...spec.references].includes(key)) inputs[key] = data.toString()
}
const totals: Record<string, { calls: number; tokens: number }> = {}
for (const i of s.invocations) {
  totals[i.agentId] ??= { calls: 0, tokens: 0 }
  const r = totals[i.agentId]
  r.calls++
  if (i.usage) r.tokens += i.usage.input + i.usage.output
}
assert.equal(Object.keys(inputs).length, spec.files.length + spec.references.length)
const initialSummary = {
    name,
    version,
    files: Object.keys(original).length,
    status: s.status,
    build: s.buildResult.status,
    cases: s.testResult.cases,
    totals,
    approvals: s.approvals.map((a: { gate: string }) => a.gate),
    checks: [] as { status: string }[],
  },
  summary: typeof initialSummary & { detail?: string } = initialSummary
if (spec.browser) {
  const shots = s.testResult.screenshots
  assert.equal(shots.length, 8)
  for (const [i, shot] of shots.entries()) {
    assert.equal(shot.status, 'passed')
    const data = db.prepare('select jpeg from core_screenshots where image_id=?').get(shot.imageId)?.jpeg
    assert(data instanceof Uint8Array)
    assert.equal(createHash('sha256').update(data).digest('hex'), shot.imageId)
    await writeFile(path.join(dir, `shot-${i}.jpg`), data)
  }
  const click = ['click', '#generate'],
    fill = (x: string) => ['fill', '#content', x]
  const cases = [
    [[fill('中文 café'), click, fill('短文本'), click], '已生成', 1],
    [[fill('x'), click, fill('   '), click], '输入无效', 0],
    [[fill('示'.repeat(120)), click], '已生成', 1],
    [[fill('x'.repeat(121)), click], '输入无效', 0],
    [[fill('Example'), click, ['click', '#reset']], '待输入', 0],
  ].map(([input, text, count], i) => ({
    kind: 'browser',
    id: `extra-${i}`,
    file: 'index.html',
    input,
    expected: [
      ['count', '#preview svg', count],
      ['text', '#status', text],
      ...(count ? [['visible', '#preview svg']] : []),
    ],
  }))
  const out = path.join(dir, 'mobile')
  await mkdir(out, { recursive: true })
  await writeFile(path.join(out, 'mobile-input.json'), JSON.stringify({ inputs, cases }))
} else {
  const samples: Array<[fileIndex: number, method: string, args: unknown[], expected: unknown]> =
    name === 'ms'
      ? [
          [0, 'duration', [' 1.25 h '], 4500000],
          [0, 'duration', ['0.5ms'], null],
          [0, 'duration', [false], null],
          [0, 'duration', [-5], null],
          [1, 'clock', [360061007], '100:01:01.007'],
          [1, 'clock', [0], '00:00:00.000'],
          [1, 'clock', [1.2], ''],
          [
            2,
            'schedule',
            [[0, ' 2m ', '3.5s', null, -9, 'oops', 6]],
            { total: 123506, label: '00:02:03.506', invalid: [3, 4, 5] },
          ],
          [2, 'schedule', [null], { total: 0, label: '00:00:00.000', invalid: [] }],
          [
            2,
            'schedule',
            [[1, Number.MAX_SAFE_INTEGER, 2]],
            { total: 3, label: '00:00:00.003', invalid: [1] },
          ],
        ]
      : [
          [0, 'recent', [['a', 'b', 'a', 'c', ' b ', null, ' '], 2], ['b', 'c']],
          [0, 'recent', [['A', 'a', 'A'], 5], ['A', 'a']],
          [0, 'recent', [['x'], 1.5], []],
          [0, 'recent', [null, 2], []],
          [0, 'recent', [['a', 'b', 'a'], 1], ['a']],
          [1, 'caption', [['可读', 'C++']], '1. 可读\n2. C++'],
          [1, 'caption', [[]], ''],
          [
            2,
            'history',
            [['0', '1', '2', '3', '4', '5', '6']],
            { entries: ['6', '5', '4', '3', '2'], text: '1. 6\n2. 5\n3. 4\n4. 3\n5. 2' },
          ],
          [2, 'history', [[' x ', 1, 'X', 'x'], 2], { entries: ['x', 'X'], text: '1. x\n2. X' }],
          [2, 'history', [[], 0], { entries: [], text: '' }],
        ]
  const raw = samples.map(([i, fn, args, y], j) => ({
    criterion: 1,
    title: `holdout-${j}`,
    kind: 'call',
    file: spec.files[i],
    input: JSON.stringify([fn, ...args]),
    expected: JSON.stringify(y),
  }))
  const suite = generateSuite(raw, spec, [1])
  const { result } = await testCandidate(
    stateFixture({
      project: { ...spec, source: inputs, suite, test: generatedTestFile },
      policy: { automation: {} },
    }),
    AbortSignal.timeout(35000)
  )
  summary.checks = result.cases ?? []
  if (result.status !== 'passed') {
    summary.detail = result.detail
    process.exitCode = 1
  }
}
db.close()
await writeFile(path.join(dir, 'verification.json'), JSON.stringify(summary, null, 2))
console.log(
  name,
  summary.totals,
  summary.cases.length,
  summary.checks.filter((c) => c.status === 'passed').length,
  summary.detail
)
