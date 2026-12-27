import type { ResponseOf } from '../../packages/protocol/index.mts'
import { checkTerminal } from './verify-shell-targets.mts'
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'

// Test through the real desktop, with an isolated offline scheduler fixture.
type Locator = import('playwright-core').Locator
export type WorkbenchFixture = {
  page: import('playwright-core').Page
  cdp: import('playwright-core').CDPSession
  capture: (key: string) => Promise<unknown>
  route: string
  url: string
}
export async function verifyWorkbench({ page, cdp, capture, route, url }: WorkbenchFixture) {
  const button = (name: string | RegExp) => page.getByRole('button', { name, exact: true }).first()
  const tab = (text: string) =>
    page.locator('.n-workbench .n-desk-tools button').filter({ hasText: text }).first().click()
  const board = page.locator('.lb')
  const size = (width: number, height: number) =>
    cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
  const shot = async (key: string) => {
    await wait(450)
    await capture(key)
  }
  await size(1550, 940)
  await page.getByRole('separator', { name: '调整工作区宽度' }).press('End')
  await board.waitFor()
  await page.locator('.core-desk').evaluate((el) => {
    el.scrollTop = 0
  })
  await shot('canvas')
  assert.equal(await board.locator('.lb-node').count(), 4)
  const zoom = async () => board.locator('.lb-world').evaluate((e) => e.style.transform)
  const before = await zoom()
  await button('放大').click()
  assert.notEqual(await zoom(), before)
  const bounds = await board.locator('.lb-field').boundingBox()
  const after = await zoom()
  assert(bounds)
  await page.mouse.move(bounds.x + 8, bounds.y + 11)
  await page.mouse.down()
  await page.mouse.move(bounds.x + 105, bounds.y + 22)
  await page.mouse.up()
  assert.notEqual(await zoom(), after)
  await button('适应画布').click()
  await board.locator('.lb-node').first().focus()
  await page.keyboard.press('ArrowRight')
  assert.equal(await board.locator('.lb-node').nth(1).getAttribute('aria-pressed'), 'true')
  await button('观测终端').click()
  await page.locator('.wc').first().waitFor()
  assert.equal(await page.locator('.wc').count(), 1)
  await button('并排查看').click()
  await page.locator('.wc').nth(1).waitFor()
  await button('暂停跟随').click()
  await button('跟随最新').click()
  await shot('streams')
  await page.locator('.wc footer button').filter({ hasText: 'Diff' }).first().click()
  await page.locator('.pd').waitFor()
  await shot('paired')
  await button('下一处改动').click()
  assert.equal(await page.locator('.pd-pair[data-picked=true]').count(), 1)
  await verifyDiffContrast({ page, cdp })
  await button('原文第 1 行批注').click()
  await page.locator('.pd-form input').fill('核对原值')
  await page.keyboard.press('Enter')
  assert.equal(await page.locator('.pd-note').count(), 1)
  await button('统一').click()
  await page.locator('.diff-row').first().waitFor()
  await button('并排').click()
  await button('移除批注').click()
  await tab('终端')
  await button('交互终端').click()
  await button('并排新终端').click()
  const shells = page.locator('.ct-shell')
  await shells.nth(1).getByText('结束会话').waitFor()
  for (const [n, word] of ['violet', 'mint'].entries()) {
    const input = shells.nth(n).locator('textarea')
    await input.focus()
    await page.keyboard.type(`Write-Output ('${word}-' + (20+5))`)
    await page.keyboard.press('Enter')
    await checkTerminal(shells.nth(n), `${word}-25`)
  }
  await checkTerminal(shells.nth(0), 'mint-25', false)
  await checkTerminal(shells.nth(1), 'violet-25', false)
  await shot('shells')
  await button('并行观测').click()
  await button('交互终端').click()
  await checkTerminal(shells.nth(1), 'mint-25')
  await shells.nth(0).getByText('结束会话').click()
  await shells.nth(0).getByText('未运行').waitFor()
  assert(await shells.nth(1).getByText('结束会话').isVisible())
  await shells.nth(1).getByText('结束会话').click()
  await tab('进度')
  await board.waitFor()
  await size(960, 660)
  assert.equal(await board.locator('.lb-node').nth(1).getAttribute('aria-pressed'), 'true')
  await button('跟随执行').click()
  await shot('narrow')
  await replay({ page, cdp, route, url, button, tab, size, shot, board })
  await size(1380, 860)
  await button('前往裁决').click()
  assert(await page.locator('[data-step=report]').evaluate((e) => document.activeElement === e))
  console.log(
    'PASS board navigation, observation channels, comments, two independent PowerShell PTYs and reconnect'
  )
}

// Browser-only stress snapshots. Do not write any of these into a task or its site.
async function replay({
  page,
  cdp,
  route,
  url,
  button,
  tab,
  size,
  shot,
  board,
}: Omit<WorkbenchFixture, 'capture'> & {
  button: (name: string | RegExp) => Locator
  tab: (text: string) => Promise<unknown>
  size: (w: number, h: number) => Promise<unknown>
  shot: (key: string) => Promise<unknown>
  board: Locator
}) {
  const endpoint = url + route
  const original = await page.evaluate(async (endpoint) => (await fetch(endpoint)).json(), endpoint)
  const data = structuredClone(original)
  const task = data.task,
    s = task.orchestration
  const file = 'shipping.mjs',
    members = ['neko:gemini-4-neon-medium', 'dsh', 'codex']
  const ts = (ms: number) => new Date(Date.now() - ms).toISOString()
  const at = ts(40000)
  const raw = s.plan.nodes[0]
  const node = (id: string, goal: string, dependsOn: string[], duty: string, writeScope: string[]) => ({
    ...raw,
    id,
    goal,
    dependsOn,
    duty,
    writeScope,
  })
  s.plan.nodes = [
    node('work1', '核对配送规则与边界条件', [], 'developer', ['rates.ts']),
    node('work2', '更新计费逻辑与回归用例', [], 'backend', [file]),
    node('work3', '集成变更并验证配送流程', ['work1', 'work2'], 'integrator', [file]),
  ]
  // Keep the original revision so the saved conflict can replace this replay.
  s.status = 'running'
  delete s.blockedReason
  delete s.mergePending
  s.assignments = { work1: members[0], work2: members[1], work3: members[2] }
  s.nodeStates = { work1: { status: 'running' }, work2: { status: 'running' }, work3: { status: 'pending' } }
  s.handoffs = {}
  s.decisions = []
  s.teamIds = members
  s.planning.team.members = members
  s.repairs = [{ nodeIds: ['work1'], round: 1, reason: 'node_test', feedback: '回归用例未通过' }]
  s.attempts = []
  s.invocations = [
    {
      ...s.invocations[0],
      kind: 'planner',
      agentId: 'codex',
      displayName: 'Codex',
      nodeId: 'planning',
      status: 'succeeded',
      startedAt: ts(48000),
      endedAt: at,
    },
  ]
  for (let j = 0; j < 2; j++) {
    const agentId = members[j]
    s.invocations.push({
      id: `offline-${j}`,
      agentId,
      attemptId: `test-${j}`,
      kind: 'execution',
      nodeId: `work${j + 1}`,
      status: 'running',
      startedAt: at,
      modelId: '离线回放',
      planVersion: s.planVersion,
      native: { id: `copy-00${j + 1}` },
      activity: [
        { kind: 'workspace', status: 'completed', at: ts(37000) },
        { kind: 'start', status: 'completed', at: ts(34500) },
        { kind: 'read', status: 'completed', file: j ? file : 'rates.ts', at: ts(29500) },
        {
          kind: j ? 'test' : 'edit',
          status: 'running',
          file: j ? 'shipping.test.mjs' : 'rates.ts',
          at: ts(9500),
        },
      ],
    })
  }
  s.decisions = [
    ...(s.decisions ?? []),
    ...['offline-0', 'offline-1', 'offline-1'].map((invocationId) => ({
      kind: 'flightReattached',
      invocationId,
    })),
  ]
  const mock = (r: import('playwright-core').Route) => r.fulfill({ json: data })
  await page.route(endpoint, mock)
  async function refresh() {
    const response = page.waitForResponse((r) => r.url() === endpoint)
    await button('刷新任务').click()
    await response
    await wait(380)
  }
  try {
    await size(1512, 964)
    await refresh()
    await board.getByText('2 人执行中').waitFor()
    const flight = page.locator('.core-flight')
    await flight.waitFor()
    assert.equal(((await flight.innerText()).match(/line-1/g) ?? []).length, 1)
    assert.match(await flight.innerText(), /未重新派单/)
    await page.locator('.core-desk').evaluate((el) => {
      el.scrollTop = 0
    })
    await shot('flight-desktop')
    await size(960, 680)
    await shot('flight-narrow')
    assert(await flight.evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
    await size(1512, 964)
    s.decisions = s.decisions.filter((d: { kind: string }) => d.kind !== 'flightReattached')
    await refresh()
    await flight.waitFor({ state: 'hidden' })
    console.log('PASS restored invocation banner, multi-member deduplication and narrow layout')
    await button('跟随执行').click()
    await board.locator('.lb-node').filter({ hasText: '步骤 03' }).click()
    assert.match(await board.locator('.lb-brief').innerText(), /等待 步骤 1、步骤 2/)
    await button('跟随执行').click()
    await shot('parallel-replay')
    await board.locator('.lb-team button').first().click()
    await button('并排查看').click()
    await page.locator('.wc').nth(2).waitFor()
    // Replay a late output packet, a duplicate, and a packet for a different workspace.
    // Only this offline browser view receives them. Never send them to the scheduler.
    const packet = {
      taskId: task.id,
      invocationId: 'offline-0',
      agentId: members[0],
      nodeId: 'work1',
      workspaceId: 'copy-001',
      row: { at: ts(12000), seq: 1, channel: 'command', text: '组合命令 · Get-Content / Get-ChildItem' },
    }
    await page.evaluate((p) => {
      for (const detail of [
        p,
        p,
        { ...p, workspaceId: 'copy-002', row: { ...p.row, seq: 2, text: 'wrong-workspace' } },
      ]) {
        window.dispatchEvent(new CustomEvent('neko:terminal', { detail }))
      }
    }, packet)
    const output = page.locator('.wc [data-call="offline-0"]')
    await output.first().waitFor({ timeout: 5000 })
    assert.equal(await output.count(), 1)
    const stream = page.locator(`.wc[data-member="${members[0]}"]`)
    const search = stream.locator('input[type=search]')
    await stream.locator('.wc-filter button').click()
    await search.fill('get-content')
    assert.equal(await output.count(), 1)
    await search.fill('no-match')
    await stream.getByText('无匹配记录').waitFor()
    await search.fill('')
    await stream.locator('.wc-filter button').click()
    await shot('parallel-streams')
    // Burst replay in the isolated renderer. No writes to the task, no API calls.
    const other = {
      ...packet,
      agentId: members[1],
      invocationId: 'offline-1',
      workspaceId: 'copy-002',
      nodeId: 'work2',
    }
    await stream.locator('button[aria-label="暂停跟随"]').click()
    const elapsed = await page.evaluate(
      async ([one, two]) => {
        const started = performance.now()
        for (let burst = 0; burst < 24; burst++) {
          for (let i = 1; i <= 250; i++)
            for (const p of [one, two]) {
              const seq = burst * 250 + i + 1
              const row = { ...p.row, seq, text: `${p.nodeId} · ${seq}` }
              window.dispatchEvent(new CustomEvent('neko:terminal', { detail: { ...p, row } }))
            }
          await new Promise((resolve) => setTimeout(resolve, 80))
        }
        return performance.now() - started
      },
      [packet, other]
    )
    for (let j = 0; j < 2; j++) {
      const lane = page.locator(`.wc[data-member="${members[j]}"]`)
      await lane.locator('[data-seq="6001"]').waitFor()
      assert.equal(await lane.locator('[data-seq]').count(), 64)
      assert.match(await lane.innerText(), /已折叠较早的 5937 条输出/)
      const last = await lane.locator('[data-seq="6001"]').innerText()
      assert(last.includes(`work${j + 1} · 6001`))
    }
    await stream.locator('button[aria-label="跟随最新"]').click()
    await shot('burst')
    console.log('PASS 12000 renderer rows, bounded lanes, pause and follow, ms', Math.round(elapsed))
    // Simulate missed output on a real offline/online renderer transition.
    // Retain the exact task revision to require an explicit reconnect read.
    const pulse = (state: string) => page.locator(`.core-pulse[data-observation="${state}"]`)
    const link = (offline: boolean) =>
      cdp.send('Network.emulateNetworkConditions', {
        offline,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: -1,
      })
    await cdp.send('Network.enable')
    await pulse('live').waitFor()
    try {
      await link(true)
      await pulse('retry').waitFor()
      await shot('burst-offline')
      for (const j of [0, 1]) {
        const last = j === 0 ? 6056 : 6501
        s.invocations[j + 1].terminal = Array.from({ length: 64 }, (_, idx) => ({
          ...packet.row,
          seq: last - 63 + idx,
          text: `work${j + 1} · ${last - 63 + idx}`,
        }))
      }
    } finally {
      await link(false)
    }
    await pulse('live').waitFor()
    for (const j of [0, 1]) {
      const lane = page.locator(`.wc[data-member="${members[j]}"]`)
      const expected = j === 0 ? 6056 : 6501
      await lane.locator(`[data-seq="${expected}"]`).waitFor()
      const ids = await lane
        .locator('[data-seq]')
        .evaluateAll((rows) => rows.map((r) => Number(r.getAttribute('data-seq'))))
      assert.deepEqual(
        ids,
        Array.from({ length: 64 }, (_, i) => expected - 63 + i)
      )
      assert((await lane.innerText()).includes(`已折叠较早的 ${expected - 64} 条输出`))
    }
    await shot('burst-resumed')
    console.log(
      'PASS offline renderer, unchanged revision, 55 missed rows replayed, 500 missed rows bounded and marked'
    )
    const chooser = page.locator('.wc select').nth(1)
    await chooser.selectOption({ value: 'w:copy-001' })
    assert((await chooser.inputValue()).endsWith('copy-001'))
    // Read-only renderer fixture. Exercise the same pager with a long
    // history and verify that a later output cannot move the frozen cursor.
    const uri = `${endpoint}/terminal/offline-0`
    const past = Array.from({ length: 150 }, (_, i) => ({
      seq: i + 1,
      at: ts(150000 - i * 1000),
      channel: 'message' as const,
      text: `回放记录 ${i + 1}`,
    }))
    const mockHistory = (r: import('playwright-core').Route) => {
      const path = r.request().url()
      const before = path === uri ? Infinity : Number(path.split('/').at(-1))
      const rows = past.filter((row) => row.seq < before)
      return r.fulfill({
        json: {
          archived: true,
          missing: false,
          degraded: false,
          rows: rows.slice(-64),
          invocationId: 'offline-0',
          older: rows.length > 64,
        } satisfies ResponseOf<'terminal'>,
      })
    }
    const matchHistory = (target: URL) => target.href === uri || target.href.startsWith(`${uri}/`)
    await page.route(matchHistory, mockHistory)
    try {
      await stream.locator('footer button').filter({ hasText: '历史' }).click()
      const history = page.locator('.th-log')
      await history.locator('[data-history-seq="150"]').waitFor()
      assert.equal(await history.locator('[data-history-seq]').count(), 64)
      await button('更早').click()
      await history.locator('[data-history-seq="86"]').waitFor()
      await button('更早').click()
      await history.locator('[data-history-seq="1"]').waitFor()
      assert(await button('更早').isDisabled())
      await button('较新').click()
      await history.locator('[data-history-seq="86"]').waitFor()
      await shot('history-pager')
      await size(960, 680)
      await shot('history-narrow')
      assert(await history.evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
      await size(1512, 964)
      await button('最新').click()
      await history.locator('[data-history-seq="150"]').waitFor()
      console.log('PASS member history, 150 rows, 3 pages, older/newer/latest and narrow layout')
    } finally {
      await page.unroute(matchHistory, mockHistory)
    }
    await button('并行观测').click()
    await tab('进度')
    s.invocations[1].activity.push({ kind: 'build', status: 'running', at: ts(1000) })
    await board.locator('.lb-team button').filter({ hasText: '试构建' }).waitFor({ timeout: 11000 })
    s.invocations[1].activity.pop()
    for (let i = 4; i <= 11; i++) {
      s.plan.nodes.push(node(`work${i}`, `检查依赖与模块 ${i}`, [`work${i - 1}`], 'developer', [file]))
      s.assignments[`work${i}`] = members[i % 3]
      s.nodeStates[`work${i}`] = { status: 'pending' }
    }
    await refresh()
    await button('适应画布').click()
    await button('定位 步骤 09').click()
    assert.match(await board.locator('.lb-brief').innerText(), /步骤 09/)
    const nodes = board.locator('.lb-node')
    assert.equal(await nodes.count(), 13)
    await nodes.first().focus()
    await page.keyboard.press('ArrowLeft')
    assert.equal(await nodes.last().getAttribute('aria-pressed'), 'true')
    await shot('long-graph')
    await button('跟随执行').click()
    s.plan.nodes.splice(3)
    const lines = Array.from({ length: 3000 }, (_, i) => `export const price${i + 1} = ${i};`)
    s.project.source[file] = `${lines.join('\n')}\n`
    s.documents = { [file]: `${lines.map((v) => v.replace(' = ', ' = 1 + ')).join('\n')}\n` }
    let workerSeen = false
    page.on('worker', (worker) => {
      if (worker.url().includes('diffWorker-')) workerSeen = true
    })
    await refresh()
    await tab('Diff')
    await page.getByRole('button', { name: '全部成员', exact: true }).first().click()
    await page
      .getByRole('button', { name: '任务基线对比', exact: true })
      .first()
      .click({ timeout: 1200 })
      .catch(() => {})
    const pages = page.getByLabel('差异页码')
    await pages.waitFor()
    assert(workerSeen, 'Expected a separate worker for the large snapshot')
    console.log('PASS installed diff worker launched')
    assert.equal(await pages.locator('option').count(), 22)
    assert((await page.locator('.pd-pair').count()) <= 140)
    await pages.selectOption('21')
    await button('改后第 3000 行批注').click()
    await page.locator('.pd-form input').fill('大文件末行')
    await page.keyboard.press('Enter')
    await button('移除批注').click()
    await shot('large-diff')
    const last = button('改后第 3000 行批注')
    await last.focus()
    await page.keyboard.press('Enter')
    const editor = page.getByLabel('改后第 3000 行批注内容')
    const draft = `保留末行草稿 ${'IdentifierWithoutSpaces'.repeat(10)}`
    await editor.fill(draft)
    await size(960, 680)
    await shot('diff-draft')
    const width = await page.locator('.diff-pane').evaluate((el) => el.clientWidth)
    assert(width >= 560 && width < 740, `Expected a compact split for editing, got ${width}`)
    assert.equal(await pages.inputValue(), '21')
    assert.equal(await editor.inputValue(), draft)
    await page.keyboard.press('Escape')
    assert(await last.evaluate((el) => el === document.activeElement))
    await last.click()
    await editor.fill(draft)
    await size(520, 680)
    await page.locator('.diff-table-wrap').waitFor()
    assert.equal(await button('统一').getAttribute('aria-pressed'), 'true')
    assert.equal(await page.locator('.pd-pair').count(), 0)
    await size(960, 680)
    await editor.waitFor()
    assert.equal(await pages.inputValue(), '21')
    assert.equal(await editor.inputValue(), draft)
    await last.click()
    assert.equal(await editor.inputValue(), draft)
    await page.keyboard.press('Escape')
    assert(await last.evaluate((el) => el === document.activeElement))
    await button('上一页').click()
    assert.equal(await pages.inputValue(), '20')
    await shot('narrow-diff')
    assert(await page.locator('.pd-lens').evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
    await tab('进度')
    console.log(
      'PASS offline replay, live refresh, workspace filter, long graph, paged 3000-line replacement'
    )
    s.status = 'blocked'
    s.blockedReason = 'EXTERNAL_OUTCOME_UNKNOWN'
    for (const c of s.invocations.slice(1)) {
      c.status = 'unknown'
      s.nodeStates[c.nodeId].status = 'blocked'
    }
    await refresh()
    const uncertain = page.getByRole('region', { name: '断点恢复' })
    await uncertain.getByText(/已暂停自动重试/).waitFor()
    assert(await uncertain.getByRole('button', { name: '从断点继续' }).isDisabled())
    const box = uncertain.getByRole('checkbox')
    await box.focus()
    await page.keyboard.press('Space')
    assert(await box.isChecked())
    await page.keyboard.press('Space')
    assert(await uncertain.getByRole('button', { name: '从断点继续' }).isDisabled())
    await uncertain.evaluate((el) => el.scrollIntoView({ block: 'center' }))
    await shot('uncertain')
    console.log('PASS unknown outcome requires explicit confirmation, no automatic retry')
  } finally {
    await page.unroute(endpoint, mock)
  }
  await refresh()
  await board.locator('.lb-node').filter({ hasText: '已阻塞' }).waitFor()
}

async function verifyDiffContrast({ page, cdp }: Pick<WorkbenchFixture, 'page' | 'cdp'>) {
  try {
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'forced-colors', value: 'active' }],
    })
    await page.waitForFunction(() => matchMedia('(forced-colors: active)').matches)
    const picked = page.locator('.pd-pair[data-picked=true]')
    assert.equal(await picked.evaluate((el) => getComputedStyle(el).outlineStyle), 'dashed')
    const current = [
      '.n-workbench .n-desk-tools button[aria-pressed=true]',
      '.diff-pane [aria-label=对比布局] button[aria-pressed=true]',
      '.diff-pane .diff-file-item[aria-current=true] .diff-file-name',
    ]
    for (const selector of current) {
      assert.equal(
        await page
          .locator(selector)
          .first()
          .evaluate((el) => getComputedStyle(el).textDecorationLine),
        'underline'
      )
    }
    assert.equal(
      await page
        .locator('.diff-pane [aria-label=对比布局] button[aria-pressed=false]')
        .first()
        .evaluate((el) => getComputedStyle(el).textDecorationLine),
      'none'
    )
  } finally {
    await cdp.send('Emulation.setEmulatedMedia', { features: [] })
  }
}
