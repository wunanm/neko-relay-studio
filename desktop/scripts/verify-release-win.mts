// Windows release acceptance. Always use disposable directories. Never run an
// installer against the user's normal installation, registry or shortcuts.

import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { promisify } from 'node:util'
import { chromium } from 'playwright-core'
import { verificationRoot } from '../../backend/scripts/verification-temp.mts'
import { tcpPort } from '../../backend/src/tcpPort.mts'
import { auditProfile } from './audit-profile.mts'
import { sampleProject } from './release-fixture.mts'

assert.equal(process.platform, 'win32')
const desktop = path.resolve(import.meta.dirname, '..')
const [mode = 'fresh', dist = path.join(desktop, 'dist')] = process.argv.slice(2)
assert.ok(['fresh', 'upgrade', 'clean-upgrade', 'adapter', 'dev'].includes(mode))
const cleanUpgrade = mode === 'clean-upgrade'
const root = await mkdtemp(path.join(verificationRoot, `win3-${cleanUpgrade ? 'upgrade' : mode}-`))
const installation = path.join(root, 'Neko Relay Studio')
const profile = path.join(root, 'User', 'AppData', 'Roaming', 'Neko Relay Studio')
const site = path.join(root, '首个项目')
const exe =
  mode === 'dev'
    ? path.join(desktop, 'node_modules/electron/dist/electron.exe')
    : path.join(installation, 'neko.exe')
const app = path.join(installation, 'resources/app')
const read = async (file: string) => (await readFile(file, 'utf8')).replace(/^\uFEFF/, '').trim()
const json = async (file: string) => JSON.parse(await read(file))
const latest = (await json(path.join(desktop, 'package.json'))).version
const setup = (v: string) =>
  path.resolve(
    v === latest ? dist : process.env.NEKO_CHECK_BASELINE_DIR || dist,
    `Neko-Relay-Studio-${v}-win-x64.exe`
  )
const releases: { version: string; sha256: string; mode: string }[] = []
const sys = process.env.SystemRoot ?? 'C:\\Windows'
const env = {
  ...Object.fromEntries(
    [
      'SystemRoot',
      'windir',
      'ComSpec',
      'PATHEXT',
      'SystemDrive',
      'PROCESSOR_ARCHITECTURE',
      'NUMBER_OF_PROCESSORS',
      'ProgramFiles',
      'ProgramFiles(x86)',
      'ProgramW6432',
      'CommonProgramFiles',
      'ProgramData',
      'USERNAME',
      'USERDOMAIN',
    ]
      .map((k) => [k, process.env[k]])
      .filter(([, v]) => v)
  ),
  PATH: [sys, path.join(sys, 'System32'), path.join(sys, 'System32/WindowsPowerShell/v1.0')].join(';'),
  HOME: path.join(root, 'User'),
  NEKO_VERIFICATION_ROOT: verificationRoot,
  USERPROFILE: path.join(root, 'User'),
  APPDATA: path.dirname(profile),
  LOCALAPPDATA: path.join(root, 'User/AppData/Local'),
  TMP: path.join(root, 'temp'),
  TEMP: path.join(root, 'temp'),
  NEKO_HOME: profile,
  NEKO_VERIFY_WINDOW: 'hidden',
  NEKO_SIMULATION: '1',
  NEKO_CODEX_ENABLED: '0',
  NEKO_BAILIAN_ENABLED: '0',
  NEKO_AGY_ENABLED: '0',
}
if (mode === 'adapter') {
  env.PATH = process.env.PATH
  for (const name of ['GO', 'CARGO', 'RUSTC', 'RUSTDOC']) {
    const variable = `NEKO_${name}_EXECUTABLE`
    if (process.env[variable]) env[variable] = process.env[variable]
  }
}
console.log('Isolated run', root)
for (const dir of [site, env.APPDATA, env.LOCALAPPDATA, env.TEMP]) await mkdir(dir, { recursive: true })
const hash = async (file: string) =>
  createHash('sha256')
    .update(await readFile(file))
    .digest('hex')
async function fileTree(dir: string) {
  const entries = []
  for (const item of await readdir(dir, { recursive: true, withFileTypes: true })) {
    assert.ok(item.isDirectory() || item.isFile())
    if (item.isFile()) {
      const file = path.join(item.parentPath, item.name)
      entries.push([path.relative(dir, file), await hash(file)])
    }
  }
  assert.ok(entries.length > 1)
  return entries.sort(([a], [b]) => a.localeCompare(b))
}
async function install(version: string, file = setup(version)) {
  assert.equal(path.dirname(installation), root)
  const expected = (await read(`${setup(version)}.sha256`)).split(/\s+/)[0].toLowerCase()
  assert.match(expected, /^[0-9a-f]{64}$/)
  assert.equal(await hash(file), expected)
  const args = [
    '/VERYSILENT',
    '/SUPPRESSMSGBOXES',
    '/NORESTART',
    '/SP-',
    '/NEKOCHECK=1',
    '/NOICONS',
    '/NOCLOSEAPPLICATIONS',
    '/NORESTARTAPPLICATIONS',
    `/DIR=${installation}`,
    `/LOG=${path.join(root, `install-${releases.length}.log`)}`,
  ]
  await promisify(execFile)(file, args, { windowsHide: true, cwd: root, timeout: 300000, env })
  assert.equal((await json(path.join(app, 'package.json'))).version, version)
  assert.equal(await read(path.join(installation, 'neko-source.txt')), file)
  const config = await json(path.join(app, 'desktop/release.json'))
  await installedCheck('manifest', version, file)
  releases.push({ version, sha256: expected, mode: config.mode })
  console.log('PASS install, manifest and hash', version)
}
async function installedCheck(action: string, version: string, file = '') {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      path.join(
        import.meta.dirname,
        import.meta.filename.endsWith('.mts') ? '../../.dist-node/desktop/scripts' : '.',
        'installed-check.mjs'
      ),
      root,
      action,
      version,
      file,
    ],
    { windowsHide: true, timeout: 300000, ...(cleanUpgrade && { env }) }
  )
  if (stdout.trim()) console.log(stdout.trim())
}

const html =
  '<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<style>*{box-sizing:border-box}body{background:#f5f1e8;color:#1a362e;font:16px system-ui;padding:5%}main{max-width:420px;margin:auto}' +
  'h1{font-size:28px}label{display:block;background:#fffdf9;padding:16px;margin:8px 0;border-radius:8px}input{accent-color:#206f59}</style>' +
  '<main><h1>今天的三件事</h1><output aria-live="polite">0 / 3</output>' +
  ['散步十五分钟', '给绿植浇水', '整理明日计划']
    .map((v) => `<label><input type="checkbox"> ${v}</label>`)
    .join('') +
  '<script>document.onchange=()=>document.querySelector("output").textContent=document.querySelectorAll(":checked").length+" / 3"</script></main></html>'
const name = 'Neko 本地验收',
  model = 'neko-sample-3',
  filename = 'neko-todo.html'
let calls = 0,
  catalogs = 0
const provider = createServer(async (req, res) => {
  res.setHeader('Content-Type', 'application/json')
  if (req.url === '/v1/models') {
    catalogs++
    return res.end(JSON.stringify({ data: [{ id: model }] }))
  }
  if (req.url !== '/v1/chat/completions') return res.writeHead(404).end()
  let raw = ''
  for await (const chunk of req) raw += chunk
  const body = JSON.parse(raw)
  if (body.model !== model) return res.writeHead(400).end()
  calls++
  const content = raw.includes(filename)
    ? `<<<FILE: ${filename}>>>\n${html}\n<<<END_FILE>>>`
    : '三条验收标准。空列表、正常进度、全部完成。'
  res.end(
    JSON.stringify({
      id: `sample-${calls}`,
      choices: [{ message: { content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 93, completion_tokens: 26 },
    })
  )
})

let page: import('playwright-core').Page | undefined
let browser: import('playwright-core').Browser | undefined,
  child: ReturnType<typeof spawn> | undefined,
  ended: Promise<unknown[]>,
  cdp: import('playwright-core').CDPSession,
  logs = '',
  url = ''
const errors: Array<string> = []

function currentPage() {
  assert(page)
  return page
}
const button = (
  name: string | RegExp,
  scope: import('playwright-core').Page | import('playwright-core').Locator = currentPage()
) => scope.getByRole('button', { name, exact: typeof name === 'string' }).first()
async function start() {
  logs = ''
  url = ''
  const args = [
    `--user-data-dir=${profile}`,
    '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=0',
    '--no-first-run',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-gpu',
  ]
  if (mode === 'dev') args.push(desktop)
  child = spawn(exe, args, { windowsHide: true, cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] })
  ended = once(child, 'exit')
  for (const stream of [child.stdout, child.stderr])
    stream?.on('data', (v) => {
      logs = (logs + v.toString()).slice(-6000)
    })
  for (let i = 0; i < 400 && !url && child.exitCode === null; i++) {
    await wait(150)
    url = logs.match(/\[neko\] ready (http:\/\/127\.0\.0\.1:\d+)\s/)?.[1] ?? ''
  }
  assert.ok(url, logs)
  const port = Number((await read(path.join(profile, 'DevToolsActivePort'))).split('\n')[0])
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
  page = browser
    .contexts()[0]
    .pages()
    .find((p) => p.url().startsWith(`${url}/`))
  assert.ok(page)
  currentPage().setDefaultTimeout(35000)
  currentPage().on('pageerror', (e) => errors.push(e.message))
  cdp = await currentPage().context().newCDPSession(page)
  await resize(1440, 940)
}
async function close() {
  await page?.close().catch(() => {})
  page = undefined
  await browser?.close().catch(() => {})
  browser = undefined
  if (child?.exitCode === null) await Promise.race([ended, wait(8000, null, { ref: false })])
  if (child?.exitCode === null) {
    child.kill()
    await ended
    throw Error('Desktop failed to exit cleanly')
  }
  assert.equal(child?.exitCode ?? 0, 0)
  child = undefined
}
async function resize(width: number, height: number) {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
  await wait(450)
}
async function capture(key: string) {
  for (let i = 0; i < 3; i++) {
    try {
      return await currentPage().screenshot({ path: path.join(root, `${key}.png`), timeout: 5000 })
    } catch (e) {
      if (!(e instanceof Error) || e.name !== 'TimeoutError' || i === 2) throw e
    }
  }
}
async function fit(scope: import('playwright-core').Locator, key: string) {
  const widths = await scope.evaluate((el) => [
    el.clientWidth,
    el.scrollWidth,
    el.getBoundingClientRect().left,
    el.getBoundingClientRect().right,
    innerWidth,
  ])
  assert.ok(
    widths[0] > 0 && widths[1] <= widths[0] + 2 && widths[2] >= -1 && widths[3] <= widths[4] + 1,
    `${key} ${widths}`
  )
}
async function connect() {
  const dialog = currentPage().getByRole('dialog', { name: '欢迎使用 Neko' })
  await dialog.waitFor()
  await fit(dialog, 'welcome')
  await capture('welcome')
  await button('组建团队', dialog).click()
  await button('添加 API', dialog).click()
  await dialog.getByLabel('成员名称').fill(name)
  await dialog.getByLabel('API 地址').fill(`http://127.0.0.1:${tcpPort(provider)}/v1`)
  await dialog.getByLabel('模型 ID').fill(model)
  await button('保存', dialog).click()
  await dialog.getByText(name, { exact: true }).waitFor()
  await button('验证连接', dialog).click()
  await dialog.getByText('模型目录已确认').waitFor()
  assert.equal(calls, 0)
  assert.equal(catalogs, 1)
  await capture('connected')
  await resize(390, 844)
  await fit(dialog, 'mobile')
  await capture('connected-mobile')
  await resize(1440, 940)
  console.log('PASS clean profile, add API and verify model catalog')
  return dialog
}
async function deliver(baseline?: string) {
  const old = baseline === '2.6.2'
  const legacyDialog = !!baseline && baseline !== '7.0.0'
  const wizard = await connect()
  const example = button(old ? '试用示例任务' : '试做待办网页', wizard)
  await example.focus()
  await currentPage().keyboard.press('Enter')
  const dialog = currentPage().getByRole('dialog', { name: legacyDialog ? '新建任务' : '高级自定义编排' })
  await dialog.locator('.ns-location input').first().fill(site)
  const consent = dialog.getByRole('checkbox', { name: /本次允许将需求/ })
  await consent.waitFor()
  assert.ok(await button('预览计划', dialog).isDisabled())
  await consent.focus()
  await currentPage().keyboard.press('Space')
  await capture('draft')
  await button('预览计划', dialog).click()
  await button('确认执行').waitFor()
  assert.equal(calls, 0)
  assert.deepEqual(await readdir(site), [])
  await button('确认执行').click()
  const approve = button(old ? '确认交付' : '确认并写入项目')
  await approve.waitFor()
  assert.equal(calls, 1)
  assert.deepEqual(await readdir(site), [])
  if (!old) {
    await capture('candidate')
    await button('预览候选网页').click()
    await preview('preview')
    if (legacyDialog) await button(/进度$/, currentPage().locator('.pane-tabs')).click()
    else await button('进度与审批', currentPage().locator('.n-workbench .n-desk-tools')).click()
  }
  await approve.click()
  if (old)
    await currentPage()
      .getByText('三条验收标准。空列表、正常进度、全部完成。', { exact: true })
      .first()
      .waitFor()
  else {
    await button('预览已交付网页').waitFor()
    assert.deepEqual(await readdir(site), [filename])
    assert.equal(await read(path.join(site, filename)), html)
    await button('预览已交付网页').click()
    await preview('delivery')
  }
  assert.equal(calls, 1)
  console.log('PASS explicit consent, plan, candidate and delivery')
}
async function preview(key: string) {
  const frame = currentPage().frameLocator('.iframe-stage iframe').first()
  const box = frame.getByRole('checkbox').first()
  await box.waitFor()
  await box.focus()
  await currentPage().keyboard.press('Space')
  await frame.getByText('1 / 3', { exact: true }).waitFor()
  await capture(key)
  await resize(390, 844)
  await fit(frame.locator('body'), key)
  await capture(`${key}-mobile`)
  await box.uncheck()
  await frame.getByText('0 / 3', { exact: true }).waitFor()
  await resize(1440, 940)
}
async function backup() {
  await button('版本与数据').click()
  const d = currentPage().getByRole('dialog', { name: '版本与数据' })
  await button('备份与迁移', d).click()
  await button('创建备份', d).click()
  await d
    .getByText(/手动备份/)
    .first()
    .waitFor()
  await capture('backup')
  await button('关闭版本面板', d).click()
}
const nativeSite = path.join(root, '试算工具')
const title = '工程联合验收 · 单价'
async function nativeTask(deliver = false) {
  await installedCheck(deliver ? 'deliver' : 'candidate', latest)
}
async function view(element: import('playwright-core').Locator, key: string) {
  await element.evaluate((el) => el.scrollIntoView({ block: 'center' }))
  await wait(320)
  await fit(element, key)
  await capture(key)
}
async function adapters() {
  env.NEKO_LOCAL_MODEL = model
  env.NEKO_LOCAL_PORT = String(tcpPort(provider))
  await nativeTask()
  await start()
  await button('稍后设置')
    .click({ timeout: 4500 })
    .catch(() => {})
  await button('全部项目').click()
  await currentPage().locator('.n-project-index .orca-task-row').filter({ hasText: title }).click()
  const result = currentPage().getByRole('region', { name: '各工程验收结果' }).first()
  await result.getByText(/发现 2 项 · 通过 1 · 失败 0 · 跳过 1/).waitFor()
  assert.equal(await result.getByText('测试通过', { exact: true }).count(), 2)
  await view(result, 'report')
  await resize(390, 844)
  await view(result, 'report-mobile')
  await resize(1440, 940)
  await button('仅重新验收').click()
  await button('确认并写入项目').click({ timeout: 180000 })
  await currentPage().getByText('已写入项目', { exact: true }).first().waitFor()
  assert.equal(calls, 0)
  const cost = currentPage().locator('.no-panel').first()
  await cost.locator('summary').first().click()
  await cost
    .locator('.no-caption')
    .getByText(/原生工作区/)
    .waitFor()
  await cost
    .locator('.no-caption')
    .getByText(/联合验收/)
    .waitFor()
  const value = (label: string) =>
    cost
      .getByRole('row', { name: new RegExp(label) })
      .locator('td')
      .first()
      .innerText()
  assert.equal(await value('审批操作'), '2')
  assert.equal(await value('其他干预'), '1')
  assert.equal(await value('按量实扣'), '—')
  await resize(390, 844)
  await view(cost, 'cost-mobile')
  await resize(1440, 940)
  console.log('PASS native execution, approvals, manual retest and missing bill in the cost panel')
  await selectTargets(true)
  await close()
  const data = audit()
  assert.equal(data.tasks, 1)
  assert.equal(data.calls, 2)
  assert.equal(data.tests, 2)
  flow.push({ phase: 'retested', ...data })
  console.log('PASS restart, no-call retest, keyboard, layout and selection reset')
}
async function selectTargets(available: boolean) {
  await button('全部项目').click()
  await currentPage().locator('.n-project-index').getByRole('button', { name: '高级自定义编排' }).click()
  const dialog = currentPage().getByRole('dialog', { name: '高级自定义编排' })
  const workspace = dialog.locator('.ns-location input').first()
  await workspace.fill(nativeSite)
  const custom = button(/自定义设置/, dialog)
  if ((await custom.getAttribute('aria-expanded')) === 'false') await custom.click()
  await dialog.getByRole('checkbox', { name: '自主工程', exact: true }).check()
  await button('识别工程', dialog).focus()
  await currentPage().keyboard.press('Enter')
  await dialog.getByText('识别结果 · 混合工程').waitFor()
  await dialog.getByRole('checkbox', { name: /原生工作区/ }).check()
  const scope = dialog.getByRole('group', { name: '项目自带测试' })
  await dialog.locator('.core-smart-scope summary').click()
  const go = scope.getByRole('checkbox', { name: /Go 工程验收 · api/ })
  const rust = scope.getByRole('checkbox', { name: /Rust 工程验收 · cli/ })
  const panel = dialog.getByRole('region', { name: '工程环境' })
  const check = async (file: string, title: string) => {
    await dialog.getByLabel('允许交付的文件').fill(file)
    await panel.getByText(title, { exact: true }).waitFor()
    await button('检查环境', panel).click()
    await panel
      .locator('.env-top')
      .getByText(available ? '检查通过' : '暂不可用', { exact: true })
      .waitFor({ timeout: 45000 })
  }
  for (const entry of [go, rust]) {
    await entry.focus()
    await currentPage().keyboard.press('Space')
    assert.ok(await entry.isChecked())
    if (available) {
      await check(entry === go ? 'api/cost.go' : 'cli/src/lib.rs', entry === go ? 'Go 工程' : 'Rust 工程')
      if (entry === go) await go.uncheck()
    }
  }
  if (available) await go.check()
  await check('api/cost.go\ncli/src/lib.rs', '联合验收')
  if (!available) {
    await panel.getByText(/请安装 Go 1\.20/).waitFor()
    await panel.getByText(/请安装含 cargo、rustc 和 rustdoc/).waitFor()
    await view(panel, 'missing')
    console.log('PASS missing toolchains explained in an isolated user profile')
    return
  }
  for (const [width, height] of [
    [1440, 940],
    [820, 760],
    [390, 844],
  ]) {
    await resize(width, height)
    await fit(dialog, 'dialog')
    await view(scope, `pick-${width}`)
    await view(panel, `check-${width}`)
  }
  await workspace.fill(site)
  assert.equal(await scope.count(), 0)
  assert.equal(await panel.getByText('检查通过', { exact: true }).count(), 0)
}
function audit() {
  return auditProfile(profile)
}
const flow: object[] = []
async function maintenance(action: string, arg = '') {
  assert.ok(!child)
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      path.join(
        import.meta.dirname,
        import.meta.filename.endsWith('.mts') ? '../../.dist-node/desktop/scripts' : '.',
        'installed-maintenance.mjs'
      ),
      root,
      action,
      arg,
    ],
    { windowsHide: true, timeout: 120000 }
  )
  return JSON.parse(stdout.trim())
}
async function launchAndCheck(version: string, expected: unknown, phase: string) {
  await start()
  const v = button('版本与数据')
  const expectedVersion = new RegExp(version.replaceAll('.', '\\.'))
  await v.filter({ hasText: expectedVersion }).waitFor()
  assert.match(await v.innerText(), expectedVersion)
  await capture(phase)
  await close()
  const data = audit()
  assert.deepEqual(data, expected)
  const status = await maintenance('status')
  assert.equal(status.version, version)
  flow.push({ phase, ...data, ...status })
  console.log('PASS', phase, version, 'tasks', data.tasks, 'ledger', data.calls)
  return status
}
async function upgrade() {
  const old = process.env.NEKO_CHECK_BASELINE ?? '2.6.2'
  assert.ok(
    ['2.6.2', '3.0.1', '3.6.0', '3.6.1', '6.4.0', '7.0.0'].includes(old) && old !== latest,
    'Unsupported installer baseline'
  )
  await install(old)
  await start()
  await deliver(old)
  await backup()
  await close()
  const initial = audit(),
    memberHash = await hash(path.join(profile, 'members.json'))
  assert.equal(initial.tasks, 1)
  assert.equal(initial.calls, 1)
  // 3.0.1 has no bounded retry for a transient Windows directory lock.
  // Only a failed staging rename is safe to repeat, before installation or
  // any pending switch. Keep occurrences visible in the acceptance log.
  let newer: { version: string; file: string } | undefined
  for (let attempt = 1; !newer; attempt++) {
    try {
      newer = await maintenance('package', `${setup(latest)}.update.json`)
    } catch (error) {
      const stderr = String(error && typeof error === 'object' && 'stderr' in error ? error.stderr : '')
      if (
        old !== '3.0.1' ||
        attempt >= 3 ||
        !/EPERM: .*rename/.test(stderr) ||
        !stderr.includes(path.join(profile, 'maintenance', 'packages', 'download-')) ||
        !stderr.includes('at async Object.stage')
      )
        throw error
      const state = await json(path.join(profile, 'maintenance', 'settings.json'))
      assert.equal(state.version, old)
      assert.ok(!state.pending)
      console.log('RETRY', old, 'installer cache rename EPERM, attempt', attempt)
      await wait(2000 * attempt)
    }
  }
  assert.equal(newer.version, latest)
  await install(latest, newer.file)
  const up = await launchAndCheck(latest, initial, 'upgraded')
  assert.equal(await hash(path.join(profile, 'members.json')), memberHash)
  assert.equal(up.previous, old)
  assert.ok(
    up.backups.some(
      (b: { version: string; tasks: number; reason: string }) =>
        b.version === old && b.reason === 'before-install'
    )
  )
  // The clean-machine run has no language SDKs. Make a separate, completed
  // text task so restore and undo still switch between distinct ledgers.
  if (cleanUpgrade) await installedCheck('text', latest)
  else await nativeTask(true)
  const second = audit()
  assert.equal(second.tasks, 2)
  assert.equal(second.calls, cleanUpgrade ? 2 : 3)
  const workspaces = path.join(profile, 'data/native')
  const baseline = cleanUpgrade ? [] : await fileTree(workspaces)
  const sourceTree = cleanUpgrade ? [] : await fileTree(nativeSite)
  async function unchanged() {
    assert.equal(await hash(path.join(profile, 'members.json')), memberHash)
    if (old !== '2.6.2') assert.equal(await read(path.join(site, filename)), html)
    if (!cleanUpgrade) assert.deepEqual(await fileTree(workspaces), baseline)
  }
  flow.push({
    phase: 'delivered',
    version: latest,
    ...second,
    nativeFiles: baseline.length,
    projectFiles: sourceTree.length,
  })
  const restore = await maintenance('restore', 'manual')
  assert.equal(restore.tasks, 1)
  await launchAndCheck(latest, initial, 'restored')
  await unchanged()
  const undo = await maintenance('restore', 'before-restore')
  assert.equal(undo.tasks, 2)
  await launchAndCheck(latest, second, 'undone')
  await unchanged()
  const prev = await maintenance('previous')
  assert.equal(prev.version, old)
  await install(old, prev.file)
  const down = await launchAndCheck(old, initial, 'rolled-back')
  assert.equal(down.previous, latest)
  assert.ok(
    down.backups.some(
      (b: { version: string; tasks: number; reason: string }) =>
        b.version === latest && b.tasks === 2 && b.reason === 'before-install'
    )
  )
  await unchanged()
  assert.equal(await hash(path.join(profile, 'members.json')), memberHash)
  assert.equal(calls, 1)
  if (cleanUpgrade) {
    console.log('PASS clean upgrade, data restore and undo, previous version, no repeated call')
    return
  }
  assert.deepEqual(await fileTree(nativeSite), sourceTree)
  assert.match(await read(path.join(nativeSite, 'api/cost.go')), /n\*2/)
  assert.match(await read(path.join(nativeSite, 'cli/src/lib.rs')), /n\*2/)
  console.log('PASS account settings, local workspaces and source retained, no model replay')
}
async function main() {
  if (mode === 'upgrade' || cleanUpgrade) return upgrade()
  if (mode !== 'dev') await install(latest)
  if (mode === 'adapter') return adapters()
  await start()
  await deliver()
  await backup()
  await close()
  const first = audit()
  assert.equal(first.tasks, 1)
  assert.equal(first.calls, 1)
  if (mode === 'fresh') {
    const state = await maintenance('status')
    assert.ok(
      state.backups.some(
        (b: { version: string; tasks: number; reason: string }) =>
          b.reason === 'manual' && b.tasks === 1 && b.version === latest
      )
    )
    flow.push({ phase: 'delivered', ...first, ...state })
  }
  await start()
  await currentPage().getByText('我的第一张待办清单', { exact: true }).first().waitFor()
  assert.equal(await currentPage().getByRole('dialog', { name: '欢迎使用 Neko' }).count(), 0)
  assert.equal(calls, 1)
  await capture('restart')
  await sampleProject(nativeSite)
  await selectTargets(false)
  await close()
  assert.deepEqual(audit(), first)
  assert.equal(calls, 1)
  assert.equal(await read(path.join(site, filename)), html)
  flow.push({ phase: 'restarted', ...first })
  console.log('PASS backup and restart')
}
provider.listen(0, '127.0.0.1')
await once(provider, 'listening')
try {
  await main()
  assert.deepEqual(errors, [])
  await writeFile(
    path.join(root, 'report.json'),
    JSON.stringify({ mode, releases, calls, catalogs, errors, flow }, null, 2)
  )
} catch (e) {
  if (page) {
    await capture('issue').catch(() => {})
    console.error(
      (
        await page
          .locator('body')
          .innerText()
          .catch(() => '')
      ).slice(-700)
    )
  }
  throw e
} finally {
  await close()
  provider.close()
}
