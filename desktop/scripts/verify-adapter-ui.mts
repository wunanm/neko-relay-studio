import { createdId, verifiedTask } from './verifiedTask.mts'
import { finishVerification } from './verificationRetention.mts'
// Restore an approved Python task in an isolated profile, then inspect real
// folders through the desktop bridge. The member is offline. Python is real.
import { chromium } from 'playwright-core'
import { createOrchestrationApi } from '../../backend/src/orchestration/api.mts'
import { verificationRoot } from '../../backend/scripts/verification-temp.mts'
import { mkdtemp, writeFile, readFile, mkdir } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import path from 'node:path'
import assert from 'node:assert/strict'

const dir = await mkdtemp(path.join(verificationRoot, 'adapter-ui-')),
  profile = path.join(dir, 'profile'),
  site = path.join(dir, 'site')
console.log(dir)
await mkdir(site)
await mkdir(path.join(profile, 'data'), { recursive: true })

const pythonWheels = process.env.NEKO_TEST_WHEELS
const pytest = !!pythonWheels
const file = 'cost.py',
  title = '单价计算 · Python 验收',
  pythonExecutable = process.env.NEKO_TEST_PYTHON
assert.ok(pythonExecutable && path.isAbsolute(pythonExecutable))
await writeFile(path.join(site, file), 'def cost(n): return 0')
if (pytest)
  await writeFile(
    path.join(site, 'test_cost.py'),
    'from cost import cost\ndef test_order(): assert cost(3)==6\n'
  )
const agent = {
  agentId: 'warehouse',
  modelId: 'fixture',
  health: { status: 'available' },
  capabilities: { tags: ['text'] },
  async run() {
    return {
      status: 'succeeded',
      summary: JSON.stringify({
        strategy: 'team',
        deliverable: 'project',
        taskType: 'integration',
        difficulty: 'medium',
        why: '验证计算结果',
        acceptance: ['按件计算总价'],
        cases: pytest
          ? undefined
          : [{ file, criterion: 1, title: '三件商品', kind: 'call', input: '["cost",3]', expected: '6' }],
        steps: [{ slot: 1, goal: '按件计算', after: [], duty: 'developer', files: [file] }],
      }),
    }
  },
  async runNative({ native }: { native: { workspacePath: string; onThread: (id: string) => void } }) {
    native.onThread('demo-cost')
    await writeFile(path.join(native.workspacePath, file), 'def cost(n): return 2*n')
    return { status: 'succeeded', summary: '已核算单价' }
  },
}
const api = createOrchestrationApi({
  pythonExecutable,
  pythonWheels,
  localAgents: [agent],
  broadcast() {},
  dataFile: path.join(profile, 'data', 'tasks.json'),
})
const base = '/api/orchestration/tasks'
try {
  const r = await api.handle('POST', base, {
    workspacePath: site,
    mode: 'smart',
    command: '每件单价为 2，按件数计算总价。',
    title,
    idempotencyKey: 'demo',
    planning: {
      engineering: true,
      native: true,
      adapter: 'python',
      files: [file],
      ...(pytest ? { pytest: true } : { generateTests: true }),
    },
    team: { mode: 'fixed', size: 1, parallelism: 1, roles: { warehouse: 'developer' } },
    selection: { candidates: ['warehouse'] },
    automation: { maxReworks: 1, autoDeliver: false },
    budgets: { maxCalls: 8 },
  })
  assert.equal(r.status, 201, String(r.body.error))
  const id = createdId(r.body.task),
    route = `${base}/${id}`
  for (let i = 0; i < 600; i++) {
    await wait(100)
    const t = verifiedTask((await api.handle('GET', route)).body.task),
      s = t.orchestration
    if (s.status === 'awaiting_approval')
      await api.desktopProject({
        action: 'approval',
        id,
        body: {
          gate: 'plan',
          decision: 'approve',
          idempotencyKey: 'approve',
          planVersion: 1,
          planHash: s.planHash,
          expectedUpdatedAt: t.updatedAt,
        },
      })
    if (s.status === 'awaiting_merge_approval') break
    if (['blocked', 'failed'].includes(s.status) || i === 599)
      throw Error(s.blockedReason ?? s.failureReason ?? s.status)
  }
} finally {
  await api.close()
}
const desktop = path.resolve(import.meta.dirname, '..'),
  exe = process.argv[2]
    ? path.resolve(process.argv[2])
    : path.join(desktop, 'node_modules/electron/dist/electron.exe')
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
    ...(pytest && { NEKO_PYTHON_WHEELS: pythonWheels }),
    NEKO_PYTHON_EXECUTABLE: pythonExecutable,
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
  page.setDefaultTimeout(14000)
  const errors: Array<string> = []
  page.on('pageerror', (e) => errors.push(e.name))
  const activePage = page
  const button = (name: string | RegExp) => activePage.getByRole('button', { name, exact: true }).first()
  await button('稍后设置')
    .click({ timeout: 4500 })
    .catch(() => {})

  const cdp = await page.context().newCDPSession(page)
  const resize = async (width: number, height: number) => {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    })
    await wait(400)
  }
  const center = async (locator: import('playwright-core').Locator) => {
    await locator.evaluate((el) => el.scrollIntoView({ block: 'center' }))
    await wait(400)
  }
  await resize(1440, 940)
  await button('全部项目').click()
  await page.locator('.n-project-index .orca-task-row').filter({ hasText: title }).click()
  const result = page.getByText(pytest ? /pytest 实测 · 1 项/ : /Python 函数测试 · 1 项/).first()
  await result.waitFor()
  assert.equal(await page.getByText(/Node 测试 · 1 项|查看生成的 Node 测试代码/).count(), 0)
  if (pytest) {
    await page.getByText(/发现 1 项 · 通过 1 · 失败 0 · 跳过 0/).waitFor()
    assert.equal(await page.getByText(/未指定自动化测试/).count(), 0)
  } else await page.getByText('查看 Python 函数用例数据', { exact: true }).waitFor()
  const compiled = page.getByText('Python 编译 · 1 个源文件', { exact: true })
  await compiled.click()
  const persisted = page.getByRole('region', { name: '工程环境' }).first()
  await persisted.getByText('检查通过', { exact: true }).waitFor()
  await persisted.locator('summary').click()
  await persisted.getByText(pytest ? '离线依赖' : '编译与函数测试', { exact: true }).waitFor()
  await center(persisted)
  await capture('environment-report')
  await center(result)
  await capture('report')
  await page.locator('.n-project-index').getByRole('button', { name: '高级自定义编排' }).click()
  const dialog = page.getByRole('dialog', { name: '高级自定义编排' })
  const workspace = dialog.locator('.ns-location input').first()
  await workspace.fill(site)
  await button(/自定义设置/).click()
  await dialog.getByRole('checkbox', { name: '自主工程', exact: true }).check()
  const inspect = dialog.getByRole('region', { name: '工程类型' })
  const scan = button('识别工程')
  await scan.focus()
  await page.keyboard.press('Enter')
  await inspect.getByText('识别结果 · Python').waitFor()
  await dialog.getByRole('checkbox', { name: /原生工作区/ }).check()
  const python = inspect.getByRole('checkbox', { name: 'Python 函数验收' })
  await python.focus()
  await page.keyboard.press('Space')
  assert(await python.isChecked())
  assert.equal(await dialog.getByText('真实项目验收', { exact: true }).count(), 0)
  await dialog.locator('.core-smart-scope summary').click()
  await dialog.getByLabel('允许交付的文件').fill(file)
  const env = dialog.getByRole('region', { name: '工程环境' })
  await env.getByRole('button', { name: '检查环境' }).focus()
  await page.keyboard.press('Enter')
  await env.getByText('检查通过', { exact: true }).waitFor()
  await env.getByText('编译与函数测试', { exact: true }).waitFor()
  if (pytest) {
    const choice = inspect.getByRole('checkbox', { name: 'pytest 工程验收' })
    await choice.focus()
    await page.keyboard.press('Space')
    assert(await choice.isChecked())
    assert(!(await python.isChecked()))
    assert.equal(await dialog.getByText(/指定 Node 测试/).count(), 0)
    await dialog.getByText(/Neko 代猫猫编译/).waitFor()
    await env.getByRole('button', { name: '检查环境' }).click()
    await env.getByText('离线依赖', { exact: true }).waitFor()
    await env.getByText('检查通过', { exact: true }).waitFor()
  }
  for (const [width, height, key] of [
    [1440, 940, 'desktop'],
    [820, 760, 'narrow'],
    [390, 844, 'compact'],
  ] as const) {
    await resize(width, height)
    await center(inspect)
    assert(await inspect.evaluate((el) => el.scrollWidth <= el.clientWidth + 2))
    await capture(key)
    await center(env)
    assert(await env.evaluate((el) => el.scrollWidth <= el.clientWidth + 2))
    await capture(`environment-${key}`)
  }
  await resize(1440, 940)
  await workspace.fill(path.join(dir, 'missing'))
  await button('识别工程').click()
  await inspect.getByRole('alert').waitFor()
  await writeFile(
    path.join(site, 'package.json'),
    JSON.stringify({ scripts: { dev: 'node serve.mjs' }, dependencies: { 'fixture-lib': '^1.0.0' } })
  )
  await writeFile(path.join(site, 'serve.mjs'), "throw Error('do not run this script')")
  await writeFile(path.join(site, 'pyproject.toml'), '[project]')
  await workspace.fill(site)
  await button('识别工程').click()
  await inspect.getByText('识别结果 · 混合工程').waitFor()
  // Changing the root revokes the old project's native execution consent.
  const native = dialog.getByRole('checkbox', { name: /原生工作区/ })
  assert(!(await native.isChecked()))
  assert.equal(await python.count(), 0)
  await native.check()
  assert(!(await python.isChecked()))
  if (pytest) assert(!(await inspect.getByRole('checkbox', { name: 'pytest 工程验收' }).isChecked()))
  await center(inspect)
  await capture('mixed')
  assert.equal(await env.getByText('检查通过', { exact: true }).count(), 0)
  await dialog.getByRole('checkbox', { name: '真实项目验收' }).check()
  await env.getByRole('button', { name: '检查环境' }).click()
  await env.getByText('暂不可用', { exact: true }).first().waitFor()
  await env.getByText(/缺少可复制的直接依赖/).waitFor()
  await center(env)
  await capture('environment-blocked')
  await mkdir(path.join(site, 'node_modules/fixture-lib'), { recursive: true })
  await writeFile(path.join(site, 'node_modules/fixture-lib/package.json'), '{"version":"1.1.0"}')
  await env.getByRole('button', { name: '重新检查环境' }).click()
  await env.getByText('检查通过', { exact: true }).waitFor()
  await center(env)
  await capture('environment-recheck')
  assert.deepEqual(errors, [])
  console.log('PASS Python evidence, native opt-in, keyboard, resize, recovery, mixed detection and reset')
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
