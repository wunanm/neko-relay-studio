// Offline paired control. The member is scripted, the API, approvals, SQLite,
// tool protocol, native workspace, compilation, tests and writeback are real.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fixture, tasks, waitFor } from '../src/orchestration/fixture.mjs'

const deps = path.resolve(import.meta.dirname, '../../frontend/node_modules')
const sha = (text: string | Uint8Array) => createHash('sha256').update(text).digest('hex')

const upstream: Array<[string, string[], string, string, ...[unknown, unknown][]]> = [
  [
    'ms',
    ['index.js'],
    'Normalize a list of durations into a total in ms',
    'items=>items.reduce((n,v)=>n+(typeof v==="string"?lib(v)||0:0),0)',
    [['2m', '1s', 'invalid'], 121000],
    [[], 0],
  ],
  [
    'yallist',
    ['yallist.js', 'iterator.js'],
    'Keep a bounded list with newest entries first',
    'items=>{const q=new lib();for(const v of items){q.unshift(v);if(q.length>3)q.pop()}return q.toArray()}',
    [
      [1, 2, 3, 4],
      [4, 3, 2],
    ],
    [[], []],
  ],
  [
    'semver',
    ['semver.js'],
    'Return the newest stable release or null',
    'items=>lib.maxSatisfying(items.filter(x=>lib.valid(x)),"*")',
    [['1.2.0', '1.10.0', '2.0.0-rc.1', 'bad'], '1.10.0'],
    [['dev'], null],
  ],
  [
    'picocolors',
    ['picocolors.js'],
    'Use ANSI color only when enabled by the caller',
    'enabled=>lib.createColors(enabled).green("ready")',
    [true, '\x1b[32mready\x1b[39m'],
    [false, 'ready'],
  ],
  [
    'js-tokens',
    ['index.js'],
    'Count only comments outside string literals',
    'src=>Array.from(src.matchAll(lib.default),m=>lib.matchToToken(m)).filter(t=>t.type==="comment").length',
    ['const x="//"; // yes\n/* ok */', 2],
    ['"/*no*/"', 0],
  ],
]
async function tree(root: string, prefix = ''): Promise<Record<string, string>> {
  const entries = await readdir(path.join(root, prefix), { withFileTypes: true })
  const result: Record<string, string> = {}
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const file = prefix + entry.name
    if (entry.isDirectory()) Object.assign(result, await tree(root, `${file}/`))
    else {
      assert.ok(entry.isFile())
      result[file] = sha(await readFile(path.join(root, file)))
    }
  }
  return result
}
async function nodeCase(
  workspace: string,
  [project, references, goal, implementation, ...cases]: (typeof upstream)[number]
) {
  const file = 'feature.cjs',
    test = 'contract.test.cjs'
  await cp(path.join(deps, project), workspace, { recursive: true })
  const { version } = JSON.parse(await readFile(path.join(workspace, 'package.json'), 'utf8'))
  const body = `const lib=require("./${references[0]}");\nmodule.exports=${implementation};\n`
  const testSource =
    'const test=require("node:test"),assert=require("node:assert/strict"),run=require("./' +
    file +
    '");\n' +
    cases
      .map(
        ([v, w], i) =>
          'test("case ' +
          i +
          '",()=>assert.deepEqual(run(' +
          JSON.stringify(v) +
          '),' +
          JSON.stringify(w) +
          '));'
      )
      .join('\n') +
    '\n'
  await writeFile(path.join(workspace, test), testSource)
  return {
    project,
    version,
    goal,
    planning: { test, references },
    outputs: { [file]: body },
    expected: cases.length,
  }
}
async function languages(workspace: string, sources: string) {
  const go = 'go/ordinals.go',
    rust = 'rs/src/lib.rs'
  await cp(path.join(sources, 'go-humanize@v1.0.1'), path.join(workspace, 'go'), { recursive: true })
  await cp(path.join(sources, 'hexf-parse-0.2.1'), path.join(workspace, 'rs'), { recursive: true })
  // Module caches are read-only. Grant write permission only on the isolated
  // copy of the two approved business files, never on the original sources.
  for (const file of [go, rust]) await chmod(path.join(workspace, file), 0o644)
  const read = (name: string) => readFile(path.join(workspace, name), 'utf8')
  const goText = await read(go),
    rustText = await read(rust)
  assert.equal(sha(goText), 'aac3d5ceefd8044baae1f3deb76613470c7eb94fc26af1ea51cec93f8eab075f')
  assert.equal(sha(rustText), '511b164642efe470e88323b8afe0274e797805ff2441f0173b5b005ad4b4d1b1')
  await writeFile(
    path.join(workspace, 'go/rank_test.go'),
    'package humanize\nimport "testing"\nfunc TestRank(t *testing.T){if Rank(0)!="-"||Rank(21)!="21st"{t.Fatal("rank")}}\n'
  )
  await mkdir(path.join(workspace, 'rs/tests'))
  await writeFile(
    path.join(workspace, 'rs/tests/finite.rs'),
    'use hexf_parse::strict;\n#[test] fn finite(){assert_eq!(strict("0x1p2"),Some(4.0));assert_eq!(strict("0x1_0p2"),None);}\n'
  )
  const outputs = {
    [go]:
      goText +
      '\n// Rank formats positive positions only.\nfunc Rank(n int) string {\n\tif n < 1 {\n\t\treturn "-"\n\t}\n\treturn Ordinal(n)\n}\n',
    [rust]: rustText.replace(
      '#[test]',
      'pub fn strict(input: &str) -> Option<f64> {\n    parse_hexf64(input, false).ok().filter(|v| v.is_finite())\n}\n\n#[test]'
    ),
  }
  return {
    project: 'go-humanize + hexf-parse',
    version: '1.0.1 + 0.2.1',
    goal: 'Add Rank and strict without changing existing tests',
    outputs,
    planning: {
      adapter: 'mixed',
      targets: [
        { id: 'go', root: 'go' },
        { id: 'rust', root: 'rs' },
      ],
    },
    expected: 40,
  }
}
async function run(
  spec: (root: string) => Promise<{
    goal: string
    project: string
    version: string
    outputs: Record<string, string>
    planning: { test?: string; references?: string[]; targets?: object[] }
    expected: number
  }>,
  native: boolean
) {
  const root = await mkdtemp(path.join(tmpdir(), 'neko-pair-'))
  const cleanups: (() => Promise<void>)[] = []
  try {
    const { goal, project, version, outputs, planning, expected } = await spec(root)
    const before = await tree(root),
      files = Object.keys(outputs)
    const agent = {
      agentId: 'author',
      modelId: 'scripted',
      health: { status: 'available' },
      capabilities: { tags: ['text'] },
      async run({ kind }: { kind: string }) {
        if (kind === 'planner')
          return {
            status: 'succeeded',
            summary: JSON.stringify({
              strategy: 'team',
              deliverable: 'project',
              taskType: 'integration',
              difficulty: 'medium',
              why: goal,
              acceptance: [goal],
              steps: [{ slot: 1, duty: 'developer', files, goal, after: [] }],
            }),
          }
        assert.equal(native, false)
        return {
          status: 'succeeded',
          summary: JSON.stringify({ tool: 'write', path: files[0], content: outputs[files[0]], done: true }),
        }
      },
      async runNative({
        native: ctx,
      }: {
        native: { workspacePath: string; onThread: (id: string) => void }
      }) {
        assert.ok(native)
        assert.notEqual(ctx.workspacePath, root)
        ctx.onThread('fixture')
        for (const file of files) await writeFile(path.join(ctx.workspacePath, file), outputs[file])
        return { status: 'succeeded', summary: 'implemented' }
      },
    }
    const { request, desktopProject, input } = await fixture(
      {
        after: (fn) => {
          cleanups.push(fn)
        },
      },
      null,
      { localAgents: [agent] }
    )
    const { task } = await request(
      tasks,
      {
        ...input,
        title: project,
        command: goal,
        workspacePath: root,
        mode: 'smart',
        planning: { engineering: true, native, files, ...planning },
        selection: { candidates: ['author'] },
        team: { mode: 'fixed', roles: { author: 'developer' }, size: 1, parallelism: 1, alternates: [] },
        automation: { maxReworks: 1, autoDeliver: false },
        budgets: { maxCalls: 6, maxWallMs: 240000 },
      },
      201
    )
    const id = task.id,
      route = `${tasks}/${id}`
    const approve = (t: { updatedAt: string }, gate: string, extra: object) =>
      desktopProject({
        action: 'approval',
        id,
        body: { decision: 'approve', gate, expectedUpdatedAt: t.updatedAt, idempotencyKey: gate, ...extra },
      })
    const proposed = await waitFor(request, route, 'awaiting_approval', 30000)
    const { planVersion, planHash } = proposed.orchestration
    await approve(proposed, 'plan', { planHash, planVersion })
    const ready = await waitFor(request, route, 'awaiting_merge_approval', 240000)
    const { testResult, subjectHash } = ready.orchestration
    assert.equal(testResult.status, 'passed')
    assert.deepEqual(await tree(root), before)
    await approve(ready, 'merge', { subjectHash })
    const done = await waitFor(request, route, 'completed')
    const { current: c } = await request(`${route}/comparison`)
    assert.equal(c.origin, 'simulation')
    assert.equal(c.execution, native ? 'native' : 'snapshot')
    assert.equal(c.billedMicros, null)
    assert.equal(c.first, true)
    assert.equal(c.adjustments, 0)
    assert.equal(c.reworks, 0)
    assert.equal(c.approvals, 2)
    const ledger = (await request(`${route}/ledger`)).ledger
    assert.equal(ledger.length, done.orchestration.invocations.length)
    const after = await tree(root)
    for (const file of files) {
      assert.equal(await readFile(path.join(root, file), 'utf8'), outputs[file])
      assert.notEqual(after[file], before[file])
      assert.equal(after[file], sha(ready.orchestration.documents[file]))
    }
    assert.deepEqual(after, { ...before, ...Object.fromEntries(files.map((f) => [f, after[f]])) })
    if (planning.test) {
      const log = execFileSync(process.execPath, ['--test', '--test-reporter=tap', planning.test], {
        cwd: root,
        encoding: 'utf8',
        windowsHide: true,
      })
      assert.ok(log.includes(`# pass ${expected}`))
    } else {
      assert.equal(testResult.passed, expected)
      assert.deepEqual(
        testResult.targets.map((t: { passed: number }) => t.passed),
        [33, 7]
      )
    }
    return {
      project,
      version,
      execution: c.execution,
      origin: c.origin,
      before: sha(JSON.stringify(before)),
      after: sha(JSON.stringify(after)),
      status: 'completed',
      elapsedMs: c.elapsedMs,
      first: c.first,
      approvals: c.approvals,
      adjustments: c.adjustments,
      reworks: c.reworks,
      calls: c.calls,
      tokens: c.tokens,
      billedMicros: c.billedMicros,
      passed: expected,
      targets: testResult.targets,
    }
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup()
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  }
}
const [output, source] = process.argv.slice(2)
const rows = []
// Counterbalance execution order. Each pair uses new directories, author,
// store and review session for both paths, without discarding the cold runs.
for (let round = 1; round <= 4; round++)
  for (const [i, item] of upstream.entries()) {
    const pair = []
    for (const native of (i + round) % 2 ? [false, true] : [true, false]) {
      const r = await run((root) => nodeCase(root, item), native)
      console.log(round, r.project, r.execution, r.elapsedMs, r.passed)
      pair.push(r)
      rows.push({ round, ...r })
    }
    assert.equal(pair[0].before, pair[1].before)
    assert.equal(pair[0].after, pair[1].after)
  }
if (source) {
  const mixed = await run((root) => languages(root, path.resolve(source)), true)
  console.log(mixed.project, mixed.elapsedMs, mixed.passed)
  rows.push(mixed)
}
if (output)
  await writeFile(
    output,
    `${JSON.stringify({ node: process.versions.node, platform: process.platform, rows }, null, 2)}\n`
  )
