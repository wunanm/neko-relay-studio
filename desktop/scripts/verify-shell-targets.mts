// Switch two real PowerShell instances through the desktop renderer only.
import assert from 'node:assert/strict'
import path from 'node:path'
import { lstat } from 'node:fs/promises'
import { setTimeout as wait } from 'node:timers/promises'

export async function shellTargets({
  page,
  cdp,
  capture,
  route,
  url: _url,
  completed,
}: import('./verify-workbench.mts').WorkbenchFixture & { completed: boolean }) {
  const tab = (text: string) =>
    page.locator('.n-workbench .n-desk-tools button').filter({ hasText: text }).first().click()
  await tab('终端')
  const buttons = (name: string | RegExp) => page.getByRole('button', { name, exact: true })
  await buttons('交互终端').first().click()
  if (await buttons('并排新终端').count()) await buttons('并排新终端').first().click()
  const { task } = await page.evaluate(async (route) => (await fetch(route)).json(), route)
  const work = task.orchestration.invocations.filter(
    (c: { native?: { checkpointId?: string } }) => c.native?.checkpointId
  )
  assert.equal(work.length, 2)
  const panes = page.locator('.ct-shell')
  const get = async (slot: number) => {
    const result = await page.evaluate(
      ({ slot, id }) => window.desktopAPI?.terminal?.({ op: 'attach', id, slot }),
      {
        slot,
        id: task.id,
      }
    )
    assert(result)
    return result
  }
  const run = async (pane: import('playwright-core').Locator, script: string, answer: string) => {
    const input = pane.locator('textarea')
    await input.focus()
    await page.keyboard.type(script)
    await page.keyboard.press('Enter')
    await checkTerminal(pane, answer)
  }
  const active = []
  for (const [slot, c] of work.entries()) {
    const pane = panes.nth(slot),
      choice = pane.getByRole('combobox')
    await pane.getByRole('button', { name: '结束会话' }).waitFor()
    const project = await get(slot)
    assert.equal(project.cwd, task.workspacePath)
    await choice.selectOption(c.id)
    assert.equal((await get(slot)).sessionId, project.sessionId)
    const switcher = pane.getByRole('button', { name: '切换并重启' })
    await switcher.focus()
    await page.keyboard.press('Enter')
    await pane
      .locator('.ct-directory span')
      .getByText(completed ? '成员目录' : '临时副本', { exact: true })
      .waitFor()
    const current = await get(slot)
    active.push(current)
    assert.equal(current.callId, c.id)
    assert.equal(current.preview, !completed)
    assert.notEqual(current.sessionId, project.sessionId)
    assert.equal(
      path.dirname(current.cwd),
      path.join(path.dirname(task.workspacePath), 'profile', 'data', 'native', 'ws')
    )
    if (completed) assert.equal(path.basename(current.cwd), c.native.id)
    else assert.match(path.basename(current.cwd), /^view-/)
    const old = await page.evaluate(
      ({ slot, id, sessionId }) => window.desktopAPI?.terminal?.({ op: 'stop', slot, id, sessionId }),
      { slot, id: task.id, sessionId: project.sessionId }
    )
    assert.equal(old, null)
    assert.equal((await get(slot)).sessionId, current.sessionId)
    await run(
      pane,
      "Write-Output ('HERE-' + (Split-Path -Leaf (Get-Location)))",
      `HERE-${path.basename(current.cwd)}`
    )
  }
  assert.notEqual(active[0].cwd, active[1].cwd)
  await tab('进度')
  await tab('终端')
  for (const [slot, s] of active.entries()) {
    await checkTerminal(panes.nth(slot), `HERE-${path.basename(s.cwd)}`)
    assert.equal(await panes.nth(slot).getByRole('combobox').inputValue(), s.callId)
  }
  const rejected = await page.evaluate(async (id) => {
    if (!window.desktopAPI?.terminal) throw Error('terminal unavailable')
    try {
      await window.desktopAPI.terminal({ op: 'switch', id, slot: 0, callId: 'not-an-assigned-call' })
      return false
    } catch {
      return true
    }
  }, task.id)
  assert(rejected)
  assert.equal((await get(0)).sessionId, active[0].sessionId)
  for (const [width, height] of [
    [1480, 940],
    [960, 690],
  ]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    })
    await wait(550)
    assert(
      await panes.evaluateAll((nodes) =>
        nodes.every(
          (n) =>
            n.scrollWidth <= n.clientWidth + 1 &&
            n.getBoundingClientRect().right <= innerWidth + 1 &&
            (n.querySelector('.ct-pty')?.clientHeight ?? 0) > 32
        )
      )
    )
    await capture(`${completed ? 'member' : 'preview'}-${width}`)
  }
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1480,
    height: 940,
    deviceScaleFactor: 1,
    mobile: false,
  })
  const left = panes.first()
  await left.getByRole('combobox').selectOption('')
  await left.getByRole('button', { name: '切换并重启' }).click()
  await left.locator('.ct-directory span').getByText('项目目录', { exact: true }).waitFor()
  assert.equal((await get(0)).cwd, task.workspacePath)
  assert.equal((await get(1)).sessionId, active[1].sessionId)
  for (const i of [0, 1]) await panes.nth(i).getByRole('button', { name: '结束会话' }).click()
  if (!completed) {
    for (const s of active) {
      for (let i = 0; i < 80 && (await lstat(s.cwd).catch(() => null)); i++) await wait(100)
      await assert.rejects(lstat(s.cwd), { code: 'ENOENT' })
    }
  }
  await buttons('收起并排').first().click()
  await tab('进度')
  console.log(
    'PASS two distinct shells, session fencing, invalid target rejected, keyboard, narrow layout, reattach',
    completed ? 'completed' : 'isolated'
  )
}

// The WebGL renderer has no DOM rows. Search the visible pane's own xterm buffer.
export async function checkTerminal(
  pane: import('playwright-core').Locator,
  answer: string,
  expected = true
) {
  await pane.getByRole('button', { name: '搜索', exact: true }).click()
  const input = pane.getByRole('searchbox', { name: '搜索终端' })
  await input.fill(answer)
  const result = pane.locator('.ct-toolbar small[aria-live="polite"][aria-atomic="true"]')
  const deadline = Date.now() + 20000
  try {
    do {
      const hits = await result.innerText()
      if (expected ? /^\d+ \/ [1-9]\d*$/.test(hits) : hits === '未找到' || hits === '0 / 0') return
      if (!expected) break
      await wait(150)
      await input.press('Enter')
    } while (Date.now() < deadline)
    assert.fail(`Unexpected terminal search result for ${answer}: ${await result.innerText()}`)
  } finally {
    await input.press('Escape')
  }
}
