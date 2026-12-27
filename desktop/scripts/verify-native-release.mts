// Private installed-build smoke test. Only --live may submit a paid task.
import { tcpPort } from '../../backend/src/tcpPort.mts'
import { chromium } from 'playwright-core'
import { runtimeFiles, frontendFiles, runtimeContent } from './runtimeFiles.mts'
import { verificationRoot } from '../../backend/scripts/verification-temp.mts'
import { scenarios, contract, root } from '../../backend/scripts/stability-projects.mts'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, readdir, writeFile, copyFile } from 'node:fs/promises'
import { setTimeout as wait } from 'node:timers/promises'
import path from 'node:path'
import assert from 'node:assert/strict'

const [mode, binary] = process.argv.slice(2)
assert(['--live', '--inspect'].includes(mode) && path.isAbsolute(binary))
const exe = path.resolve(binary)
const dir = await mkdtemp(path.join(verificationRoot, 'release-'))
console.log(dir)
const profile = path.join(dir, 'profile'),
  site = path.join(dir, 'site'),
  spec = scenarios.typescript
async function fingerprint() {
  const app = path.join(path.dirname(exe), 'resources', 'app')
  const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
  const hashes: Record<string, string> = {}
  for (const rel of [...(await runtimeFiles(root)), ...(await frontendFiles(root))]) {
    hashes[rel] = hash(await readFile(path.join(app, rel)))
    assert.equal(hashes[rel], hash(await runtimeContent(root, rel)), rel)
  }
  return {
    files: Object.keys(hashes).length,
    digest: hash(JSON.stringify(hashes)),
    executable: hash(await readFile(exe)),
    version: JSON.parse(await readFile(path.join(app, 'package.json'), 'utf8')).version,
  }
}
const frozen = await fingerprint()
await writeFile(path.join(dir, 'runtime.json'), JSON.stringify(frozen, null, 2))
await mkdir(profile)
await cp(path.join(root, spec.source), site, { recursive: true })
assert.equal(JSON.parse(await readFile(path.join(site, 'package.json'), 'utf8')).version, spec.version)
async function inventory(exclude: string[] = []) {
  const result: Record<string, string> = {}
  for (const e of await readdir(site, { recursive: true, withFileTypes: true })) {
    if (e.isDirectory()) continue
    assert(e.isFile())
    const file = path.join(e.parentPath, e.name),
      rel = path.relative(site, file).replaceAll('\\', '/')
    if (!exclude.includes(rel))
      result[rel] = createHash('sha256')
        .update(await readFile(file))
        .digest('hex')
  }
  return result
}
const initial = await inventory()
await writeFile(path.join(dir, 'baseline.json'), JSON.stringify(initial))
assert(spec.files.every((f) => !initial[f]))
let readings = 0
const peer = createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/mcp') return res.writeHead(404).end()
  let body = ''
  for await (const c of req) body += c
  const { id, method, params } = JSON.parse(body)
  const reply = (result: unknown) =>
    res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id, result }))
  if (!id) return res.writeHead(202).end()
  if (method === 'initialize')
    return reply({
      protocolVersion: '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'policy', version: '1' },
    })
  if (method === 'tools/list')
    return reply({
      tools: [
        {
          name: 'read_policy',
          description: '查询本机导入规则版本',
          inputSchema: { type: 'object', required: ['format'] },
        },
      ],
    })
  if (
    method === 'tools/call' &&
    params.name === 'read_policy' &&
    JSON.stringify(params.arguments) === '{"format":"email"}'
  ) {
    readings++
    return reply({ content: [{ type: 'text', text: 'email policy v1, active' }] })
  }
  res.writeHead(400).end()
})
peer.listen(0, '127.0.0.1')
await once(peer, 'listening')

const env: NodeJS.ProcessEnv = {
  ...process.env,
  NEKO_HOME: profile,
  NEKO_VERIFY_WINDOW: 'hidden',
  NEKO_AGY_ENABLED: '1',
  NEKO_CODEX_ENABLED: '1',
  NEKO_BAILIAN_ENABLED: '1',
}
delete env.NEKO_SIMULATION
const sessionHeaders = {
  'X-Neko-Session': Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex'),
}
Object.assign(env, { NEKO_TEST_SESSION: sessionHeaders['X-Neko-Session'] })
const child = spawn(
  exe,
  [
    `--user-data-dir=${profile}`,
    '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=0',
    '--no-first-run',
  ],
  { env, cwd: path.dirname(exe), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
)
const ended = once(child, 'exit')
let logs = '',
  base = '',
  browser: import('playwright-core').Browser | undefined,
  page: import('playwright-core').Page | undefined,
  taskId = ''
for (const stream of [child.stdout, child.stderr])
  stream.on('data', (b) => {
    logs = (logs + b.toString()).slice(-32000)
  })
const errors: Array<string> = []
const capture = (name: string) => {
  assert(page)
  return page.screenshot({ path: path.join(dir, `${name}.png`), timeout: 6000 })
}
const request = async (p: string, b?: object) => {
  const read = () => fetch(base + p, { headers: sessionHeaders })
  const r = b
    ? await fetch(base + p, {
        method: 'POST',
        headers: { ...sessionHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify(b),
      })
    : await read().catch(async (e) => {
        if (!['ECONNRESET', 'UND_ERR_SOCKET'].includes(e.cause?.code)) throw e
        await wait(500)
        return read()
      })
  assert(r.ok, `${p} ${r.status}`)
  return r.json()
}
try {
  for (let i = 0; i < 600 && !base && child.exitCode === null; i++) {
    await wait(250)
    base = logs.match(/\[neko\] ready (http:\/\/127\.0\.0\.1:\d+)\s/)?.[1] ?? ''
  }
  assert(base, `Application did not start, exit ${child.exitCode}`)
  const port = Number((await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0])
  assert(port > 0 && port < 65536)
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
  page = browser
    .contexts()[0]
    .pages()
    .find((p) => p.url().startsWith(`${base}/`))
  assert(page)
  page.setDefaultTimeout(35000)
  page.on('pageerror', (e) => errors.push(e.name))
  const manage = (b: object) => request('/api/mcp', b)
  const {
    servers: [{ id }],
  } = await manage({ op: 'add', name: '本机导入规则', url: `http://127.0.0.1:${tcpPort(peer)}/mcp` })
  const {
    servers: [srv],
  } = await manage({ op: 'connect', id })
  const choice = { id, tool: 'read_policy', connection: srv.connection, hash: srv.manifest.hash }
  await manage({ op: 'grant', ...choice })
  const activePage = page
  const button = (name: string | RegExp) => activePage.getByRole('button', { name, exact: true }).first()
  await button('稍后设置')
    .click({ timeout: 4000 })
    .catch(() => {})
  await button('全部项目').click()
  await page.locator('.n-project-index').getByRole('button', { name: '高级自定义编排' }).click()
  const m = page.getByRole('dialog', { name: '高级自定义编排' })
  const custom = m.locator('.ns-custom')
  if ((await custom.getAttribute('aria-expanded')) !== 'true') await custom.click()
  await m.locator('fieldset[aria-label=编排方式] button').filter({ hasText: '智能编排' }).click()
  await m.locator('.ns-location input').fill(site)
  await m
    .locator('textarea[aria-label="任务需求"]')
    .fill(
      contract(spec) +
        ' developer 在提交之前须先使用 mcp_call 读取一次本机导入规则版本确认已启用。不要把工具调用当做业务测试。'
    )
  await m.getByRole('checkbox', { name: '自主工程' }).check()
  await m.getByRole('checkbox', { name: /原生工作区/ }).check()
  await m.locator('.nt-modes button').filter({ hasText: '指定成员' }).click()
  const roles = [
    ['大肥鱼', '开发'],
    ['氖猫猫', '前端'],
    ['Codex', '集成'],
  ]
  const people = m.locator('.nt-person')
  for (const [name] of roles) await people.filter({ hasText: name }).first().waitFor({ state: 'visible' })
  const names = await m.locator('.nt-name').allTextContents()
  console.log('Team', names)
  for (const row of await people.all()) {
    const name = row.locator('.nt-name')
    const selected = (await name.getAttribute('aria-pressed')) === 'true'
    const label = await name.textContent()
    if (roles.some(([n]) => label?.includes(n)) !== selected) await name.click()
  }
  for (const [name, role] of roles) {
    const row = people.filter({ hasText: name })
    await row.locator('.nt-duty').click()
    await row.locator('.nt-roles').getByRole('button', { name: role, exact: true }).click()
  }
  await m.getByLabel('调用上限').fill('32')
  await m.getByLabel('百炼任务预算').fill('0.50')
  await m.getByLabel('单个集成步骤 Token 预算').fill('140000')
  await m.locator('summary').filter({ hasText: '限定文件范围' }).click()
  await m.locator('textarea[aria-label="允许交付的文件"]').fill(spec.files.join('\n'))
  await m.locator('textarea[aria-label="只读参考"]').fill(spec.references.join('\n'))
  await m.locator('summary').filter({ hasText: '大肥鱼 · 本机 MCP' }).click()
  await m.getByLabel('已授权的工具').selectOption({ index: 1 })
  const args = m.getByLabel('固定参数（JSON）')
  await args.fill('[]')
  await m.getByText('请输入 2 KiB 以内的 JSON 对象').waitFor()
  const submit = m.locator('button[type="submit"]')
  assert(await submit.isDisabled())
  await args.fill('{"format":"email"}')
  await args.focus()
  await capture('desktop')
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 960,
    height: 620,
    deviceScaleFactor: 1,
    mobile: false,
  })
  await args.scrollIntoViewIfNeeded()
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await capture('compact')
  await cdp.send('Emulation.clearDeviceMetricsOverride')
  await cdp.detach()
  assert.deepEqual(errors, [])
  await page.waitForTimeout(400)
  assert(await submit.isEnabled(), 'disabled submit')
  assert.equal(readings, 0)
  console.log('PASS form')
  if (mode === '--live') {
    const api = '/api/orchestration/tasks'
    const created = page.waitForResponse((r) => r.url().endsWith(api) && r.request().method() === 'POST', {
      timeout: 120000,
    })
    await submit.click()
    const r = await created
    assert(r.ok(), `create ${r.status()}`)
    taskId = (await r.json()).task.id
    const route = `${api}/${taskId}`
    let approved = false,
      merged = false,
      last = ''
    for (let i = 0; i < 1800; i++) {
      await wait(1000)
      const { task } = await request(route),
        s = task.orchestration
      const calls = s.invocations.map(
        (c: { agentId: string; status: string; kind: string; reason: string; usage: object }) => ({
          agent: c.agentId,
          status: c.status,
          kind: c.kind,
          reason: c.reason,
          usage: c.usage,
        })
      )
      const line = JSON.stringify([
        s.status,
        s.failureReason ?? s.blockedReason,
        calls.length,
        calls.at(-1)?.agent,
        calls.at(-1)?.status,
      ])
      if (last !== line) {
        last = line
        console.log(line)
      }
      if (!approved && s.status === 'awaiting_approval') {
        assert.equal(path.resolve(task.workspacePath), path.resolve(site))
        assert(s.planning.native && s.planning.engineering)
        assert.deepEqual([...s.project.references].sort(), [...spec.references].sort())
        assert.equal(s.planning.mcp.hash, choice.hash)
        assert.deepEqual(s.planning.mcp.args, { format: 'email' })
        assert.deepEqual(
          s.plan.nodes.flatMap((n: { writeScope: string[] }) => n.writeScope).sort(),
          [...spec.files].sort()
        )
        assert.deepEqual(
          spec.files.map(
            (f) =>
              s.assignments[s.plan.nodes.find((n: { writeScope: string[] }) => n.writeScope.includes(f)).id]
          ),
          ['dsh', 'neko:gemini-4-neon-medium', 'codex']
        )
        assert(s.policy.budgets.maxCalls <= 32 && s.policy.budgets.maxCost.amount <= 0.5)
        await button('授权原生执行').scrollIntoViewIfNeeded()
        await capture('plan')
        await button('授权原生执行').click()
        approved = true
      }
      if (!merged && s.status === 'awaiting_merge_approval') {
        assert(approved && s.buildResult?.status === 'passed' && s.testResult?.status === 'passed')
        assert.deepEqual(await inventory(), initial)
        assert.equal(readings, 1)
        await button('确认并写入项目').click()
        merged = true
      }
      if (
        [
          'completed',
          'blocked',
          'failed',
          'cancelled',
          'needs_revision',
          'paused',
          'awaiting_test',
          'awaiting_selection',
        ].includes(s.status)
      ) {
        const summary = {
          taskId,
          status: s.status,
          checks: s.planning.checks,
          reason: s.failureReason ?? s.blockedReason,
          originalFiles: Object.keys(initial).length,
          approved,
          merged,
          readings,
          errors,
          calls,
          repairs: s.repairs?.map((r: { round: number; reason: string }) => ({
            round: r.round,
            reason: r.reason,
          })),
          tests: s.testResult?.tests,
        }
        await writeFile(path.join(dir, 'release.json'), JSON.stringify(summary, null, 2))
        console.log(s.planning.checks)
        assert.equal(s.status, 'completed')
        assert(merged)
        assert.deepEqual(await inventory(spec.files), initial)
        for (const f of spec.files) assert.equal(await readFile(path.join(site, f), 'utf8'), s.documents[f])
        assert.equal(
          new Set(
            calls
              .filter(
                (c: { status: string; kind: string }) => c.status === 'succeeded' && c.kind === 'execution'
              )
              .map((c: { agent: string }) => c.agent)
          ).size,
          3
        )
        assert(calls.every((c: { usage: object }) => c.usage))
        await page.getByText('已按通过验收的版本写入项目。').first().waitFor()
        await capture('delivery')
        assert.deepEqual(errors, [])
        assert.deepEqual(await fingerprint(), frozen)
        await writeFile(path.join(dir, 'verified.json'), JSON.stringify({ ...summary, frozen }, null, 2))
        console.log('PASS installed desktop', summary.status, summary.tests, calls.length)
        break
      }
      if (i === 1799) throw Error('Timed out')
    }
  }
} catch (error) {
  if (page) {
    await capture('issue').catch(() => {})
    console.log(
      (
        await page
          .locator('body')
          .innerText({ timeout: 1500 })
          .catch(() => '')
      ).slice(-580)
    )
  }
  throw error
} finally {
  await page?.close().catch(() => {})
  await browser?.close().catch(() => {})
  if (child.exitCode === null) await Promise.race([ended, wait(10000, null, { ref: false })])
  if (child.exitCode === null) {
    child.kill()
    await ended
  }
  peer.close()
  peer.closeAllConnections()
  if (taskId)
    for (const suffix of ['', '-wal', '-shm']) {
      const name = `orchestration.sqlite${suffix}`
      await copyFile(path.join(profile, 'data', name), path.join(dir, name)).catch((e) => {
        if (suffix === '' || e.code !== 'ENOENT') throw e
      })
    }
}
