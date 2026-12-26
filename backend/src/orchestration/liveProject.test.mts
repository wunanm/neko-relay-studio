import { stateFixture } from './sparseFixture.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { scriptCatalog, resolveScripts, projectTree, reservedFile } from './projectScripts.mjs'
import { runProject, routeOwner, drainScript } from './runProject.mjs'

async function setup(t: import('node:test').TestContext) {
  const parent = await mkdtemp(path.join(tmpdir(), 'neko-run-test-'))
  t.after(() => rm(parent, { recursive: true, force: true }))
  const root = path.join(parent, 'sample')
  await mkdir(root)
  const put = (name: string, data: string) => writeFile(path.join(root, name), data)
  await put(
    'package.json',
    JSON.stringify({ scripts: { serve: 'node serve.mjs', test: 'node existing.mjs' } })
  )
  await put(
    'serve.mjs',
    "import {createServer} from 'node:http';createServer((req,res)=>res.end('ready')).listen(+process.env.PORT,process.env.HOST);"
  )
  await put('existing.mjs', "console.error('FAILED progress.ts:3 expected 50 got 0');process.exitCode=1;")
  await put('progress.ts', 'export const value=0;')
  await put('.env', 'PRIVATE=hidden')
  const options = { protectedPaths: [] }
  const choice = { web: 'package.json#serve', route: '/board', test: ['package.json#test'] }
  const live = await resolveScripts(root, choice, options)
  const tree = await projectTree(root, live, options)
  const project = {
    live,
    tree,
    files: ['progress.ts', 'other.ts'],
    source: {},
    suite: { cases: [{ id: 'page', file: 'progress.ts', kind: 'browser' }] },
  }
  const state = {
    startedAt: new Date().toISOString(),
    policy: { budgets: { maxWallMs: 30000 } },
    project,
    documents: {
      'progress.ts': 'export const value=50;',
      'other.ts': 'export default 1;',
    } as Record<string, string>,
  }
  return {
    root,
    parent,
    put,
    live,
    tree,
    options,
    choice,
    state,
    browser: async () => assert.fail('Unexpected browser capture'),
  }
}

test('仅批准清单中的脚本和站内路径，脚本变化时拒绝旧计划，环境文件不复制', async (t) => {
  const { root, parent, options, put, choice, tree, live } = await setup(t)
  assert.equal((await scriptCatalog(root, options)).length, 2)
  for (const extra of [
    { web: 'node anything' },
    { route: '//outside.test' },
    { webPort: 65536 },
    { api: choice.web },
  ]) {
    await assert.rejects(resolveScripts(root, { ...choice, ...extra }, options), {
      code: 'INVALID_PROJECT_SCRIPTS',
    })
  }
  const stage = path.join(parent, 'snapshot')
  await mkdir(stage)
  assert.equal((await projectTree(root, live, options, { stage })).fingerprint, tree.fingerprint)
  assert.equal((await readdir(stage)).includes('.env'), false)
  for (const file of [
    'package.json',
    'web/package-lock.json',
    'api/test/feature.js',
    'src/a.spec.ts',
    'node_modules/other.js',
  ])
    assert.ok(reservedFile(file))
  await put(
    'package.json',
    JSON.stringify({ scripts: { serve: 'vite --port 5173', test: 'node existing.mjs' } })
  )
  assert.equal((await resolveScripts(root, choice, options)).webPort, 5173)
  await assert.rejects(resolveScripts(root, { ...choice, webPort: 5174 }, options), {
    code: 'INVALID_PROJECT_SCRIPTS',
  })
  await assert.rejects(projectTree(root, live, options), { code: 'WORKSPACE_CHANGED' })
})

test('已有 npm 测试失败时定位具体交付文件，停止后续服务，保留原项目', async (t) => {
  const env = await setup(t)
  const { projectRun: run } = await runProject({
    ...env,
    state: stateFixture(env.state),
    progress() {},
    signal: new AbortController().signal,
  })
  assert(run?.steps)
  assert.equal(run.status, 'failed')
  assert.deepEqual(
    run.steps.map((s: { phase: unknown }) => s.phase),
    ['snapshot', 'test']
  )
  assert.deepEqual(run.failure?.paths, ['progress.ts'])
  assert.equal(await readFile(path.join(env.root, 'progress.ts'), 'utf8'), 'export const value=0;')
  assert.deepEqual(await readdir(env.parent), ['sample'])
})

test('脚本没有给出文件名时定位到对应子项目，返工摘要隐藏凭据', async (t) => {
  const env = await setup(t)
  await mkdir(path.join(env.root, 'api'))
  await env.put('api/package.json', JSON.stringify({ scripts: { test: 'node existing.mjs' } }))
  await env.put(
    'api/existing.mjs',
    "console.error('FAILED expected 50. Authorization: Bearer fixture-private');process.exitCode=1;"
  )
  const live = await resolveScripts(env.root, { ...env.choice, test: ['api/package.json#test'] }, env.options)
  const tree = await projectTree(env.root, live, env.options)
  Object.assign(env.state.project, { live, tree, files: ['api/stats.ts', 'other.ts'] })
  env.state.documents = { 'api/stats.ts': 'export const value=50;', 'other.ts': 'export default 1;' }
  const { projectRun: run } = await runProject({
    ...env,
    state: stateFixture(env.state),
    progress() {},
    signal: new AbortController().signal,
  })
  assert(run?.failure)
  assert.deepEqual(run.failure.paths, ['api/stats.ts'])
  assert.doesNotMatch(run.failure.summary, /fixture-private/)
})

test('取消实时页面验收会退出本次服务并释放临时目录', async (t) => {
  const env = await setup(t)
  const controller = new AbortController()
  env.live.test = []
  let url: string | undefined
  const browser = async ({ endpoints, signal }: { endpoints: { web: string }; signal: AbortSignal }) => {
    url = endpoints.web
    controller.abort()
    signal.throwIfAborted()
    throw Error('Expected cancellation')
  }
  await assert.rejects(
    runProject({ ...env, state: stateFixture(env.state), progress() {}, signal: controller.signal, browser }),
    {
      name: 'AbortError',
    }
  )
  assert.ok(url)
  await assert.rejects(fetch(url))
  assert.deepEqual(await readdir(env.parent), ['sample'])
})

test('route owner must be the approved startup module, never guessed from a route or shell pipeline', () => {
  const files = ['service/main.mjs', 'public/main.mjs']
  const owner = (command: string) => routeOwner({ command, dir: 'scripts' }, files)
  assert.equal(owner('node "../service/main.mjs"'), files[0])
  for (const cmd of [
    'node ../../main.mjs',
    'node /service/main.mjs',
    'npm run dev',
    'node --eval "some code"',
    'node ../other.mjs',
    'node ../service/main.mjs && node ../other.mjs',
  ])
    assert.equal(owner(cmd), undefined)
})

test('persistent HTTP 404 reaches project repair with only the startup module attributed', async (t) => {
  const env = await setup(t)
  env.live.test = []
  env.state.policy.budgets.maxWallMs = 75000
  env.state.project.files.push('serve.mjs')
  env.state.documents['serve.mjs'] =
    "import {createServer} from 'node:http';createServer((_,res)=>{res.statusCode=404;res.end()}).listen(+process.env.PORT,process.env.HOST);"
  const { projectRun } = await runProject({
    ...env,
    state: stateFixture(env.state),
    progress() {},
    signal: new AbortController().signal,
  })
  assert(projectRun?.failure)
  assert.equal(projectRun.status, 'failed')
  assert.deepEqual(projectRun.failure?.paths, ['serve.mjs'])
  assert.match(projectRun.failure.summary, /HTTP 404/)
  assert.deepEqual(await readdir(env.parent), ['sample'])
})

test('服务清理 / 正常退出时读完日志，未退出的后代不能让本机验收一直等待', async () => {
  const pipes: string[] = []
  const child = {
    stdout: { destroy: () => pipes.push('stdout') },
    stderr: { destroy: () => pipes.push('stderr') },
  }
  assert.equal(await drainScript(child, Promise.resolve(), 40), true)
  assert.deepEqual(pipes, [])
  assert.equal(await drainScript(child, new Promise(() => {}), 20), false)
  assert.deepEqual(pipes, ['stdout', 'stderr'])
})
