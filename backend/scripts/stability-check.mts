import { required } from '../src/required.mts'
import type { Invocation, PlanNode } from './verification-evidence.mts'
import { unpackTask } from './verification-evidence.mts'
// Post-delivery, independent checks. No source writes or callback into the scheduler.
import { DatabaseSync } from 'node:sqlite'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import assert from 'node:assert/strict'
import { verificationBrowser } from './verification-browser.mts'
import { root, scenarios } from './stability-projects.mts'
import { generateSuite } from '../src/orchestration/generatedTests.mts'
import { testCandidate } from '../src/orchestration/project.mts'
import { pythonCheck } from '../src/orchestration/pythonCheck.mts'
import { projectTree } from '../src/orchestration/projectScripts.mts'
import { runProject } from '../src/orchestration/runProject.mts'

const [dir, name] = process.argv.slice(2)
const site = path.join(dir, 'site')
const db = new DatabaseSync(path.join(dir, 'orchestration.sqlite'), { readOnly: true })
const { orchestration: s } = unpackTask(db, db.prepare('SELECT body FROM core_tasks').get()?.body)
db.close()
assert.equal(s.status, 'completed')
assert(Object.hasOwn(scenarios, name))
const spec: (typeof scenarios)[keyof typeof scenarios] & { live?: object; python?: boolean } =
    scenarios[name as keyof typeof scenarios],
  files = spec.files
const initialReport = { actors: [] as string[], generated: s.project.suite.cases.length },
  report: typeof initialReport & {
    probes?: number
    annotationsAndImports?: boolean
    importsAndFrozenInput?: boolean
    strict?: boolean
    requests?: number[]
    views?: number
  } = initialReport
const signal = AbortSignal.timeout(180000)
for (const file of files) {
  assert.equal(await readFile(path.join(site, file), 'utf8'), s.documents[file])
  const id = s.plan.nodes.find((n: PlanNode) => n.writeScope.includes(file)).id
  const call = s.invocations.find(
    (c: Invocation) =>
      c.nodeId === id && c.kind === 'execution' && c.status === 'succeeded' && c.agentId === s.assignments[id]
  )
  assert(call, `Missing execution receipt ${id}`)
  report.actors.push(call.agentId)
}
assert.equal(new Set(report.actors).size, 3)
const token = randomUUID().slice(0, 8)
if (!spec.live) {
  const a = `${token}@sample.dev`
  const probes: Array<
    [
      fileIndex: number,
      input: [method: string, ...args: unknown[]],
      expected: unknown,
      kind?: 'call' | 'throws',
    ]
  > = spec.python
    ? [
        [
          0,
          ['ordered', ['1.0', 'bad', '1.0.0', '1.0rc2', '1.0.post2', '1.0.dev1', null, 11, '1!0.1']],
          ['1!0.1', '1.0.post2', '1.0', '1.0rc2', '1.0.dev1'],
        ],
        [0, ['ordered', null], []],
        [1, ['label', null, 0], '暂无稳定版'],
        [1, ['label', '1.2', 27], '最新稳定版 1.2（共 27 个）'],
        [2, ['report', ['2.0a1', '3.dev0', 'bad']], { stable: [], latest: null, label: '暂无稳定版' }],
        [
          2,
          ['report', ['v2.9', '2.10', '2.10.0', '2.11rc1', '2.10+LINUX', '2.10.post1']],
          {
            stable: ['2.10.post1', '2.10+linux', '2.10', '2.9'],
            latest: '2.10.post1',
            label: '最新稳定版 2.10.post1（共 4 个）',
          },
        ],
      ]
    : [
        [0, ['normalize', `  ${a.toUpperCase()}  `], a],
        [0, ['normalize', 'a..b@example.org'], null],
        [0, ['normalize', 42], null],
        [1, ['summary', 13, 8, 0], '有效 13，错误 8，重复 0'],
        [1, ['summary', 1, 0.5, 3], 'RangeError', 'throws'],
        [1, ['summary', -1, 0, 2], 'RangeError', 'throws'],
        [2, ['inspect', false], { emails: [], invalid: [], duplicates: [], label: '有效 0，错误 0，重复 0' }],
        [
          2,
          ['inspect', [null, a.toUpperCase(), ' A@example.org ', a, {}, a]],
          {
            emails: [a, 'a@example.org'],
            invalid: [0, 4],
            duplicates: [3, 5],
            label: '有效 2，错误 2，重复 2',
          },
        ],
      ]
  const raw = probes.map(([i, input, value, kind = 'call'], n) => ({
    file: files[i],
    criterion: 1,
    title: `independent ${n}`,
    kind,
    input: JSON.stringify(input),
    expected: kind === 'call' ? JSON.stringify(value) : value,
  }))
  const project = { ...s.project, suite: generateSuite(raw, s.project, [1]) }
  const { result } = spec.python
    ? await pythonCheck({ ...s, project }, signal, process.env.NEKO_TEST_PYTHON)
    : await testCandidate({ ...s, project }, signal)
  assert(result)
  assert.equal(result.status, 'passed', result.detail)
  report.probes = probes.length
  if (spec.python) {
    const check = `
import ast, importlib, pathlib, sys
sys.path.insert(0,str(pathlib.Path.cwd()))
for index, filename in enumerate(sys.argv[1:]):
    tree=ast.parse(pathlib.Path(filename).read_text(encoding='utf8'))
    imports=set()
    for n in ast.walk(tree):
        if isinstance(n,ast.ImportFrom) and n.level:
            assert n.level==1
            imports.update([n.module] if n.module else [a.name for a in n.names])
        elif isinstance(n,(ast.Import,ast.ImportFrom)):
            roots=[n.module] if isinstance(n,ast.ImportFrom) else [a.name for a in n.names]
            assert all(r.split('.')[0] in sys.stdlib_module_names for r in roots)
    name=['ordered','label','report'][index]
    fn=next(n for n in tree.body if isinstance(n,ast.FunctionDef) and n.name==name)
    assert fn.returns and all(arg.annotation for arg in fn.args.args)
    if index==1:
        continue
    assert 'version' in imports
    if index==2:
        assert {'release_label','release_order'}<=imports
    values=['3.2rc1','1.0','bad','2.10','2.9','1.0.0',None]
    before=values.copy()
    getattr(importlib.import_module(filename[:-3].replace('/','.')),name)(values)
    assert values==before
`
    assert(process.env.NEKO_TEST_PYTHON)
    execFileSync(process.env.NEKO_TEST_PYTHON, ['-I', '-B', '-S', '-c', check, ...files], {
      cwd: site,
      windowsHide: true,
      stdio: 'inherit',
      timeout: 20000,
      env: { SystemRoot: process.env.SystemRoot, TEMP: dir, TMP: dir },
    })
    report.annotationsAndImports = true
  } else {
    const check = String.raw`
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
const files=process.argv.slice(1);
const [validate,,entry]=await Promise.all(files.map(f=>readFile(f,'utf8')));
assert.match(validate,/from\s*['"][^'"]*\/v4\/core\/regexes\.ts['"]/);
for(const m of ['validate','summary'])assert(entry.includes('/'+m+'.ts'));
const {inspect}=await import('./'+files[2]);
const values=Object.freeze(['A@sample.dev','bad',null,'B@example.com','a@sample.dev']);
assert.deepEqual(inspect(values).emails,['a@sample.dev','b@example.com']);
`
    execFileSync(
      process.execPath,
      [
        '--experimental-strip-types',
        '--permission',
        `--allow-fs-read=${site}`,
        '--input-type=module',
        '-e',
        check,
        ...files,
      ],
      {
        cwd: site,
        windowsHide: true,
        stdio: 'inherit',
        timeout: 20000,
        env: { SystemRoot: process.env.SystemRoot },
      }
    )
    report.importsAndFrozenInput = true
  }
  if (!spec.python) {
    execFileSync(
      process.execPath,
      [
        path.join(root, 'frontend/node_modules/typescript/bin/tsc'),
        '--noEmit',
        '--strict',
        '--target',
        'ES2022',
        '--module',
        'ESNext',
        '--moduleResolution',
        'bundler',
        '--allowImportingTsExtensions',
        '--skipLibCheck',
        ...files,
      ],
      { cwd: site, windowsHide: true, stdio: 'inherit', timeout: 40000 }
    )
    report.strict = true
  }
} else {
  const viewer = verificationBrowser(root)
  const value = `A<em>${token}</em>`
  const cases = [
    {
      id: 'store',
      input: [
        ['fill', '#name', `  ${value}  `],
        ['fill', '#qty', '7'],
        ['click', '#save'],
      ],
      expected: [
        ['text', '#status', '已保存'],
        ['text', '#rows', value],
        ['text', '#rows', '7'],
        ['value', '#name', ''],
        ['value', '#qty', ''],
      ],
    },
    {
      id: 'reload',
      input: [],
      expected: [
        ['text', '#status', '就绪'],
        ['text', '#rows', value],
      ],
    },
  ].map((c) => ({ ...c, file: files[1], kind: 'browser' }))
  const options = { protectedPaths: [] }
  const project = { ...s.project, tree: await projectTree(site, s.project.live, options), suite: { cases } }
  const state = { ...s, project, localCheckAt: new Date().toISOString() }
  const requests: number[] = []
  const browser = async (params: Parameters<typeof viewer.browser>[0] & { endpoints: { web: string } }) => {
    const api = `${params.endpoints.web}/api/stock`
    const request = async (data?: object) => {
      const res = await fetch(api, {
        signal,
        redirect: 'error',
        ...(data && {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(data),
        }),
      })
      requests.push(res.status)
      return res
    }
    if (!requests.length) {
      for (const body of [
        { name: '  ', qty: 1 },
        { name: value, qty: 0 },
        { name: value, qty: 1.5 },
        { name: false, qty: 2 },
      ]) {
        const res = await request(body)
        assert.equal(res.status, 400)
        assert(res.body)
        await res.body.cancel()
      }
      assert.deepEqual(await (await request()).json(), [])
    }
    const view = await viewer.browser(params)
    const rows = await (await request()).json()
    assert.equal(rows.length, params.item.id === 'store' && params.viewport.width === 1280 ? 1 : 2)
    assert(rows.every((r: { name: string; qty: number }) => r.name === value && r.qty === 7))
    return view
  }
  try {
    const { result, projectRun, images } = await runProject({
      root: site,
      options,
      state,
      signal,
      browser,
      progress() {},
    })
    assert(projectRun)
    assert.equal(projectRun.status, 'passed', projectRun.detail ?? result?.detail)
    report.requests = requests
    assert(result?.screenshots && images)
    report.views = result.screenshots.length
    assert.equal(report.views, 4)
    for (const view of result.screenshots)
      await writeFile(
        path.join(dir, `${view.caseId}-${view.width}.jpg`),
        required(images.get(required(view.imageId, 'image id')), 'image')
      )
  } finally {
    await viewer.close()
  }
}
console.log('independent pass', name, report)
await writeFile(path.join(dir, 'audit.json'), JSON.stringify(report, null, 2))
