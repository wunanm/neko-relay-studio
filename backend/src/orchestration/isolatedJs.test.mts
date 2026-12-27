import { stepFixture, stateFixture } from './sparseFixture.mts'
import { required } from '../required.mts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { captureBaseline } from './workspace/baseline.mts'
import { isolatedTests } from './isolatedJs.mts'
import { discoveryAccess } from './exploration.mts'
import { testCandidate } from './project.mts'
import { toolStep, toolPermissions } from './engineering.mts'

const suite = (
  ...cases: { kind?: string; expected: unknown; input?: unknown; [field: string]: unknown }[]
) => ({
  source: JSON.stringify(cases),
  cases: cases.map((row, i) => ({
    id: String(i),
    kind: 'call',
    title: `case ${i}`,
    file: 'main.ts',
    input: ['run'],
    ...row,
  })),
})
const execute = (
  code: string,
  spec: ReturnType<typeof suite>,
  signal: AbortSignal = new AbortController().signal
) => isolatedTests({ 'main.ts': code }, spec, signal)
test('探索自测 / 纯函数、异步、异常、独立上下文及文本核对，宿主保留预期值', async () => {
  const result = await execute(
    [
      'let i=0;export async function run(n:number){',
      'if(n<0)throw new RangeError();',
      'return [++i,n,typeof process,typeof globalThis.require,typeof fetch,typeof WebSocket,typeof Buffer,typeof workerData]}',
    ].join('\n'),
    suite(
      ...[1, 2].map((n) => ({ input: ['run', n], expected: [1, n, ...Array(6).fill('undefined')] })),
      { kind: 'throws', input: ['run', -1], expected: 'RangeError' },
      { kind: 'contains', expected: 'number' },
      { kind: 'excludes', expected: 'secret-value' }
    )
  )
  assert.equal(result.status, 'passed', JSON.stringify(result))
  assert.equal(result.tests, 5)
  assert.equal(result.engine, 'QuickJS WASM')
  assert.equal((await execute('export const run=()=>1', suite({ expected: 2 }))).status, 'failed')
})
test('探索自测 / 外部依赖、无限循环、悬挂 Promise、取消与缺少授权均失败关闭', async () => {
  const spec = suite({ expected: 0 })
  for (const code of [
    "import fs from 'node:fs';export const run=()=>fs?0:1",
    "export function run(){const id='node:fs';return require(id)?0:1}",
    "export async function run(){const id='node:fs';return await import(id)?0:1}",
    'export const run=()=>{while(true){}}',
    'export const run=()=>new Promise(()=>{})',
    'export const run=()=>NaN',
    'export const run=()=>undefined',
  ])
    assert.equal((await execute(code, spec)).status, 'failed', code)
  const c = new AbortController()
  const work = execute('export const run=()=>{while(true){}}', spec, c.signal)
  setTimeout(() => c.abort(), 40)
  await assert.rejects(work, { name: 'AbortError' })
  await assert.rejects(testCandidate(stateFixture({ planning: { discovery: {} } })), {
    code: 'INVALID_EXPLORATION',
  })
})
test('探索读取 / 仅使用不可变的授权源码，搜索、构建与自测共享限制且不得修改额外路径', async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'neko-b0-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const root = path.join(home, 'project'),
    pool = path.join(home, 'base')
  await mkdir(root)
  await mkdir(pool)
  for (const [file, body] of Object.entries({
    'main.ts': 'export const run=()=>0',
    'inc.ts': 'export function increment(n:number){return n+1}',
    'a.test.js': 'increment()',
    'denied.js': 'increment()',
    'private.js': 'const password="increment"',
    'meta.json': '"increment"',
  }))
    await writeFile(path.join(root, file), body)
  const receipt = await captureBaseline(root, pool)
  const spec = suite({ input: ['run', 2], expected: 3 })
  const workspaces: Record<string, { turns: number }> = {}
  const state = stateFixture({
    planning: { discovery: { excluded: ['denied.js'], receipt } },
    project: { references: [], source: {}, suite: spec },
    nodeStates: { n: {} },
    workspaces,
  })
  const node = stepFixture({ id: 'n', dependsOn: [], writeScope: ['main.ts'] })
  const access = discoveryAccess(home, state)
  await writeFile(path.join(root, 'inc.ts'), 'export const increment=()=>0')
  assert.deepEqual(
    (await required(access, 'access').search('increment', {}, 16)).map((r) => r.path),
    ['inc.ts']
  )
  assert.match(required(await required(access, 'access').read('inc.ts'), 'value'), /n\+1/)
  assert.ok(
    toolPermissions(state, node).readScopes.includes(`B0:${required(receipt, 'receipt').baselineHash}`)
  )
  const step = async (request: unknown) => {
    const reply = await toolStep(
      state,
      node,
      { status: 'succeeded', summary: JSON.stringify(request) },
      undefined,
      access
    )
    return {
      reason: 'reason' in reply ? reply.reason : undefined,
      draft: 'draft' in reply ? reply.draft : undefined,
      toolEvent: 'toolEvent' in reply ? reply.toolEvent : undefined,
    }
  }
  for (const file of ['../inc.ts', 'denied.js', 'private.js', 'a.test.js', 'meta.json', '__proto__']) {
    assert.equal((await step({ tool: 'read', path: file })).reason, 'TOOL_SCOPE')
  }
  assert.equal((await step({ tool: 'write', path: 'inc.ts', content: 'noop' })).reason, 'WRITE_OUT_OF_SCOPE')
  for (const file of ['private.js', 'denied.js', 'a.test.js']) {
    const code = `import './${file}'; export const run=()=>3`
    assert.equal((await isolatedTests({ 'main.ts': code }, spec, undefined, access)).status, 'failed')
  }
  const written = (
    await step({
      tool: 'write',
      path: 'main.ts',
      content: "import {increment} from './inc.js';export const run=increment",
    })
  ).draft
  assert(written)
  workspaces.n = written
  assert.equal((await step({ tool: 'build' })).toolEvent?.status, 'passed')
  assert.equal((await step({ tool: 'test' })).toolEvent?.status, 'passed')
  state.workspaces.n.turns = 8
  assert.equal((await step({ tool: 'read', path: 'inc.ts' })).reason, 'TOOL_LIMIT')
  const { sha256 } = await import('./workspace/manifest.mts')
  await writeFile(
    path.join(
      pool,
      required(receipt, 'receipt').id,
      'objects',
      sha256('export function increment(n:number){return n+1}')
    ),
    'replacement'
  )
  await assert.rejects(required(access, 'access').read('inc.ts'), { code: 'BASELINE_CORRUPT' })
})
