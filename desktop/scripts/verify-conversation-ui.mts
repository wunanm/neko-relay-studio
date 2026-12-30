import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { chromium, type Locator, type Page } from 'playwright-core'
import { verificationRoot } from '../../backend/scripts/verification-temp.mts'
import { assertRecoveryTarget, simulateWindowsEngineExit, verifyWindowsEngine } from './recoveryTarget.mts'
import { finishVerification } from './verificationRetention.mts'
import { loadFixture, mockPatch, studioWindow, verifyLoad } from './verify-load.mts'
import { verifyStreamingRender } from './verify-stream-render.mts'
import { watchCrashpad } from './verifyCrashpad.mts'

const dir = await mkdtemp(path.join(verificationRoot, 'conversation-ui-'))
const site = path.join(dir, 'freight')
const profile = path.join(dir, 'profile')
const home = path.join(dir, 'host')
const local = path.join(home, 'Local'),
  roaming = path.join(home, 'Roaming')
for (const folder of [profile, site, home, local, roaming]) await mkdir(folder, { recursive: true })
console.log('Evidence', dir)
const file = path.join(site, 'shipping.mjs')
const load = process.env.NEKO_VERIFY_LOAD === '1' ? await loadFixture(site) : undefined
const original = load?.before ?? 'export const fee = 4\n'
if (!load) await writeFile(file, original)
const replies: string[] = []
const guide = '按整箱计费，使用元。'
const context = '当前讨论的计价单位是每箱。'
const planCommand = '拆分运费计算与发货明细两个模块，汇总明细需复用计价规则。请规划并行开发。'
const plan = {
  deliverable: 'project',
  strategy: 'team',
  taskType: 'feature_development',
  difficulty: 'medium',
  why: '计价规则与发货汇总分步核对',
  acceptance: ['按箱计算金额，最终汇总时两处单位一致'],
  steps: [
    { goal: '编写每箱运费计算规则', files: ['rates.mjs'], duty: 'developer', slot: 1, after: [] },
    { goal: '在发货明细中汇总运费', files: ['manifest.mjs'], duty: 'developer', slot: 1, after: [1] },
  ],
}

async function assertTier(card: Locator, tier: 'L0' | 'L2') {
  const label = card.locator('.n-exec-tier')
  await label.waitFor({ state: 'visible' })
  const expected = tier === 'L0' ? '单步直改' : '多步协作'
  assert.equal((await label.innerText()).split(' · ')[0], expected)
  assert.doesNotMatch(await label.innerText(), /\b[LV]\d+\b/)
}

async function reviewGraph(page: Page) {
  const workspace = page.getByRole('complementary', { name: '任务工作区' })
  await workspace.getByRole('button', { name: '关闭工作区', exact: true }).click()
  await page.getByRole('button', { name: '移除附件', exact: true }).click()
  await page.getByRole('button', { name: '执行', exact: true }).first().click()
  const input = page.getByRole('textbox', { name: '工程需求' })
  await input.fill(planCommand)
  await page.getByRole('button', { name: '开始执行', exact: true }).waitFor()
  await page.waitForFunction(() =>
    Array.from(document.querySelectorAll('button')).some(
      (b) => b.textContent?.trim() === '开始执行' && !b.disabled
    )
  )
  await input.press('Enter')
  const card = page.locator('.n-exec').last()
  const graph = card.locator('.n-exec-graph')
  await graph.waitFor({ timeout: 50000 })
  assert.equal(await graph.locator('.n-exec-step').count(), 2)
  assert.equal(await graph.locator('.n-exec-lane').count(), 2)
  await card.getByText('待确认计划', { exact: true }).waitFor()
  await assertTier(card, 'L2')
  const job = page.locator('.n-job')
  await job.getByText('待确认计划 · v1', { exact: true }).waitFor({ timeout: 10000 })
  const picker = job.getByRole('combobox', { name: '当前任务' })
  assert.equal(await picker.getAttribute('title'), planCommand)
  const cdp = await page.context().newCDPSession(page)
  for (const width of [1440, 390, 320, 1440]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height: width === 1440 ? 900 : 720,
      deviceScaleFactor: 1,
      mobile: false,
    })
    await wait(300)
    const ok = await graph.evaluate((el) => {
      const path = el.querySelector(':scope > svg > path')
      const scroll = el.parentElement
      if (!path?.getAttribute('d')?.includes(' C') || !scroll || scroll.scrollWidth > scroll.clientWidth + 1)
        return false
      const buttons = Array.from(el.querySelectorAll('.n-exec-file'))
      return (
        buttons.length === 2 &&
        buttons.every((button) => {
          const box = button.getBoundingClientRect()
          const icon = button.querySelector('svg')?.getBoundingClientRect()
          return (
            !!icon &&
            icon.width > 0 &&
            icon.x >= box.x &&
            icon.y >= box.y &&
            icon.right <= box.right &&
            icon.bottom <= box.bottom
          )
        })
      )
    })
    assert.equal(ok, true, `Diagram at ${width}`)
    assert(
      await job.evaluate((el) => el.clientHeight < 80 && el.scrollWidth <= el.clientWidth + 1),
      `Current task at ${width}`
    )
    if (width === 320) await capture('graph-small')
  }
  await cdp.detach()
  const active = await picker.inputValue()
  const prior = await picker
    .locator('option')
    .evaluateAll(
      (options, current) =>
        options.map((option) => option.getAttribute('value')).find((value) => value !== current),
      active
    )
  assert(prior)
  await picker.selectOption(prior)
  await job.getByText(/已(交付|完成) · v1/).waitFor({ timeout: 8000 })
  await picker.selectOption(active)
  await job.getByText('待确认计划 · v1', { exact: true }).waitFor({ timeout: 8000 })
  const check = card.getByRole('button', { name: '核对计划', exact: true })
  await check.focus()
  await page.keyboard.press('Enter')
  await workspace.waitFor()
  await workspace.getByText('任务需求', { exact: true }).first().waitFor()
  // Check both the readable, focused view and an overview of the whole plan.
  const fit = workspace.getByRole('button', { name: '适应画布' })
  await fit.press('Enter')
  assert.equal(await fit.getAttribute('aria-pressed'), 'true')
  const wide = await page.context().newCDPSession(page)
  await wide.send('Emulation.setDeviceMetricsOverride', {
    width: 1760,
    height: 990,
    deviceScaleFactor: 1,
    mobile: false,
  })
  const grip = page.getByRole('separator', { name: '调整工作区宽度' })
  await grip.press('End')
  assert.equal(await grip.getAttribute('aria-valuenow'), '65')
  await page.waitForFunction(
    () => {
      const view = document.querySelector('.lb-field')?.getBoundingClientRect()
      const bounds = document.querySelector('.lb-world')?.getBoundingClientRect()
      return (
        !!view &&
        !!bounds &&
        view.width > 800 &&
        bounds.width >= view.width - 48 &&
        bounds.height > 0 &&
        view.left <= bounds.left + 1 &&
        view.right + 1 >= bounds.right &&
        view.top <= bounds.top + 1 &&
        view.bottom + 1 >= bounds.bottom
      )
    },
    undefined,
    { timeout: 6000 }
  )
  await capture('graph')
  await workspace.getByRole('button', { name: '跟随执行' }).press('Enter')
  assert.equal(await fit.getAttribute('aria-pressed'), 'false')
  await wide.detach()
  assert.equal(replies.length, 3)
  assert.deepEqual(await readdir(site), ['shipping.mjs'])
  console.log(
    'PASS L2 dependencies, scoped file icons at desktop and phone widths, keyboard opens plan without starting work'
  )
}
// Private loopback driver only. Keep production authentication, scheduler,
// writeback and the actual desktop controls in the test.
const server = createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
    res.writeHead(404)
    res.end()
    return
  }
  const chunks: Buffer[] = []
  for await (const part of req) chunks.push(part)
  const payload = JSON.parse(Buffer.concat(chunks).toString())
  const prompt = JSON.stringify(payload.messages)
  replies.push(prompt)
  const content = load
    ? mockPatch
    : replies.length === 1
      ? context
      : replies.length === 3 && prompt.includes(planCommand)
        ? JSON.stringify(plan)
        : '<<<FILE: shipping.mjs>>>\nexport const fee = 8\n<<<END_FILE>>>'
  if (replies.length > 1) await wait(1300)
  const id = `offline-${replies.length}`
  const usage = { prompt_tokens: 41, completion_tokens: 25, total_tokens: 66 }
  if (payload.stream) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const row = {
      id,
      choices: [{ delta: { role: 'assistant', content }, finish_reason: 'stop', index: 0 }],
      usage,
    }
    res.end(`data: ${JSON.stringify(row)}\n\ndata: [DONE]\n\n`)
    return
  }
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(
    JSON.stringify({
      id,
      choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop', index: 0 }],
      usage,
    })
  )
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const address = server.address()
assert(address && typeof address !== 'string')
server.unref()
const host = Object.fromEntries(
  Object.entries(process.env).filter(([k]) =>
    /^(?:SystemRoot|windir|PATH|PATHEXT|SystemDrive|ComSpec|OS|PROCESSOR_ARCHITECTURE|TMP|TEMP|TMPDIR|ProgramFiles|ProgramFiles\(x86\)|ProgramData|PROCESSOR_IDENTIFIER|NUMBER_OF_PROCESSORS|CommonProgramFiles|PUBLIC|PSModulePath|USERDOMAIN|USERNAME)$/i.test(
      k
    )
  )
)

// Exercise both ways an IME can report Enter while selecting a candidate.
// A held Enter after composition must still submit just one task.
async function submitWithKeyboard(page: Page) {
  const command = page.getByRole('textbox', { name: '工程需求' })
  await command.focus()
  await command.press('End')
  const text = await command.inputValue()
  const accepted = await command.evaluate((field) =>
    [
      { isComposing: true, keyCode: 13 },
      { isComposing: false, keyCode: 229 },
    ].map((ime) => {
      const init = { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true, ...ime }
      const event = new KeyboardEvent('keydown', init)
      if (event.isComposing !== ime.isComposing || event.keyCode !== ime.keyCode)
        throw Error('IME event not supported')
      const allowed = field.dispatchEvent(event)
      field.dispatchEvent(new KeyboardEvent('keyup', init))
      return allowed
    })
  )
  assert.deepEqual(accepted, [true, true])
  assert.equal(await command.inputValue(), text)
  await command.press('Shift+Enter')
  assert.equal(await command.inputValue(), `${text}\n`)
  assert.equal(await page.locator('.n-exec').count(), 0)
  assert.equal(replies.length, 1)
  await command.press('Backspace')
  assert.equal(await command.inputValue(), text)
  await page.keyboard.down('Enter')
  await page.keyboard.down('Enter')
  await page.keyboard.up('Enter')
}

async function sizeTest(page: Page) {
  const cdp = await page.context().newCDPSession(page)
  async function size(width: number, height: number) {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    })
    await wait(240)
  }
  const grip = page.getByRole('separator', { name: '调整工作区宽度' })
  const read = async () => Number(await grip.getAttribute('aria-valuenow'))
  async function fits(expected?: number) {
    const metrics = await page.evaluate(() => {
      const zone = document.querySelector<HTMLElement>('.n-conversation-zone')
      const chat = document.querySelector<HTMLElement>('.n-chat')
      const work = document.querySelector<HTMLElement>('.n-workbench')
      if (!zone || !chat || !work) throw Error('missing workbench')
      return {
        available: zone.clientWidth,
        work: work.offsetWidth,
        chat: chat.offsetWidth,
        overflow: Math.max(
          work.scrollWidth - work.clientWidth,
          chat.scrollWidth - chat.clientWidth,
          document.documentElement.scrollWidth - innerWidth
        ),
      }
    })
    assert(metrics.overflow <= 1, JSON.stringify(metrics))
    assert(Math.abs(metrics.chat + metrics.work - metrics.available) <= 1)
    assert(Math.abs(metrics.work - (metrics.available * (expected ?? 100)) / 100) <= 1)
  }
  try {
    await grip.focus()
    for (const [key, to] of [
      ['Home', 35],
      ['End', 65],
      ['ArrowRight', 64],
      ['Enter', 50],
    ] as const) {
      await grip.press(key)
      assert.equal(await read(), to)
      await fits(to)
    }
    const box = await grip.boundingBox()
    assert(box)
    await page.mouse.move(box.x + 6, box.y + 130)
    await page.mouse.down()
    await page.mouse.move(box.x + 132, box.y + 130, { steps: 4 })
    await page.mouse.up()
    const width = await read()
    assert(width > 35 && width < 47)
    await fits(width)
    await grip.dblclick()
    assert.equal(await read(), 50)
    await size(980, 720)
    await fits(50)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    for (const width of [390, 320]) {
      await size(width, 770)
      await fits()
      assert(!(await grip.isVisible()))
      assert.equal(
        await page.locator('.n-workbench').evaluate((el) => getComputedStyle(el).animationName),
        'none'
      )
    }
    await capture('diff-small')
    await page.emulateMedia({ reducedMotion: 'reduce', forcedColors: 'active' })
    await page.waitForFunction(() => matchMedia('(forced-colors: active)').matches)
    await fits()
    await size(1440, 900)
    await page.emulateMedia({ reducedMotion: 'no-preference', forcedColors: 'none' })
    await fits(50)
    console.log('PASS 35–65%, drag, keyboard, reset, narrow view and reduced motion')
  } finally {
    await cdp.detach()
  }
}

const source = path.resolve(import.meta.dirname, '../..')
const root = path.basename(source) === '.dist-node' ? path.dirname(source) : source
const desktop = path.join(root, 'desktop'),
  exe = process.argv[2]
    ? path.resolve(process.argv[2])
    : process.env.NEKO_VERIFY_ELECTRON || path.join(desktop, 'node_modules/electron/dist/electron.exe')
const display = studioWindow(!!load)
const args = [
  `--user-data-dir=${profile}`,
  '--remote-debugging-address=127.0.0.1',
  '--remote-debugging-port=0',
  '--no-first-run',
  ...display.switches,
]
if (!process.argv[2]) args.push(desktop)
if (load) console.log('Keep the isolated Neko window in the foreground during the workload check.')
const launched = Date.now()
const child = spawn(exe, args, {
  windowsHide: display.windowsHide,
  cwd: desktop,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: {
    ...host,
    USERPROFILE: home,
    HOME: home,
    LOCALAPPDATA: local,
    APPDATA: roaming,
    XDG_CONFIG_HOME: home,
    NEKO_HOME: profile,
    NEKO_VERIFY_WINDOW: display.visibility,
    NEKO_SIMULATION: '1',
    NEKO_LOCAL_MODEL: 'neko-form-preview',
    NEKO_LOCAL_PORT: String(address.port),
    NEKO_AGY_ENABLED: '0',
    NEKO_CODEX_ENABLED: '0',
    NEKO_BAILIAN_ENABLED: '0',
  },
})
const ended = once(child, 'exit')
if (load && child.pid) console.log('NEKO_LOAD_PID', child.pid, process.pid)
watchCrashpad('Studio', child.stderr, child.stdout)
const engines: number[] = []
let startup = ''
child.stdout.on('data', (chunk) => {
  const lines = (startup + chunk.toString()).split(/\r?\n/)
  startup = (lines.pop() ?? '').slice(-128)
  for (const line of lines) {
    const marker = line.match(/^\[neko\] engine pid (\d+)$/)
    if (marker) engines.push(Number(marker[1]))
  }
})
let logs = '',
  browser: import('playwright-core').Browser | undefined,
  page: import('playwright-core').Page | undefined,
  url = ''
for (const s of [child.stderr, child.stdout])
  s.on('data', (b) => {
    logs = (logs + b.toString()).slice(-32000)
  })
let initialEngine: ReturnType<typeof verifyWindowsEngine> | undefined
async function checkEngine(
  cdp: import('playwright-core').CDPSession,
  index: 0 | 1,
  origin: string,
  action: 'inspect' | 'crash'
) {
  const { processInfo } = await cdp.send('SystemInfo.getProcessInfo')
  const pid = engines[index]
  assert.equal(child.exitCode, null)
  assert.equal(child.signalCode, null)
  assert.equal(engines.length, index + 1)
  if (process.platform === 'win32') {
    assert.ok(child.pid)
    assert.deepEqual(
      processInfo.filter((row) => row.id === child.pid).map((row) => row.type),
      ['browser']
    )
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/)
    const base = process.argv[2]
      ? path.join(path.dirname(exe), 'resources/app')
      : path.join(root, '.dist-node')
    const target = {
      browser: child.pid,
      engine: pid,
      exe,
      entry: path.join(base, 'desktop/engineProcess.mjs'),
      args,
      launched,
      port: Number(new URL(origin).port),
    }
    if (action === 'inspect') {
      assert.equal(index, 0)
      assert.equal(initialEngine, undefined)
      initialEngine = verifyWindowsEngine(target)
    } else {
      assert.ok(initialEngine)
      simulateWindowsEngineExit(target, initialEngine, index)
    }
    return
  }
  assertRecoveryTarget(processInfo, child.pid, pid)
  if (action === 'crash') process.kill(pid, 'SIGKILL')
}
async function verifyPreviewBoundary(page: Page) {
  const result = await page.evaluate(async () => {
    const { desktopAPI } = window as unknown as {
      desktopAPI: { previewDocument: (html: string) => Promise<string> }
    }
    const marker = crypto.randomUUID()
    const script = document.createElement('script')
    script.textContent = 'document.documentElement.dataset.nekoUnsafe=true'
    document.head.append(script)
    script.remove()
    if (document.documentElement.dataset.nekoUnsafe) throw Error('Studio allowed inline script')
    const payload = `<!doctype html><script src="data:text/javascript,window.nekoData%3Dtrue"></script>
      <script>
      let readable = false
      try {readable=!!parent.document}catch{}
      parent.postMessage({marker:"${marker}", readable, bridge:!!window.desktopAPI, data:window.nekoData},'*')
      </script>`
    const target = await desktopAPI.previewDocument(payload)
    const frame = document.createElement('iframe')
    frame.hidden = true
    frame.setAttribute('sandbox', 'allow-scripts')
    frame.src = target
    return new Promise((resolve, reject) => {
      function cleanup() {
        clearTimeout(timeout)
        window.removeEventListener('message', receive)
        frame.remove()
      }
      function receive(event: MessageEvent) {
        if (event.source !== frame.contentWindow || event.data?.marker !== marker) return
        cleanup()
        resolve({
          origin: event.origin,
          readable: event.data.readable,
          bridge: event.data.bridge,
          data: event.data.data,
        })
      }
      const timeout = setTimeout(() => {
        cleanup()
        reject(Error('Isolated HTML did not run'))
      }, 8000)
      window.addEventListener('message', receive)
      document.body.append(frame)
    })
  })
  assert.deepEqual(result, { origin: 'null', readable: false, bridge: false, data: true })
  console.log('PASS Studio CSP and opaque static preview with inline and data scripts')
}

async function verifyRecovery(browser: import('playwright-core').Browser, page: Page) {
  const cdp = await browser.newBrowserCDPSession()
  const writes = await stat(file, { bigint: true })
  const count = replies.length
  try {
    await checkEngine(cdp, 0, url, 'crash')
    for (let i = 0; i < 240 && !logs.includes('[neko] recovered '); i++) await wait(250)
    const next = logs.match(/\[neko\] recovered (http:\/\/127\.0\.0\.1:\d+)\s/)?.[1]
    assert.ok(next)
    assert.notEqual(engines[0], engines[1])
    await page.waitForURL(`${next}/`)
    await page.locator('.ns5').first().waitFor()
    const health = await page.evaluate(async () => (await fetch('/api/health', { cache: 'no-store' })).json())
    assert.equal(health.ok, true)
    await capture('engine-recovered')
    await checkEngine(cdp, 1, next, 'crash')
    await page.getByRole('heading', { name: '已暂停任务操作' }).waitFor()
    assert.ok(page.url().startsWith('data:text/html'))
    assert.equal(await page.locator('input,button,textarea,a').count(), 0)
    await wait(1000)
    assert.equal(engines.length, 2)
    assert.equal(child.exitCode, null)
    assert.equal(replies.length, count)
    const after = await stat(file, { bigint: true })
    assert.equal(after.ino, writes.ino)
    assert.equal(after.mtimeNs, writes.mtimeNs)
    assert.equal((await readFile(file, 'utf8')).trim(), 'export const fee = 8')
    await capture('engine-protected')
    console.log('PASS one engine restart, protected second exit, no repeated inference or write')
  } finally {
    await cdp.detach()
  }
}

async function capture(key: string) {
  // The first paint after an emulated resize can be suspended in a hidden
  // Chromium window. Request a fresh frame on timeout, without clicking again.
  for (let i = 0; i < 3; i++) {
    try {
      assert(page)
      return await page.screenshot({ path: path.join(dir, `${key}.png`), timeout: 6000 })
    } catch (e) {
      if (!(e instanceof Error) || e.name !== 'TimeoutError' || i === 2) throw e
    }
  }
}
try {
  for (let i = 0; i < 160 && !url && child.exitCode == null; i++) {
    await wait(250)
    url = logs.match(/\[neko\] ready (http:\/\/127\.0\.0\.1:\d+)\s/)?.[1] ?? ''
  }
  if (!url) {
    const code = logs.match(/(?:ERROR|FATAL):[\w./\\-]+(?:[:(]\d+\)?)/)?.[0] ?? 'no startup marker'
    throw Error(`desktop did not launch (exit ${child.exitCode}, ${code})`)
  }
  const port = Number((await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0])
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
  if (process.env.NEKO_VERIFY_RECOVERY === '1') {
    // Fail before exercising the UI, then check again immediately before each simulated exit.
    const probe = await browser.newBrowserCDPSession()
    try {
      await checkEngine(probe, 0, url, 'inspect')
      console.log('PASS engine identity before UI actions')
    } finally {
      await probe.detach()
    }
  }
  page = browser
    .contexts()[0]
    .pages()
    .find((p) => p.url().startsWith(`${url}/`))
  assert(page)
  page.setDefaultTimeout(25000)
  await checkStudio(page, browser)
} catch (e) {
  if (page) await capture('issue').catch(() => {})
  throw e
} finally {
  server.closeAllConnections()
  server.close()
  await page?.close().catch(() => {})
  await browser?.close().catch(() => {})
  if (child.exitCode === null) await Promise.race([ended, wait(8000, null, { ref: false })])
  if (child.exitCode === null) {
    child.kill()
    await ended.catch(() => {})
  }
  await finishVerification(dir, 3, verificationRoot, true).catch((error) =>
    console.warn('验收记录暂未轮转', error.message)
  )
}

async function checkStudio(page: Page, browser: import('playwright-core').Browser) {
  const errors: Array<string> = []
  page.on('pageerror', (e) => errors.push(e.name))
  if (!load) await verifyPreviewBoundary(page)
  const activePage = page
  const button = (name: string | RegExp) => activePage.getByRole('button', { name, exact: true }).first()

  const cdp = await page.context().newCDPSession(page)
  if (load) {
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false })
    await page.bringToFront()
  }
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  })
  await button('稍后设置')
    .click({ timeout: 5000 })
    .catch(() => {})
  await button('找工友').click()
  const localWorker = page.locator('button.n-entry').filter({ hasText: '本机模型' }).first()
  await localWorker.waitFor()
  if (load) {
    const result = await verifyLoad(page, cdp, () => localWorker.click(), site, load)
    assert.deepEqual(errors, [])
    assert.equal(replies.length, 1)
    assert.equal(await readFile(file, 'utf8'), original)
    console.log(`NEKO_LOAD ${JSON.stringify(result)}`)
    return
  }
  await verifyStreamingRender(page, () => localWorker.click())
  // Keep the simulated seat change in the same document as the stream fixture.
  // A reload below restores the live local service before any actual request.
  await button('执行').click()
  const switchCommand = page.getByRole('textbox', { name: '工程需求' })
  await switchCommand.fill('保留当前工程需求')
  await page.locator('.n-tools input[type=file]').setInputFiles({
    name: 'keep-after-switch.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('local attachment kept on a model revision'),
  })
  const retained = page.getByText('keep-after-switch.txt', { exact: false }).first()
  await retained.waitFor()
  await page.evaluate(async () => {
    const { channels } = await fetch('/api/orchestration/channels').then((r) => r.json())
    if (channels.length !== 1 || channels[0].members.length !== 1) throw Error('expected one test worker')
    const channel = channels[0]
    channel.revision += 1
    channel.members[0].key = 'fixture-model-revision'
    const detail = JSON.stringify({ channel, activity: [] })
    window.dispatchEvent(new CustomEvent('fixture:delta', { detail }))
  })
  await page.getByText(/已切至新档位/).waitFor({ timeout: 5000 })
  assert(await retained.isVisible())
  assert.equal(await switchCommand.inputValue(), '保留当前工程需求')
  assert.equal(await button('执行').getAttribute('aria-pressed'), 'true')
  assert.equal(replies.length, 0)
  await capture('model-change')
  console.log('PASS simulated model revision keeps execution mode, request and attachment')
  await page.reload()
  const draft = page.locator('.n-compose textarea')
  await draft.fill('按哪种单位计价？')
  await draft.press('Enter')
  await page.locator('.n-log').getByText(context, { exact: false }).last().waitFor()
  await page.locator('.n-busy').first().waitFor({ state: 'detached' })
  assert.equal(replies.length, 1)
  await button('执行').click()
  const command = page.getByRole('textbox', { name: '工程需求' })
  await command.fill('修改 shipping.mjs 将运费调整为 8')
  assert.equal(await page.locator('dialog:visible').count(), 0)
  assert(await button('开始执行').isDisabled())
  const view = button('查看本轮问答')
  await view.focus()
  await page.keyboard.press('Enter')
  const preview = page.getByRole('dialog', { name: '本轮携带的问答' })
  await preview.getByText('按哪种单位计价？', { exact: true }).waitFor()
  await preview.getByText(context, { exact: true }).waitFor()
  assert.equal(await preview.getByRole('listitem').count(), 2)
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 320,
    height: 680,
    deviceScaleFactor: 1,
    mobile: false,
  })
  await wait(250)
  assert(
    await preview.evaluate(
      (el) => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= innerWidth
    )
  )
  await capture('history-small')
  await page.keyboard.press('Escape')
  await preview.waitFor({ state: 'hidden' })
  await page.waitForFunction(
    () => document.activeElement?.getAttribute('aria-label') === '查看本轮问答',
    undefined,
    { timeout: 3000 }
  )
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  })
  await view.click()
  await preview.getByRole('button', { name: '本次不带问答' }).click()
  await view.waitFor({ state: 'hidden' })
  const recent = page.getByRole('checkbox', { name: /最近问答/ })
  assert.equal(await recent.isChecked(), false)
  assert.equal(await command.inputValue(), '修改 shipping.mjs 将运费调整为 8')
  await recent.check()
  await view.waitFor()
  assert.equal(replies.length, 1)
  // Prebind the temporary fixture through the same preferences route as the
  // native directory picker. Never interact with the user's OS file dialog.
  await page.evaluate(async (dir) => {
    const { channels } = await fetch('/api/orchestration/channels').then((r) => r.json())
    if (channels.length !== 1) throw Error('unexpected verification channel')
    const { id } = channels[0]
    const result = await fetch(`/api/orchestration/channels/${id}/preferences`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'project', path: dir }),
    })
    if (!result.ok) throw Error(`binding failed ${result.status}`)
  }, site)
  await page.locator('.n-execution-settings').getByText(site, { exact: true }).waitFor()
  const input = page.locator('.n-tools input[type=file]')
  await input.setInputFiles({ name: 'fee-guide.txt', mimeType: 'text/plain', buffer: Buffer.from(guide) })
  await page.getByText('fee-guide.txt', { exact: false }).first().waitFor()
  assert(await button('开始执行').isEnabled())
  const requestText = await command.inputValue()
  await command.fill('修改 src/credentialParser.ts 里的提示')
  assert(await button('开始执行').isEnabled())
  await command.fill('修改 .env 和 id_rsa')
  assert(await button('开始执行').isDisabled())
  await page
    .getByText(/受保护路径「\.env」/)
    .first()
    .waitFor({ timeout: 5000 })
  await command.fill(requestText)
  assert.equal(replies.length, 1)
  await submitWithKeyboard(page)
  const card = page.locator('.n-exec')
  await card.waitFor()
  assert.equal(await page.locator('dialog:visible').count(), 0)
  await card.getByText('待确认合并', { exact: true }).waitFor({ timeout: 60000 })
  assert.equal(await readFile(file, 'utf8'), original)
  assert.equal(replies.length, 2)
  assert.equal(await card.count(), 1)
  console.log('PASS IME composition, Shift+Enter and single task on repeated Enter')
  assert(replies[1].includes(guide))
  assert(replies[1].includes(context))
  await assertTier(card, 'L0')
  await card.getByText(/未运行行为测试/).waitFor()
  await draft.fill('审批期间保留这条草稿')
  await input.setInputFiles({
    name: 'draft-note.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('仅供下一轮参考'),
  })
  const attachment = page.getByText('draft-note.txt', { exact: false }).first()
  await attachment.waitFor()
  const link = card.locator('.n-exec-file').first()
  await link.focus()
  await page.keyboard.press('Enter')
  const workspace = page.getByRole('complementary', { name: '任务工作区' })
  const panelButton = (name: string) => workspace.getByRole('button', { name, exact: true }).first()
  const diff = workspace.locator('.diff-pane')
  await diff.getByText('export const fee = 8', { exact: false }).first().waitFor()
  assert((await diff.innerText()).includes('export const fee = 4'))
  assert(!(await workspace.evaluate((el) => el.matches(':modal'))))
  await panelButton('确认并写入项目').waitFor()
  await wait(350)
  await capture('diff')
  await sizeTest(page)
  await page.keyboard.press('Escape')
  await workspace.waitFor({ state: 'hidden' })
  await page.waitForFunction(() => document.activeElement?.matches('.n-exec-file'))
  assert.equal(await draft.inputValue(), '审批期间保留这条草稿')
  await attachment.waitFor()
  await card.getByRole('button', { name: '终端', exact: true }).click()
  await panelButton('交互终端').waitFor()
  await panelButton('文件').click()
  await workspace.locator('.n-code').getByText('4', { exact: true }).first().waitFor()
  await panelButton('预览').click()
  await workspace.getByText('连接本地预览', { exact: true }).first().waitFor()
  await card.getByRole('button', { name: '审阅 Diff', exact: true }).click()
  await diff.getByText(/未运行行为测试/).waitFor()
  await diff.getByRole('button', { name: '需要修改' }).waitFor()
  const approve = panelButton('确认并写入项目')
  await approve.waitFor()
  assert.equal(await diff.getByRole('button', { name: '确认并写入项目' }).count(), 1)
  await approve.focus()
  await capture('confirm')
  assert.equal(await readFile(file, 'utf8'), original)
  await approve.click()
  await page.locator('.n-exec[data-status=completed]').waitFor({ timeout: 40000 })
  assert.equal((await readFile(file, 'utf8')).trim(), 'export const fee = 8')
  assert.equal(replies.length, 2)
  assert.equal(await draft.inputValue(), '审批期间保留这条草稿')
  await attachment.waitFor()
  await capture('accepted')
  await reviewGraph(page)
  if (process.env.NEKO_VERIFY_RECOVERY === '1') await verifyRecovery(browser, page)
  assert.deepEqual(errors, [])
  console.log(
    'PASS discussion, attachment, Enter, inline L0 progress, file navigation, terminal, preview, final approval, single write and intact draft'
  )
}
