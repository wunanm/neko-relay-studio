import { unpackTask } from '../../backend/src/orchestration/taskStorage.mts'
// Verify a full desktop process restart against a private copy of a finished run.
// Source is read-only. No member launch, task creation, approvals or writeback.
import { chromium } from 'playwright-core'
import { DatabaseSync, backup } from 'node:sqlite'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import path from 'node:path'
import assert from 'node:assert/strict'
import { verificationRoot } from '../../backend/scripts/verification-temp.mts'

import { committedMicros, estimate } from '../../backend/src/orchestration/settlement.mts'
const budget = process.argv[4] === '--budget'
const dir = await mkdtemp(path.join(verificationRoot, 'cold-'))
console.log(dir)
const exe = path.resolve(process.argv[2]),
  source = path.resolve(process.argv[3], 'orchestration.sqlite')
const profile = path.join(dir, 'profile'),
  data = path.join(profile, 'data'),
  dest = path.join(data, 'orchestration.sqlite')
await mkdir(data, { recursive: true })
function snapshot(db: DatabaseSync) {
  const tasks = db.prepare('SELECT body FROM core_tasks').all()
  assert.equal(tasks.length, 1)
  const task = unpackTask(db, String(tasks[0].body))
  const s = task.orchestration
  assert.equal(s.status, budget ? 'blocked' : 'completed')
  if (budget) assert.equal(s.blockedReason, 'BUDGET_EXCEEDED')
  const rows = db.prepare('SELECT invocation_id,seq,text FROM core_terminal ORDER BY id').all()
  const ledger = db
    .prepare('SELECT invocation_id,input_tokens,output_tokens FROM core_ledger ORDER BY invocation_id')
    .all()
  const cap = s.policy.budgets.maxCost?.amount
  const used =
    s.invocations.reduce(
      (sum: number, c: Parameters<typeof committedMicros>[0]) => sum + committedMicros(c),
      0
    ) / 1e6
  const known =
    s.invocations.reduce(
      (sum: number, c: Parameters<typeof committedMicros>[0]) => sum + (estimate(c) ?? 0),
      0
    ) / 1e6
  return { id: task.id, rows, ledger, ...(budget && { values: [cap, used, cap - used, known] }) }
}
const db = new DatabaseSync(source, { readOnly: true })
const original = snapshot(db)
try {
  await backup(db, dest)
} finally {
  db.close()
}
const { rows, ledger } = original
const calls = [
  ...new Set(
    rows.map((r) => {
      assert(typeof r.invocation_id === 'string')
      return r.invocation_id
    })
  ),
]
assert(calls.length >= 2)
const records = (id: string) => rows.filter((r) => r.invocation_id === id)
const choice = calls.slice(0, -1).sort((a, b) => records(b).length - records(a).length)[0]
const initialReport = {
  task: original.id,
  choice,
  visible: records(choice).length,
  total: rows.length,
  calls: ledger.length,
  boots: [] as { pid?: number; url: string; toVisibleMs: number }[],
}
type Soak = {
  started: number
  elapsed: number
  turns: number
  rows: number
  choices: number
  samples: Array<{ at: number; turns: number; heapKiB: number }>
}
const report: typeof initialReport & { soak?: Soak } = initialReport
const dev = path.basename(exe) === 'electron.exe'
for (const phase of budget ? [0] : [0, 1, 2]) {
  let occupied: import('node:net').Server | undefined
  if (phase === 2 && report.boots[1].url.endsWith(':3456')) {
    occupied = createServer((c) => c.destroy())
    occupied.listen(3456, '127.0.0.1')
    await once(occupied, 'listening')
  }
  const start = Date.now()
  const child = spawn(
    exe,
    [
      `--user-data-dir=${profile}`,
      '--remote-debugging-address=127.0.0.1',
      '--remote-debugging-port=0',
      '--no-first-run',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--disable-gpu',
      ...(dev ? [path.resolve(import.meta.dirname, '..')] : []),
    ],
    {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        NEKO_HOME: profile,
        NEKO_VERIFY_WINDOW: 'hidden',
        NEKO_SIMULATION: '1',
        NEKO_AGY_ENABLED: '0',
        NEKO_CODEX_ENABLED: '0',
        NEKO_BAILIAN_ENABLED: '0',
      },
    }
  )
  const ended = once(child, 'exit')
  let logs = '',
    browser: import('playwright-core').Browser | undefined,
    page: import('playwright-core').Page | undefined,
    url = ''
  for (const stream of [child.stderr, child.stdout])
    stream.on('data', (b) => {
      logs = (logs + b.toString()).slice(-32000)
    })
  const running = () => child.exitCode === null && child.signalCode === null
  try {
    for (let i = 0; i < 480 && !url && running(); i++) {
      await wait(250)
      url = logs.match(/\[neko\] ready (http:\/\/127\.0\.0\.1:\d+)\s/)?.[1] ?? ''
    }
    assert(url, 'Desktop failed to launch')
    const port = Number((await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0])
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
    page = browser
      .contexts()[0]
      .pages()
      .find((p) => p.url().startsWith(`${url}/`))
    assert(page)
    page.setDefaultTimeout(30000)
    const activePage = page
    const button = (name: string | RegExp) => activePage.getByRole('button', { name, exact: true }).first()
    const chooser = page.getByLabel('历史调用')
    if (!phase) {
      await button('稍后设置')
        .click({ timeout: 6000 })
        .catch(() => {})
      await button('全部项目').click()
      if (budget) {
        const cdp = await page.context().newCDPSession(page)
        await page.locator('.n-workbench .n-desk-tools button').filter({ hasText: '进度' }).first().click()
        const block = page.locator('.receipt-budget').first()
        await block.waitFor()
        const displayed = await block.locator('dd').allTextContents()
        assert.deepEqual(
          displayed.map((v) => Number(v.slice(1))),
          original.values?.map((v) => +v.toFixed(6))
        )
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
          await block.evaluate((e) => e.scrollIntoView({ block: 'center' }))
          await wait(700)
          assert(
            await block.evaluate(
              (e) => e.scrollWidth <= e.clientWidth + 1 && e.getBoundingClientRect().right <= innerWidth + 1
            )
          )
          for (let pass = 0; pass < 4; pass++) {
            try {
              await page.screenshot({ path: path.join(dir, `budget-${width}.png`), timeout: 7500 })
              break
            } catch (e) {
              if (!(e instanceof Error) || e.name !== 'TimeoutError' || pass === 3) throw e
              // Request a new frame at the same final viewport in a hidden window.
              for (const w of [width + 1, width])
                await cdp.send('Emulation.setDeviceMetricsOverride', {
                  width: w,
                  height,
                  deviceScaleFactor: 1,
                  mobile: false,
                })
              await wait(650)
            }
          }
        }
        console.log('PASS task budget, held, remaining, estimated', displayed)
        report.boots.push({ pid: child.pid, url, toVisibleMs: Date.now() - start })
        continue
      }
      await page.locator('.n-workbench .n-desk-tools button').filter({ hasText: '终端' }).first().click()
      await button('终端历史').click()
      await chooser.selectOption(choice)
    } else {
      if (phase === 2) assert.notEqual(url, report.boots[1].url, 'Expected fallback port')
    }
    const pane = page.locator(`.th-log[data-invocation="${choice}"]`)
    await pane.locator('[data-history-seq]').first().waitFor()
    assert.equal(await chooser.inputValue(), choice)
    const values = await pane
      .locator('[data-history-seq]')
      .evaluateAll((els) =>
        els.map((el) => [Number(el.dataset.historySeq), el.querySelector('span')?.textContent])
      )
    assert.deepEqual(
      values,
      records(choice)
        .slice(-64)
        .map((r) => [r.seq, r.text])
    )
    report.boots.push({ pid: child.pid, url, toVisibleMs: Date.now() - start })
    // Hidden Electron windows may suspend the frame requested for capture.
    // Retry the screenshot only. Never change the selection on the second boot.
    const cdp = await page.context().newCDPSession(page)
    if (phase === 1 && process.argv[4] === '--soak') {
      // Use a private copy. Compare rendered text, not just row counts.
      const choices = (
        await chooser.locator('option').evaluateAll((opts) => opts.map((o) => o.getAttribute('value')))
      ).filter((id): id is string => !!id && calls.includes(id))
      assert(choices.includes(choice) && choices.length > 1)
      const begin = performance.now(),
        samples: Soak['samples'] = []
      const usage = async () => Math.round((await cdp.send('Runtime.getHeapUsage')).usedSize / 1024)
      const load = async (target: string) => {
        await chooser.selectOption(target)
        const list = activePage.locator(`.th-log[data-invocation="${target}"] [data-history-seq]`)
        await list.first().waitFor()
        const rendered = await list.evaluateAll((els) =>
          els.map((el) => [Number(el.dataset.historySeq), el.querySelector('span')?.textContent])
        )
        assert.deepEqual(
          rendered,
          records(target)
            .slice(-64)
            .map((r) => [r.seq, r.text])
        )
        return rendered.length
      }
      report.soak = {
        started: Date.now(),
        elapsed: 0,
        turns: 0,
        rows: 0,
        choices: choices.length,
        samples,
      }
      const soak = report.soak
      do {
        soak.rows += await load(choices[soak.turns++ % choices.length])
        if (soak.turns % 20 === 1) {
          const check = new DatabaseSync(dest, { readOnly: true })
          try {
            assert.deepEqual(snapshot(check), original)
          } finally {
            check.close()
          }
          samples.push({ at: Date.now(), turns: soak.turns, heapKiB: await usage() })
          await writeFile(path.join(dir, 'soak.json'), JSON.stringify(soak))
        }
        await wait(2500)
      } while (performance.now() - begin < 33 * 60000)
      await load(choice)
      await wait(1200)
      soak.elapsed = performance.now() - begin
      console.log('SOAK PASS', soak.turns, soak.rows, soak.elapsed)
    }
    for (let pass = 0; pass < 4; pass++) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 1440 + pass,
        height: 910,
        deviceScaleFactor: 1,
        mobile: false,
      })
      await wait(550)
      try {
        await page.screenshot({
          path: path.join(dir, ['before.png', 'after.png', 'port.png'][phase]),
          timeout: 7200,
        })
        break
      } catch (e) {
        if (!(e instanceof Error) || e.name !== 'TimeoutError' || pass === 3) throw e
      }
    }
    if (phase < 2) {
      assert(child.kill('SIGKILL'))
      const [, signal] = await ended
      assert.equal(signal, 'SIGKILL')
      await wait(2200)
    }
  } catch (e) {
    await page?.screenshot({ path: path.join(dir, 'failure.png'), timeout: 7000 }).catch(() => {})
    throw e
  } finally {
    occupied?.close()
    await page?.close().catch(() => {})
    await browser?.close().catch(() => {})
    if (running()) await Promise.race([ended, wait(8000, null, { ref: false })])
    if (running()) {
      child.kill()
      await ended
    }
  }
}
assert.equal(new Set(report.boots.map((b) => b.pid)).size, budget ? 1 : 3)
const reopened = new DatabaseSync(dest, { readOnly: true })
try {
  assert.deepEqual(snapshot(reopened), original)
} finally {
  reopened.close()
}
await writeFile(path.join(dir, 'cold.json'), JSON.stringify(report, null, 2))
console.log(
  budget
    ? 'PASS unchanged journal and ledger'
    : 'PASS installed desktop, forced termination, automatic history selection, visible output, retained journal and ledger',
  report
)
