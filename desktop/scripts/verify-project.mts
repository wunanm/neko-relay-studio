// Integration fixture: real npm scripts, two loopback servers, offscreen Chromium and synthetic writers.

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, ipcMain, protocol } from 'electron'

protocol.registerSchemesAsPrivileged([
  { scheme: 'neko-preview', privileges: { standard: true, secure: true } },
])

if (process.argv.length < 4) throw Error('Missing app directory and output directory')
const baseDir = path.resolve(process.argv[process.argv.length - 2])
const output = path.resolve(process.argv[process.argv.length - 1])
await mkdir(output, { recursive: true })
const root = await mkdtemp(path.join(output, 'project-'))
const ws = path.join(root, '任务进度面板')
app.setPath('userData', root)
app.setPath('sessionData', root)
app.disableHardwareAcceleration()
app.on('window-all-closed', () => {})
async function verify() {
  await app.whenReady()
  const load = (rel: string) => import(pathToFileURL(path.join(baseDir, rel)).href)
  const { createRelayServer } = await load('backend/src/server.mjs')
  const { runBrowserCase } = await load('desktop/browserAcceptance.mjs')
  const { registerPicker } = await load('desktop/elementPicker.mjs')
  const { installStudioPolicy, previewStore }: typeof import('../windowPolicy.mts') =
    await load('desktop/windowPolicy.mjs')
  const serverFixture = createServer((req, response) => {
    if (req.url !== '/') {
      response.writeHead(404)
      response.end()
      return
    }
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end('<!doctype html><body></body>')
  })
  const picker = new BrowserWindow({
    show: false,
    width: 640,
    height: 420,
    webPreferences: {
      offscreen: true,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      preload: path.join(baseDir, 'desktop/preload.cjs'),
    },
  })
  try {
    const name = `neko-${crypto.randomUUID()}`
    registerPicker(
      ipcMain,
      () => picker,
      () => new URL(picker.webContents.getURL()).origin
    )
    await new Promise<void>((resolve, reject) => {
      serverFixture.once('error', reject)
      serverFixture.listen(0, '127.0.0.1', () => resolve())
    })
    const address = serverFixture.address()
    assert(address && typeof address !== 'string')
    const appBaseUrl = `http://127.0.0.1:${address.port}`
    const previews = previewStore(() => appBaseUrl)
    installStudioPolicy(picker.webContents, previews, () => ({
      appBaseUrl,
      protection: '',
      sessionToken: '',
    }))
    await picker.loadURL(`${appBaseUrl}/`)
    const target = previews.issue(
      `<!doctype html><button id='play' style='width:124px;height:50px'><span>Play</span></button><input style='width:76px'>`
    )
    await picker.webContents.executeJavaScript(`new Promise((resolve,reject)=>{
      const frame=document.createElement('iframe')
      frame.name='${name}'
      frame.setAttribute('sandbox','allow-scripts')
      frame.onload=()=>resolve(true)
      frame.onerror=()=>reject(Error('Preview failed'))
      frame.src='${target}'
      document.body.append(frame)
    })`)
    const inspect = (method: string) =>
      picker.webContents.executeJavaScript(`window.desktopAPI.${method}({name:'${name}',x:60,y:30})`)
    assert.equal(
      await picker.webContents.executeJavaScript('document.querySelector("iframe").contentDocument===null'),
      true
    )
    assert.equal((await inspect('inspectElement')).width, 124)
    const picked = await inspect('pickElement')
    assert.match(picked.text, /#play/)
    assert.match(picked.image, /^data:image\/png;base64,iVBOR/)
    await assert.rejects(
      picker.webContents.executeJavaScript(`window.desktopAPI.pickElement({name:'${name}',x:153,y:34})`)
    )
    console.log('PASS isolated static preview picker, highlight, selector, screenshot, input exclusion')
  } finally {
    picker.destroy()
    serverFixture.close()
  }
  const file = (name: string, content: string) => writeFile(path.join(ws, name), content, 'utf8')
  await mkdir(path.join(ws, 'api'), { recursive: true })
  await mkdir(path.join(ws, 'web'))
  await file(
    'api/package.json',
    JSON.stringify({ scripts: { start: 'node server.mjs', test: 'node --test stats.test.mjs' } })
  )
  await file(
    'web/package.json',
    JSON.stringify({ scripts: { build: 'node build.mjs', dev: 'node dev.mjs' } })
  )
  await file('api/stats.mjs', 'export const percent=n=>0;')
  await file(
    'api/stats.test.mjs',
    "import test from 'node:test';import assert from 'node:assert/strict';import {percent} from './stats.mjs';test('stats.mjs boundary',()=>assert.equal(percent(2),50))"
  )
  await file(
    'api/server.mjs',
    "import {createServer} from 'node:http';import {percent} from './stats.mjs';createServer((req,res)=>{res.setHeader('Access-Control-Allow-Origin',process.env.NEKO_WEB_URL);res.setHeader('Content-Type','application/json');res.end(JSON.stringify({progress:percent(2)}))}).listen(+process.env.PORT,process.env.HOST)"
  )
  await file(
    'web/build.mjs',
    "import {readFile,writeFile} from 'node:fs/promises';const html=await readFile('index.html','utf8');await writeFile('built.html',html.replace('API_BASE',process.env.VITE_API_URL))"
  )
  await file(
    'web/dev.mjs',
    "import {createServer} from 'node:http';import {readFileSync} from 'node:fs';const page=readFileSync('built.html');createServer((req,res)=>{res.setHeader('Content-Type','text/html; charset=utf-8');res.end(page)}).listen(+process.env.PORT,process.env.HOST)"
  )
  const page = (width: string) =>
    '<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>进度</title>' +
    '<style>*{box-sizing:border-box}body{background:#161320;color:#f8f4ff;margin:0;font:16px system-ui;padding:24px}main{width:' +
    width +
    ';max-width:680px;margin:12vh auto;background:#231f32;padding:28px;border-radius:22px}button{color:#241335;background:#e6bbff;padding:13px 20px;font-weight:700;border:0;border-radius:11px}p{color:#c7bfd9}output{display:block;font-size:46px;font-weight:700}progress{display:block;accent-color:#c991ff;width:100%;margin:16px 0 28px}</style>' +
    '<main><p>NEKO　/　项目验收</p><h1>任务进度</h1><output>0%</output><progress max="100" value="0"></progress><button>刷新进度</button></main>' +
    '<script>document.querySelector("button").onclick=async()=>{const {progress}=await (await fetch("API_BASE/stats")).json();document.querySelector("output").textContent=progress+"%";document.querySelector("progress").value=progress}</script></html>'
  await file('web/index.html', '原页面')
  const plan = {
    strategy: 'team',
    deliverable: 'project',
    taskType: 'integration',
    difficulty: 'medium',
    why: '并行修改接口和页面，启动项目联调。',
    acceptance: ['刷新后显示 50%，适配手机'],
    steps: [
      { slot: 1, duty: 'backend', goal: '统计比例', files: ['api/stats.mjs'], after: [] },
      { slot: 2, duty: 'frontend', goal: '按钮刷新进度', files: ['web/index.html'], after: [] },
    ],
    cases: [
      {
        criterion: 1,
        title: '刷新进度',
        kind: 'browser',
        file: 'web/index.html',
        input: '[["click","button"]]',
        expected: '[["text","output","50%"]]',
      },
    ],
  }
  const counts = { api: 0, web: 0 }
  const people = ['api', 'web'].map((id) => ({
    agentId: id,
    displayName: id === 'api' ? '接口成员' : '前端成员',
    modelId: id,
    health: { status: 'available' },
    capabilities: { tags: ['text'] },
    async run({ kind }: { kind: string }) {
      if (kind === 'planner') return { status: 'succeeded', summary: JSON.stringify(plan) }
      assert(id === 'web' || id === 'api')
      counts[id]++
      return {
        status: 'succeeded',
        summary: JSON.stringify({
          tool: 'write',
          done: true,
          path: id === 'api' ? 'api/stats.mjs' : 'web/index.html',
          content: id === 'api' ? 'export const percent=n=>n*25;' : page(counts.web === 1 ? '650px' : '100%'),
        }),
      }
    },
  }))
  const start = () =>
    createRelayServer({
      port: 0,
      host: '127.0.0.1',
      env: {},
      seedDemo: false,
      projectRoot: ws,
      dataFile: path.join(root, 'data', 'tasks.json'),
      orchestration: { localAgents: people, browser: runBrowserCase },
    })
  let server = await start()
  const request = async (p: string, body?: object, expected = 200) => {
    const res = await fetch(
      `http://127.0.0.1:${server.address().port}/api/orchestration/${p}`,
      body
        ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
        : {}
    )
    const data = await res.json()
    assert.equal(res.status, expected, JSON.stringify(data).slice(0, 300))
    return data
  }
  const key = () => crypto.randomUUID()
  let route: string
  async function wait(status: string) {
    let current: Awaited<ReturnType<typeof request>>['task'],
      last = ''
    for (let i = 0; i < 500; i++) {
      current = (await request(route)).task
      const s = current.orchestration
      const label = `${s.status} ${s.projectRun?.steps.at(-1)?.phase ?? ''}`
      if (label !== last) {
        console.log(label)
        last = label
      }
      if (s.status === status) return current
      if (['failed', 'needs_revision', 'blocked', 'cancelled'].includes(s.status)) break
      await delay(150)
    }
    const s = current.orchestration
    throw Error(
      JSON.stringify({
        status: s.status,
        reason: s.failureReason || s.blockedReason,
        run: s.projectRun?.detail,
        detail: s.testResult?.detail,
        repair: s.repairs?.at(-1)?.feedback,
      }).slice(-900)
    )
  }
  try {
    console.log('Fixture', root)
    const scripts = await server.desktopProject({ action: 'catalog', root: ws })
    assert.equal(scripts.length, 4)
    const live = {
      api: 'api/package.json#start',
      web: 'web/package.json#dev',
      route: '/',
      health: '/health',
      build: ['web/package.json#build'],
      test: ['api/package.json#test'],
    }
    const { task } = await request(
      'tasks',
      {
        mode: 'smart',
        title: '真实项目验收',
        command: '刷新页面进度，支持手机',
        workspacePath: ws,
        selection: { candidates: ['api', 'web'] },
        team: { mode: 'fixed', size: 2, parallelism: 2, roles: { api: 'backend', web: 'frontend' } },
        planning: { engineering: true, live, proposeFiles: true, generateTests: true },
        automation: { maxReworks: 2, autoDeliver: false },
        idempotencyKey: key(),
      },
      201
    )
    route = `tasks/${task.id}`
    const ready = await wait('awaiting_approval')
    const body = {
      expectedUpdatedAt: ready.updatedAt,
      idempotencyKey: key(),
      gate: 'plan',
      decision: 'approve',
      planHash: ready.orchestration.planHash,
      planVersion: 1,
    }
    await request(`${route}/approval`, body, 403)
    await server.desktopProject({ action: 'approval', id: task.id, body })
    const final = await wait('awaiting_merge_approval')
    const s = final.orchestration
    assert.deepEqual(counts, { api: 1, web: 2 })
    const reports = s.evidence.filter((e: { gateId: string }) => e.gateId === 'browser_test')
    assert.deepEqual(
      reports.map((r: { status: string }) => r.status),
      ['failed', 'passed']
    )
    assert.equal(s.repairs[0].reason, 'browser_test')
    assert.deepEqual(s.repairs[0].nodeIds, ['work2'])
    assert.deepEqual(
      s.projectRun.steps.map((p: { phase: string }) => p.phase),
      ['snapshot', 'build', 'test', 'api', 'web', 'browser']
    )
    assert.ok(s.projectRun.steps.every((p: { status: string }) => p.status === 'passed'))
    assert.equal(s.projectRun.cleanup, undefined)
    assert.ok(!(await readdir(root)).some((n) => n.startsWith('.neko-run-')))
    assert.equal(await readFile(path.join(ws, 'web/index.html'), 'utf8'), '原页面')
    await assert.rejects(readFile(path.join(ws, 'web/built.html')), { code: 'ENOENT' })
    for (const r of reports)
      for (const shot of r.screenshots) {
        assert.ok(
          shot.requests.some(
            (q: { target: string; status: number }) => q.target === 'api' && q.status === 200
          )
        )
        const { image } = await request(`${route}/screenshots/${shot.imageId}`)
        await writeFile(
          path.join(output, `view-${r.status}-${shot.width}.jpg`),
          Buffer.from(image.split(',')[1], 'base64')
        )
      }
    for (const step of s.projectRun.steps.filter((p: { url: string }) => p.url))
      await assert.rejects(fetch(step.url))
    const merge = {
      expectedUpdatedAt: final.updatedAt,
      idempotencyKey: key(),
      gate: 'merge',
      decision: 'approve',
      subjectHash: s.subjectHash,
    }
    await file('web/check-change.txt', 'changed')
    const retest = { expectedUpdatedAt: final.updatedAt, idempotencyKey: key(), subjectHash: s.subjectHash }
    await request(`${route}/test`, retest, 403)
    await server.desktopProject({ action: 'test', id: task.id, body: retest })
    const fresh = await wait('awaiting_merge_approval')
    assert.equal(fresh.orchestration.invocations.length, s.invocations.length)
    assert.notEqual(fresh.orchestration.projectRun.fingerprint, s.projectRun.fingerprint)
    await file('web/check-change.txt', 'changed again')
    await request(`${route}/approval`, {
      ...merge,
      expectedUpdatedAt: fresh.updatedAt,
      idempotencyKey: key(),
    })
    await server.shutdown()
    server = await start()
    const stored = (await request(route)).task.orchestration
    assert.equal(stored.status, 'completed')
    assert.equal(await readFile(path.join(ws, 'web/check-change.txt'), 'utf8'), 'changed again')
    assert.equal(
      stored.evidence
        .filter((e: { screenshots?: object[] }) => e.screenshots)
        .flatMap((e: { screenshots?: object[] }) => e.screenshots).length,
      6
    )
    console.log(
      'PASS npm build + tests, actual API and web, 6 screenshots, targeted repair, cleanup, unrelated edits preserved, local recheck without calls, cold restart'
    )
  } catch (e) {
    console.error(e instanceof Error ? e.stack : e)
    process.exitCode = 1
  } finally {
    await server.shutdown()
    app.exit(Number(process.exitCode || 0))
  }
}
verify().catch((error) => {
  console.error(error)
  app.exit(1)
})
