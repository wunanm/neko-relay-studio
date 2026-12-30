import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { taskRead } from '../../packages/protocol/responses.mts'

// Keep state across explicit renders. Only the hooks under test use these slots.
// JSX and markup use React's real server renderer.
const hooks = `
let slot, cells
export function mount(fn) {
  const state=[]
  return (...args) => { slot=0; cells=state; return fn(...args) }
}
export function useState(initial) {
  const cell=cells[slot++] ??= {value:initial}
  return [cell.value,v=>cell.value=typeof v==='function'?v(cell.value):v]
}
export function useRef(initial) { return cells[slot++] ??= {current:initial} }
export function useLayoutEffect(fn,deps) {
  const cell=cells[slot++] ??= {}
  if (cell.deps && deps.every((v,i)=>Object.is(v,cell.deps[i]))) return
  cell.cleanup?.()
  cell.deps=deps
  cell.cleanup=fn()
}
export const useEffect=useLayoutEffect
`
const { outputFiles } = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL('../src/', import.meta.url)),
    loader: 'tsx',
    contents: `
      import { renderToStaticMarkup } from 'react-dom/server.browser'
      import { mount } from 'test-hooks'
      import { useExecution } from './channels/useExecution'
      import { useVerificationReview } from './components/desk/useVerificationReview'
      import { useTypePreview } from './components/desk/useTypePreview'
      import { VerificationReview, TypePreview } from './components/desk/VerificationReview'
      export const execution = () => mount(useExecution)
      export const review = () => mount(useVerificationReview)
      export const preview = () => mount(useTypePreview)
      export const scope = verification => renderToStaticMarkup(<VerificationReview model={{verification,online:true}}/>)
      export const result = (typePreview, online=true) => renderToStaticMarkup(<TypePreview model={{typePreview,online,busy:true}}/>)
    `,
  },
  plugins: [
    {
      name: 'isolated-hooks',
      setup(builder) {
        builder.onResolve({ filter: /^(react|test-hooks)$/ }, ({ path, importer }) =>
          path === 'test-hooks' || importer.endsWith('.ts') ? { path: 'hooks', namespace: 'mock' } : undefined
        )
        builder.onResolve({ filter: /^\.\/api$/ }, ({ importer }) =>
          importer.endsWith('useExecution.ts') ? { path: 'api', namespace: 'mock' } : undefined
        )
        builder.onLoad({ filter: /.*/, namespace: 'mock' }, ({ path }) => ({
          contents:
            path === 'hooks'
              ? hooks
              : `
        export const channels={taskDirectory:async()=>({workspacePath:'fixture'})}
        export const option=(_,seat)=>({agentId:'agent-'+seat.id,key:seat.id,ready:true,canExecute:true,nativeExecution:true,...seat})
      `,
        }))
      },
    },
  ],
  bundle: true,
  resolveExtensions: ['.ts', '.tsx', '.js', '.json'],
  write: false,
  platform: 'browser',
  format: 'esm',
  jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
})
const { execution, review, preview, scope, result } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
)

const path = 'tests/math.spec.ts'
const companionTest = { path, hash: 'a'.repeat(64), modules: [{ path: 'src/lib.ts', hash: 'b'.repeat(64) }] }
const plan = { companionTest, projectTypes: true }

function desktop(project: unknown) {
  Object.assign(globalThis, { window: { desktopAPI: { project } } })
}

test('verification / edits preserve choices, invalidate one-off consent and revalidate final paths', async () => {
  const sent: { command: string; conversation: Record<string, unknown> }[] = []
  desktop(({ body }: { body: (typeof sent)[number] }) => {
    sent.push(body)
    throw Error('fixture-stop')
  })
  const noop = () => {}
  const chat = {
    executing: true,
    channel: { id: 'room', revision: 1, members: [{ id: 'A' }], preferences: { project: { id: 'fixture' } } },
    thread: '',
    draft: { text: '修复 src/add.ts' },
    files: [],
    person: noop,
    name: (x: string) => x,
    first: false,
    history: false,
    online: true,
    room: {},
    ready: true,
    executed: noop,
    byId: new Map(),
    messages: [],
    picker: false,
    warn: (s: string) => {
      if (s && s !== 'fixture-stop') throw Error(s)
    },
  }
  const render = execution()
  render(chat)
  await Promise.resolve()
  render(chat).confirmTests(true)
  render(chat).chooseTest(path)
  render(chat).confirmImports(true)
  render(chat).confirmTypes(true)
  render(chat).confirmCost(true)
  const original = render(chat)
  assert.ok(original.confirmed && original.reviewCompanionImports)
  const edited = { ...chat, draft: { text: '修复 src/subtract.ts' } }
  const change = render(edited)
  assert.equal(change.companionTest, path)
  assert.ok(change.projectTypes && change.reviewCompanionImports)
  assert.equal(change.confirmed, false)
  await original.submit()
  assert.equal(sent.length, 0)
  const conflict = render({ ...chat, draft: { text: `修改 ${path}` } })
  assert.ok(conflict.invalidTest && conflict.disabled)
  assert.equal(conflict.companionTest, path)
  await conflict.submit()
  assert.equal(sent.length, 0)
  await render(edited).submit()
  assert.equal(sent.length, 1)
  assert.equal(sent[0].command, edited.draft.text)
  assert.equal(sent[0].conversation.companionTest, path)
  assert.equal(sent[0].conversation.reviewCompanionImports, true)
  assert.equal(sent[0].conversation.projectTypes, true)
  assert.equal(sent[0].conversation.reviewedCompanion, undefined)
  const other = render({ ...edited, thread: 'another' })
  assert.ok(!other.runCompanion && !other.projectTypes)
  assert.equal(render(edited).companionTest, undefined)
})

test('verification / one card exposes paths, folds all hashes, and binds independent grants to the reviewed plan', () => {
  desktop(() => {})
  const render = review()
  const read = () => render('awaiting_approval', plan, 'v1')
  const html = scope(read())
  assert.match(html, /aria-label="本次验证范围"/)
  assert.equal(html.match(/type="checkbox"/g)?.length, 3)
  const visible = html.replace(/<details>.*?<\/details>/gs, '')
  for (const item of [companionTest, ...companionTest.modules]) {
    assert.ok(visible.includes(item.path))
    assert.ok(html.includes(item.hash) && !visible.includes(item.hash))
  }
  for (const field of ['test', 'types', 'modules']) {
    assert.equal(read().pending, true)
    assert.deepEqual(read().fields, {})
    read().choose(field, true)
  }
  assert.deepEqual(read().fields, { reviewedCompanion: companionTest, reviewedProjectTypes: true })
  assert.equal(render('awaiting_approval', plan, 'v2').pending, true)
  assert.equal(read().checked('modules'), false)
})

const task = {
  id: 'A',
  title: 'Preview',
  command: '修改 src/lib.ts',
  workspacePath: 'fixture',
  stage: 'IN_REVIEW',
  createdAt: 'now',
  updatedAt: 'now',
  orchestration: {
    status: 'awaiting_merge_approval',
    planning: { native: true, conversationExecution: true },
    policy: { budgets: { maxCalls: 1, maxWallMs: 10000 } },
    project: { files: ['src/lib.ts'] },
    documents: { 'src/lib.ts': '' },
    nodeStates: {},
    grants: [],
    invocations: [],
    attempts: [],
    subjectHash: 'tree',
    planHash: 'plan',
    planVersion: 1,
    evidence: [
      {
        id: 'proof',
        validity: 'valid',
        gateId: 'targeted',
        planVersion: 1,
        status: 'passed',
        source: 'engine',
        subject: { treeHash: 'tree', scope: 'integrated_tree' },
        checks: [
          {
            kind: 'type',
            status: 'partial',
            file: 'src/lib.ts',
            contentHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
          },
        ],
      },
    ],
  },
}

test('verification / task projection retains evidence identity and preview filters unsupported rows', () => {
  desktop(() => {})
  const render = preview()
  const state = task.orchestration
  const proof = state.evidence[0]
  const row = proof.checks[0]
  const eligible = (patch: object) => {
    const wire = taskRead.parse({ task: { ...task, orchestration: { ...state, ...patch } } })
    return Boolean(render(wire.task, 'v1', false))
  }
  const projected = taskRead.parse({ task }).task
  assert.ok('evidence' in projected.orchestration)
  assert.deepEqual(projected.orchestration.evidence, state.evidence)
  assert.deepEqual(projected.orchestration.documents, state.documents)
  assert.ok(eligible({}))
  for (const change of [
    { status: 'failed' },
    { source: 'user' },
    { subject: { treeHash: 'tree', scope: 'node_output' } },
    { subject: { treeHash: 'older', scope: 'integrated_tree' } },
    { planVersion: 2 },
    { checks: [{ ...row, contentHash: undefined }] },
    { checks: [{ ...row, contentHash: 'x'.repeat(64) }] },
    { checks: [{ ...row, status: 'passed' }] },
  ]) {
    assert.equal(eligible({ evidence: [{ ...proof, ...change }] }), false, JSON.stringify(change))
  }
  assert.equal(eligible({ project: { files: [] } }), false)
  assert.equal(eligible({ documents: { 'src/lib.ts': null } }), false)
  assert.equal(eligible({ status: 'running' }), false)
  assert.ok(eligible({ evidence: [proof, { ...proof, id: 'other', checks: [] }] }))
})
test('verification / a local preview stays usable during unrelated work, with precise partial results', () => {
  const receipt = { files: [], status: 'partial', detail: '项目静态依赖超过检查上限。' }
  const partial = result({ receipt })
  assert.doesNotMatch(partial, /disabled=|类型检查通过/)
  assert.match(partial, /已检查范围内未发现类型错误/)
  assert.match(partial, /data-tone="warn"/)
  assert.match(result({ receipt: { ...receipt, status: 'failed', detail: 'TS2322' } }), /data-tone="danger"/)
  assert.doesNotMatch(result({ receipt: { ...receipt, detail: '缺少类型声明' } }), /未发现类型错误/)
  assert.match(result({ pending: true }), /disabled=/)
  assert.match(result({}, false), /disabled=/)
})

test('verification / preview distinguishes stale, missing consent and timeout without exposing raw IPC errors', async () => {
  const render = preview()
  const read = () => render(task, 'v1', false)
  for (const [code, text] of [
    ['STALE_PREVIEW', '已变化'],
    ['PROJECT_TYPES_APPROVAL', '授权'],
    ['ETIMEDOUT', '超时'],
  ]) {
    desktop(() => {
      throw Error(`${code} /private/path`)
    })
    await read().check()
    const html = result(read())
    assert.ok(html.includes(text), text)
    assert.ok(!html.includes('/private/path'))
  }
})

test('verification / duplicate clicks, stale callbacks and late receipts cannot affect another review', async () => {
  const first = Promise.withResolvers<unknown>()
  let calls = 0
  desktop(() => {
    calls++
    return first.promise
  })
  const render = preview()
  const previous = render(task, 'v1', false)
  const pending = previous.check()
  await previous.check()
  assert.ok(render(task, 'v1', false).pending)
  assert.equal(calls, 1)
  assert.equal(render(task, 'v2', false).pending, false)
  await previous.check()
  assert.equal(calls, 1)
  first.resolve({ id: 'A', expectedUpdatedAt: 'now', subjectHash: 'tree', planHash: 'plan', planVersion: 1 })
  await pending
  assert.equal(render(task, 'v2', false).receipt, undefined)
  desktop(async () => ({ id: 'B' }))
  await render(task, 'v2', false).check()
  assert.match(render(task, 'v2', false).error, /已变化/)
})
