import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { lstat, mkdir, mkdtemp, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
// Prepare a real persisted conflict via the production scheduler using two offline test writers.
// Start the desktop in a private profile. All human decisions below go through the live controls.
import { chromium } from 'playwright-core'
import { verificationRoot } from '../../backend/scripts/verification-temp.mts'
import { createOrchestrationApi } from '../../backend/src/orchestration/api.mts'
import { finishVerification } from './verificationRetention.mts'
import { createdId, verifiedTask } from './verifiedTask.mts'

const dir = await mkdtemp(path.join(verificationRoot, 'merge-ui-')),
  profile = path.join(dir, 'profile'),
  site = path.join(dir, 'site')
console.log(dir)
await mkdir(site)
await mkdir(path.join(profile, 'data'), { recursive: true })
const file = 'shipping.mjs',
  test = 'shipping.test.mjs',
  original = 'export const limit = 4;\nexport const tax = 0;\n'
const script = path.join(site, file)
await writeFile(script, original)
const legacy = 'legacy.mjs',
  legacyPath = path.join(site, legacy)
await writeFile(legacyPath, original)
const from = 'catalog',
  to = 'pricing',
  leaf = 'local/rates.mjs'
await mkdir(path.join(site, from, 'local/empty'), { recursive: true })
await writeFile(path.join(site, from, leaf), original)
await writeFile(
  path.join(site, test),
  "import test from 'node:test'; import {limit,tax} from './shipping.mjs'; import assert from 'node:assert/strict';test('shipping.mjs',()=>assert.equal(limit+tax,10));"
)
const ids = ['warehouse', 'shipping']
const agents = ids.map((agentId, i) => ({
  agentId,
  modelId: 'fixture',
  health: { status: 'available' },
  capabilities: { tags: ['text'] },
  async run() {
    return {
      status: 'succeeded',
      summary: JSON.stringify({
        strategy: 'team',
        deliverable: 'project',
        taskType: 'feature_development',
        difficulty: 'medium',
        why: '并行调整',
        acceptance: ['核对运费配置'],
        steps: ids.map((_, j) => ({
          slot: j + 1,
          goal: j ? '更新配送上限及税率' : '更新仓库上限',
          after: [],
          duty: j ? 'backend' : 'developer',
          files: j ? [file] : [file, legacy, `${from}/${leaf}`, `${to}/${leaf}`],
        })),
      }),
    }
  },
  async runNative({
    native,
  }: import('../../backend/src/orchestration/drivers/shared/driver.d.mts').NativeRequest) {
    native.onThread(`demo-${agentId}`)
    // Leave two public terminal histories for the process restart acceptance.
    native.output?.message(`已核对配送配置 · ${agentId}\n`)
    native.output?.messageEnd()
    if (!i) {
      await unlink(path.join(native.workspacePath, legacy))
      await rename(path.join(native.workspacePath, from), path.join(native.workspacePath, to))
    }
    await writeFile(
      path.join(native.workspacePath, file),
      i ? original.replace('4', '12').replace('0', '2') : original.replace('4', '8')
    )
    return { status: 'succeeded', summary: '修改完成' }
  },
}))
const api = createOrchestrationApi({
  localAgents: agents,
  broadcast() {},
  dataFile: path.join(profile, 'data', 'tasks.json'),
})
const base = '/api/orchestration/tasks'
let route: string
try {
  const r = await api.handle('POST', base, {
    workspacePath: site,
    mode: 'smart',
    command: '协作更新配送规则，保留并行改动。',
    title: '配送规则 · 合并核对',
    idempotencyKey: 'demo',
    planning: {
      engineering: true,
      native: true,
      files: [file, legacy],
      directoryOps: [{ from, to }],
      fileOps: [{ kind: 'delete', from: legacy }],
      test,
    },
    team: { mode: 'fixed', size: 2, parallelism: 2, roles: { warehouse: 'developer', shipping: 'backend' } },
    selection: { candidates: ids },
    automation: { maxReworks: 1, autoDeliver: false },
    budgets: { maxCalls: 8 },
  })
  assert.equal(r.status, 201, String(r.body.error))
  const id = createdId(r.body.task)
  route = `${base}/${id}`
  for (let i = 0; i < 1200; i++) {
    await wait(50)
    const t = verifiedTask((await api.handle('GET', route)).body.task),
      s = t.orchestration
    if (s.status === 'awaiting_approval')
      await api.desktopProject({
        action: 'approval',
        id,
        body: {
          gate: 'plan',
          confirmFileOps: true,
          decision: 'approve',
          idempotencyKey: 'approve',
          planVersion: 1,
          planHash: s.planHash,
          expectedUpdatedAt: t.updatedAt,
        },
      })
    if (s.status === 'blocked') {
      assert.equal(s.blockedReason, 'MERGE_CONFLICT')
      break
    }
    if (i === 1199) throw Error(s.status)
  }
} finally {
  await api.close()
}

const source = path.resolve(import.meta.dirname, '../..')
const root = path.basename(source) === '.dist-node' ? path.dirname(source) : source
const desktop = path.join(root, 'desktop'),
  exe = process.argv[2]
    ? path.resolve(process.argv[2])
    : process.env.NEKO_VERIFY_ELECTRON || path.join(desktop, 'node_modules/electron/dist/electron.exe')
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
if (!process.argv[2]) args.push(desktop)
const child = spawn(exe, args, {
  windowsHide: true,
  cwd: desktop,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: {
    ...process.env,
    NEKO_HOME: profile,
    NEKO_VERIFY_WINDOW: 'hidden',
    NEKO_SIMULATION: '1',
    NEKO_LOCAL_MODEL: 'neko-form-preview',
    NEKO_LOCAL_PORT: '1',
    NEKO_AGY_ENABLED: '0',
    NEKO_CODEX_ENABLED: '0',
    NEKO_BAILIAN_ENABLED: '0',
  },
})
const ended = once(child, 'exit')
let logs = '',
  browser: import('playwright-core').Browser | undefined,
  page: import('playwright-core').Page | undefined,
  url = ''
for (const s of [child.stderr, child.stdout])
  s.on('data', (b) => {
    logs = (logs + b.toString()).slice(-32000)
  })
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
  for (let i = 0; i < 600 && !url && child.exitCode == null; i++) {
    await wait(250)
    url = logs.match(/\[neko\] ready (http:\/\/127\.0\.0\.1:\d+)\s/)?.[1] ?? ''
  }
  assert(url, 'desktop did not launch')
  const port = Number((await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0])
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
  page = browser
    .contexts()[0]
    .pages()
    .find((p) => p.url().startsWith(`${url}/`))
  assert(page)
  page.setDefaultTimeout(45000)
  const errors: Array<string> = []
  page.on('pageerror', (e) => errors.push(e.name))
  const activePage = page
  const button = (name: string | RegExp) => activePage.getByRole('button', { name, exact: true }).first()
  await button('稍后设置')
    .click({ timeout: 4500 })
    .catch(() => {})
  await button('全部项目').click()
  await page.locator('aside.n-project-index').waitFor()
  page.setDefaultTimeout(15000)
  const panel = page.getByRole('region', { name: '共享文件合并' })
  await page.locator('.n-project-index .orca-task-row').filter({ hasText: '配送规则 · 合并核对' }).click()
  await panel.waitFor()
  const choose = button('确认裁决并继续')
  assert(await choose.isDisabled())
  const cdp = await page.context().newCDPSession(page)
  if (process.env.NEKO_VERIFY_TARGETS === '1')
    await (await import('./verify-shell-targets.mts')).shellTargets({
      page,
      cdp,
      capture,
      route,
      url,
      completed: false,
    })
  if (process.env.NEKO_VERIFY_WORKBENCH === '1') {
    page.setDefaultTimeout(13500)
    await (await import('./verify-workbench.mts')).verifyWorkbench({ page, cdp, capture, route, url })
    page.setDefaultTimeout(45000)
  }
  for (const [width, height] of [
    [1380, 860],
    [960, 620],
  ]) {
    if (width === 960)
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
      })
    await panel.evaluate((e) => e.scrollIntoView({ block: 'center' }))
    await wait(350)
    const fits = await panel.evaluate((e) => [
      e.scrollWidth <= e.clientWidth + 1,
      e.getBoundingClientRect().right <= innerWidth + 1,
    ])
    assert.deepEqual(fits, [true, true])
    const welcome = page.locator('.n-log .n-empty .neko-scene')
    if (width === 960) {
      const bounds = await welcome.evaluate((el) => {
        const box = el.getBoundingClientRect(),
          region = el.closest('.n-log')?.getBoundingClientRect()
        return !!region && box.height > 0 && box.top >= region.top - 1 && box.bottom <= region.bottom + 1
      })
      assert(bounds, 'The compact chat should fit its empty state alongside a review')
    }
    await capture(`conflict-${width}`)
  }
  await panel.getByRole('radio', { name: '采纳 warehouse' }).focus()
  await page.keyboard.press('Space')
  assert(await choose.isEnabled())
  await choose.click()
  await button('确认并写入项目').waitFor({ timeout: 60000 })
  assert.equal(await readFile(script, 'utf8'), original)
  await panel.scrollIntoViewIfNeeded()
  await capture('resolved')
  const commit = button('确认并写入项目')
  assert(await commit.isDisabled())
  assert.equal(await readFile(legacyPath, 'utf8'), original)
  const folder = page.locator('.core-file-ops details summary').filter({ hasText: '移动目录' })
  await folder.focus()
  await page.keyboard.press('Enter')
  assert(await page.locator('.core-file-ops').getByText(leaf, { exact: true }).isVisible())
  assert.equal(await readFile(path.join(site, from, leaf), 'utf8'), original)
  const consent = page.getByRole('checkbox', { name: '我已核对上述文件操作' })
  await consent.focus()
  await consent.evaluate((el) => el.closest('.core-file-ops')?.scrollIntoView({ block: 'center' }))
  await capture('consent')
  await page.keyboard.press('Space')
  assert(await commit.isEnabled())
  const retained = '// from editor\n'
  const unrelated = path.join(site, 'notes.txt')
  await writeFile(unrelated, 'outside the write scope')
  await writeFile(script, original.concat(retained))
  await button('刷新任务').click()
  const final = button('确认最终差异并写入')
  await final.waitFor()
  assert(await final.isDisabled())
  assert(!(await consent.isChecked()))
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1380,
    height: 860,
    deviceScaleFactor: 1,
    mobile: false,
  })
  const tab = (text: string) =>
    activePage.locator('.n-workbench .n-desk-tools button').filter({ hasText: text }).first().click()
  await tab('Diff')
  await page.locator('.merge-notice').filter({ hasText: '无冲突融合' }).first().waitFor()
  await capture('external-clean')
  await tab('进度')
  await consent.check()
  const conflict = original.replace('4', '7').concat(retained)
  await writeFile(script, conflict)
  await final.click()
  const external = page.getByRole('region', { name: '核对外部修改' })
  await external.waitFor()
  assert.equal(await readFile(script, 'utf8'), conflict)
  const preview = button('预览合并结果')
  assert(await preview.isDisabled())
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 960,
    height: 620,
    deviceScaleFactor: 1,
    mobile: false,
  })
  await external.evaluate((e) => e.scrollIntoView({ block: 'center' }))
  assert(
    await external.evaluate(
      (e) => e.scrollWidth <= e.clientWidth + 1 && e.getBoundingClientRect().right <= innerWidth + 1
    )
  )
  await external.getByRole('radio', { name: '采纳 任务候选' }).first().focus()
  await page.keyboard.press('Space')
  await capture('external-conflict')
  await preview.click()
  await final.waitFor()
  assert(await final.isDisabled())
  await consent.check()
  await final.click()
  await page
    .getByText(/已按确认的合并版本写入/)
    .first()
    .waitFor()
  assert.equal(await readFile(script, 'utf8'), original.replace('4', '8').replace('0', '2').concat(retained))
  assert.equal(await readFile(unrelated, 'utf8'), 'outside the write scope')
  await assert.rejects(lstat(path.join(site, from)), { code: 'ENOENT' })
  assert.equal(await readFile(path.join(site, to, leaf), 'utf8'), original)
  assert((await lstat(path.join(site, to, 'local/empty'))).isDirectory())
  await assert.rejects(readFile(legacyPath), { code: 'ENOENT' })
  const { task } = await page.evaluate(async (route) => (await fetch(route)).json(), route)
  assert.equal(task.orchestration.invocations.length, 3)
  assert.equal(task.orchestration.mergeDecisions.length, 1)
  if (process.env.NEKO_VERIFY_TARGETS === '1')
    await (await import('./verify-shell-targets.mts')).shellTargets({
      page,
      cdp,
      capture,
      route,
      url,
      completed: true,
    })
  await button('全部项目').click()
  await page.locator('.n-project-index').getByRole('button', { name: '高级自定义编排' }).click()
  const modal = page.getByRole('dialog', { name: '高级自定义编排' })
  const setup = modal.getByRole('button', { name: '自定义设置' })
  if ((await setup.getAttribute('aria-expanded')) === 'false') await setup.click()
  await modal.getByRole('checkbox', { name: '自主工程', exact: true }).check({ timeout: 10000 })
  await modal.getByRole('checkbox', { name: /原生工作区/ }).check()
  await modal.locator('.core-smart-scope summary').click()
  const field = modal.getByRole('textbox', { name: '删除与重命名', exact: true })
  await field.fill('catalog/ -> pricing')
  assert.equal(await field.getAttribute('aria-invalid'), 'true')
  await field.fill('catalog/ -> pricing/\n- legacy.mjs')
  assert.equal(await field.getAttribute('aria-invalid'), 'false')
  await field.evaluate((el) => el.scrollIntoView({ block: 'center' }))
  await capture('directory-form')
  assert(await field.evaluate((el) => el.getBoundingClientRect().right <= innerWidth))
  assert.deepEqual(errors, [])
  console.log(
    'PASS contributor conflict, external merge, stale review, hunk selection, directory tree, desktop and narrow layout, keyboard, final write without replay'
  )
} catch (e) {
  if (page) await capture('issue').catch(() => {})
  throw e
} finally {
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
