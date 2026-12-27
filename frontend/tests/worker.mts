// From the repository root, launch this file with a clean Electron runtime.
// Optional arguments: --wsl DISTRO USER /home/USER/checkout (see verify-worker.mjs).
import { app, BrowserWindow, session } from 'electron'
import assert from 'node:assert/strict'
import { mkdtempSync, appendFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { launchFixture } from '../../backend/scripts/verify-worker.mts'

const folder = mkdtempSync(path.join(tmpdir(), 'neko-worker-ui-'))
app.setPath('userData', folder)
app.on('window-all-closed', () => {})
const output = process.env.NEKO_UI_LOG
if (output) writeFileSync(output, '')
function log(...args: unknown[]) {
  console.log(...args)
  if (output) appendFileSync(output, `${args.join(' ')}\n`)
}
const limit = setTimeout(() => {
  log('FAIL worker UI timeout')
  app.exit(1)
}, 100000)
async function run() {
  await app.whenReady()
  const args = process.argv.slice(2)
  if (!args.length) {
    // Don't inspect a developer's model catalog when using an in-process test account.
    process.env.HOME = process.env.USERPROFILE = folder
    process.env.NEKO_HOME = folder
  }
  const ses = session.fromPartition('worker-ui-fixture')
  const server = launchFixture(args)

  let win: BrowserWindow | undefined
  try {
    const { workspacePath, port, os } = await server.next('ready')
    assert.equal(os, server.wsl ? 'linux' : process.platform)
    const origin = `http://127.0.0.1:${port}`
    for (let i = 0; i < 30; i++) {
      try {
        const res = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(800) })
        assert.equal(res.status, 401)
        await res.body?.cancel()
        break
      } catch (e) {
        if (i === 29 || (e && typeof e === 'object' && 'code' in e && e.code === 'ERR_ASSERTION')) throw e
        await pause(200)
      }
    }
    const posts: Array<string> = [],
      uploads: Array<string> = [],
      errors: Array<string> = []
    const privateRequests: string[] = []
    let logins = 0
    ses.webRequest.onBeforeRequest((req, callback) => {
      const url = new URL(req.url)
      if (url.origin !== origin) return callback({ cancel: true })
      if (/^\/api\/orchestration\/(?:preferences|ui-record)(?:\/|$)/.test(url.pathname))
        privateRequests.push(url.pathname)
      if (req.method === 'POST') uploads.push(url.pathname)
      callback({ cancel: false })
    })
    ses.webRequest.onCompleted((req) => {
      if (req.statusCode >= 400 && req.statusCode !== 401)
        errors.push(`${req.statusCode} ${new URL(req.url).pathname}`)
      if (req.method === 'POST' && req.statusCode >= 200 && req.statusCode < 300)
        posts.push(new URL(req.url).pathname)
    })
    app.on('login', (event, contents, details, auth, answer) => {
      event.preventDefault()
      if (
        contents === win?.webContents &&
        new URL(details.url).origin === origin &&
        auth.realm === 'Neko Worker' &&
        !auth.isProxy &&
        auth.scheme === 'basic' &&
        ++logins <= 4
      )
        answer('neko', server.token)
      else answer()
    })
    const currentWindow = () => {
      if (!win) throw Error('Worker not started')
      return win
    }
    const js = (script: string) => currentWindow().webContents.executeJavaScript(script)
    const wait = async (condition: string) => {
      for (let i = 0; i < 180; i++) {
        if (await js(`!!(${condition})`)) return
        await pause(75)
      }
      throw Error(
        `Timed out waiting for ${condition} ${await js('document.body.innerText.substring(0,560)')}`
      )
    }
    const selector = (s: string) => `document.querySelector(${JSON.stringify(s)})`
    const click = async (q: string) => {
      await wait(`${q} && !(${q}).disabled`)
      await js(`(${q}).click()`)
    }
    const button = (text: string) =>
      `[...document.querySelectorAll("button")].find(b=>b.textContent.trim()===${JSON.stringify(text)})`
    const fill = async (s: string, value: string) => {
      const el = selector(s)
      await wait(el)
      await js(
        '(()=>{const el=' +
          el +
          ';Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),"value").set.call(el,' +
          JSON.stringify(value) +
          ');el.dispatchEvent(new Event(el.tagName==="SELECT"?"change":"input",{bubbles:true}))})()'
      )
    }
    const screenshot = async (name: string) => {
      await pause(260)
      if (output)
        writeFileSync(
          path.join(path.dirname(output), `${name}.png`),
          (await currentWindow().webContents.capturePage()).toPNG()
        )
    }
    const open = async () => {
      win = new BrowserWindow({
        show: false,
        width: 1350,
        height: 880,
        useContentSize: true,
        webPreferences: {
          session: ses,
          offscreen: true,
          backgroundThrottling: false,
          contextIsolation: true,
          sandbox: true,
        },
      })
      await win.loadURL(origin)
      await wait('document.body.textContent.includes("远程工作机在线")')
      assert.equal(await js('window.desktopAPI===undefined'), true)
    }
    try {
      await open()
      assert.ok(logins > 0)
      await click(selector('.sidebar-brand button'))
      await click(selector('.ns-delivery button:nth-child(2)'))
      await wait(selector('[aria-label=工作机上的项目目录]'))
      assert.ok(!(await js(`${selector('.ns-location button')}!==null`)))
      await fill('[aria-label=工作机上的项目目录]', workspacePath)
      await fill('textarea[aria-label=任务需求]', 'reply OK')
      await click(selector('.ns-custom'))
      await wait(selector('[aria-label=执行成员] option[value=fixture]'))
      await fill('[aria-label=执行成员]', 'fixture')
      await screenshot('worker-form')
      await click(selector('form button[type=submit]'))
      await wait(button('确认执行'))
      assert.equal(posts.filter((p) => p === '/api/orchestration/tasks').length, 1)
      await click(button('确认执行'))
      assert.equal((await server.next('started')).calls, 1)
      const plan = posts.find((p) => p.endsWith('/approval'))
      assert.ok(plan)
      const route = plan.slice(0, -'/approval'.length)
      log('PASS browser task created on', os, 'with remote path, one explicit plan approval')
      currentWindow().destroy()
      server.finish()
      await pause(3000)
      await open()
      await wait(selector('.orca-task-row'))
      await click(selector('.orca-task-row'))
      await wait(button('确认交付'))
      await wait(selector('.core-pulse[data-observation=live]'))
      await screenshot('worker-return')
      await click(button('确认交付'))
      const snapshot = async () =>
        js(`fetch(${JSON.stringify(route)}).then(r=>r.json()).then(r=>r.task.orchestration)`)
      for (let i = 0; i < 80 && (await snapshot()).status !== 'completed'; i++) await pause(80)
      const state = await snapshot()
      assert.equal(state.status, 'completed')
      assert.equal(state.invocations.length, 1)
      const ledger = await js(
        `fetch(${JSON.stringify(`${route}/ledger`)}).then(r=>r.json()).then(r=>r.ledger)`
      )
      assert.equal(ledger.length, 1)
      assert.equal(ledger[0].invocationId, state.invocations[0].id)
      assert.equal(ledger[0].inputTokens, 15)
      assert.equal(ledger[0].outputTokens, 3)
      assert.equal(posts.filter((p) => p === plan).length, 2)
      assert.equal(uploads.filter((p) => p === plan || p === '/api/orchestration/tasks').length, 3)
      assert.deepEqual(privateRequests, [])
      assert.deepEqual(errors, [])
      assert.ok(
        !(await js(`JSON.stringify([localStorage,sessionStorage]).includes(${JSON.stringify(server.token)})`))
      )
      log(
        'PASS window closed during execution, reopened with live stream, second approval, one invocation, one ledger entry'
      )
    } catch (error) {
      log('HTTP', JSON.stringify({ uploads, errors }))
      if (win && !win.isDestroyed()) await screenshot('worker-failure')
      throw error
    }
  } finally {
    try {
      if (win && !win.isDestroyed()) win.destroy()
      // The test keeps Electron alive after both windows close. Release the
      // private session's spare connections before waiting for worker exit.
      await ses.closeAllConnections()
    } finally {
      await server.close()
    }
  }
  log('CLEANUP browser session closed, worker exit 0')
}
run()
  .then(() => {
    clearTimeout(limit)
    app.exit(0)
  })
  .catch((error) => {
    log(error.stack)
    app.exit(1)
  })
