import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { CDPSession, Page } from 'playwright-core'

const line = (n: number) => String(n).padStart(3, '0')
const rates = (fee: number) =>
  [
    `export const fee = ${fee}`,
    ...Array.from({ length: 416 }, (_, n) => `const b${line(n)} = ${fee}`),
    '',
  ].join('\n')
const before = rates(4),
  after = rates(8)
export const mockPatch = `<<<FILE: shipping.mjs>>>\n${after}<<<END_FILE>>>`

// Nest 480 modules below the file browser cap and leave the review unapproved.
export async function loadFixture(root: string) {
  const source = Array.from({ length: 540 }, (_, n) => `export const zone${line(n)} = ${n}`).join('\n')
  const target = 'depots/sector14/route479.ts'
  await writeFile(path.join(root, 'shipping.mjs'), before, { flag: 'wx' })
  for (let group = 0; group < 15; group++) {
    const folder = `depots/sector${group}`
    await mkdir(path.join(root, folder), { recursive: true })
    await Promise.all(
      Array.from({ length: 32 }, (_, i) => {
        const n = 32 * group + i
        const name = `${folder}/route${line(n)}.ts`
        return writeFile(path.join(root, name), name === target ? source : `export const route = ${n}\n`, {
          flag: 'wx',
        })
      })
    )
  }
  return { before, after, files: 481, path: target, source }
}

export function history() {
  const now = Date.now()
  return Array.from({ length: 400 }, (_, n) => ({
    id: `history-${n}`,
    at: new Date(now - 400 + n).toISOString(),
    sender: n % 2 ? 'local-text' : 'user',
    kind: n % 2 ? 'reply' : 'ask',
    text: `第 ${n} 条记录。${'核对分区、整箱费率及运单明细。'.repeat(10)}`,
    cards: false,
  }))
}
export function streamPieces(round: number) {
  return Array.from({ length: 960 }, (_, n) => `第${round}轮第${line(n)}箱。`)
}

export function percentiles(values: number[]) {
  assert(values.length && values.every((n) => Number.isFinite(n) && n >= 0), 'invalid timing measurements')
  const ordered = values.toSorted((a, b) => a - b)
  const at = (p: number) => Math.round(100 * ordered[Math.ceil(p * ordered.length) - 1]) / 100
  return { count: ordered.length, p50: at(0.5), p95: at(0.95), max: at(1) }
}

export function studioWindow(load: boolean) {
  return {
    windowsHide: !load,
    visibility: load ? undefined : 'hidden',
    switches: load
      ? []
      : [
          '--disable-background-timer-throttling',
          '--disable-renderer-backgrounding',
          '--disable-backgrounding-occluded-windows',
          '--disable-gpu',
        ],
  }
}

// Hidden windows can still tick at about 1 Hz. A valid foreground sample
// needs a live frame clock, even if Chromium reports the page as visible.
export function foregroundFrames(sample: { foreground: boolean; elapsed: number; frames: number[] }) {
  const { foreground, elapsed, frames } = sample
  assert(foreground, 'Workload lost foreground visibility or focus')
  assert(
    Number.isFinite(elapsed) && elapsed > 0 && frames.length * 1000 >= 2 * elapsed,
    `Insufficient foreground frames: ${frames.length} over ${Math.round(elapsed)} ms`
  )
  return percentiles(frames)
}

async function calibrate(page: Page) {
  const baseline = await page.evaluate(async () => {
    const start = performance.now()
    let last = start
    const frames: number[] = []
    let foreground = !document.hidden && document.hasFocus()
    const paint = () => {
      const now = performance.now()
      foreground &&= !document.hidden && document.hasFocus()
      frames.push(now - last)
      last = now
      handle = requestAnimationFrame(paint)
    }
    let handle = requestAnimationFrame(paint)
    await new Promise((resolve) => setTimeout(resolve, 1000))
    cancelAnimationFrame(handle)
    return { frames, foreground, elapsed: performance.now() - start }
  })
  return foregroundFrames(baseline)
}

// One independent process and synthetic workspace. Only the local driver answers
// the actual L0 task. Feed the history and high-rate bursts through the same SSE
// parser and room store as normal traffic, without using a model or adding IPC.
export async function verifyLoad(
  page: Page,
  cdp: CDPSession,
  openChat: () => Promise<void>,
  site: string,
  project: Awaited<ReturnType<typeof loadFixture>>
) {
  const baselineFrameMs = await calibrate(page)
  console.log('NEKO_LOAD_FOREGROUND', JSON.stringify(baselineFrameMs))
  const started = performance.now()
  const heapBytes: Record<string, number> = {}
  const elapsedMs: Record<string, number> = {}
  async function sample(stage: string) {
    const { usedSize } = await cdp.send('Runtime.getHeapUsage')
    assert(Number.isFinite(usedSize) && usedSize > 0)
    heapBytes[stage] = usedSize
    elapsedMs[stage] = Math.round(performance.now() - started)
    console.log('NEKO_LOAD_STAGE', stage, elapsedMs[stage], usedSize)
  }
  await sample('initial')
  await page.evaluate(() => {
    const Source = window.EventSource
    window.EventSource = class extends Source {
      constructor(url: string | URL, opts?: EventSourceInit) {
        super(url, opts)
        if (!this.url.includes('/channels/') || !this.url.endsWith('/events')) return
        window.addEventListener('fixture:load', (event) => {
          if (this.readyState !== Source.CLOSED)
            this.dispatchEvent(new MessageEvent('message', { data: (event as CustomEvent).detail }))
        })
      }
    }
  })
  await openChat()
  const draft = page.locator('.n-compose textarea').first()
  await draft.waitFor()
  await page.getByRole('button', { name: '执行', exact: true }).first().click()
  const command = page.getByRole('textbox', { name: '工程需求' })
  await command.fill('修改 shipping.mjs 将运费调整为 8')
  await page.evaluate(async (path) => {
    const { channels } = await fetch('/api/orchestration/channels').then((r) => r.json())
    if (channels.length !== 1) throw Error('unexpected verification channel')
    const r = await fetch(`/api/orchestration/channels/${channels[0].id}/preferences`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'project', path }),
    })
    if (!r.ok) throw Error(`binding failed ${r.status}`)
  }, site)
  await page.locator('.n-execution-settings').getByText(site, { exact: true }).waitFor()
  await page.getByRole('button', { name: '开始执行', exact: true }).click()
  const card = page.locator('.n-exec')
  await card.getByText('待确认合并', { exact: true }).waitFor({ timeout: 90000 })
  await sample('awaitingReview')
  await card.locator('.n-exec-file').first().press('Enter')
  const panel = page.getByRole('complementary', { name: '任务工作区' })
  const diff = panel.locator('.diff-pane')
  await diff.getByRole('button', { name: '统一', exact: true }).click()
  const more = diff.getByRole('button', { name: /^继续显示/ })
  await more.click()
  await more.waitFor({ state: 'hidden' })
  const expectedOld = project.before.trimEnd().split('\n')
  const expectedNew = project.after.trimEnd().split('\n')
  const removed = await diff.locator('.row-del .ln-code').allTextContents()
  const added = await diff.locator('.row-add .ln-code').allTextContents()
  assert.deepEqual(removed, expectedOld)
  assert.deepEqual(added, expectedNew)
  const diffRows = removed.length + added.length
  await sample('diff')
  const messages = history()
  const send = (frame: object) =>
    page.evaluate((value) => {
      window.dispatchEvent(new CustomEvent('fixture:load', { detail: JSON.stringify(value) }))
    }, frame)
  await send({ activity: [], messages })
  const list = page.locator('.n-log')
  const historyRows = list.locator('article[data-id^="history-"]')
  await historyRows.last().waitFor({ state: 'attached' })
  assert.equal(await historyRows.count(), messages.length)
  await historyRows.first().evaluate((el) => el.scrollIntoView({ block: 'center' }))
  await historyRows.first().getByText(messages[0].text, { exact: true }).waitFor()
  await list.evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  await historyRows
    .last()
    .getByText(messages[messages.length - 1].text, { exact: true })
    .waitFor()
  await sample('history')
  let retained = '重载下保留草稿'
  await draft.fill(retained)
  const rounds = []
  for (const [index, surface] of ['diff', 'tree', 'source'].entries()) {
    if (surface === 'tree') {
      await panel.getByRole('button', { name: '文件', exact: true }).click()
      await panel.locator('.n-tree button').first().waitFor({ state: 'attached', timeout: 60000 })
      assert.equal(await panel.locator('.n-tree button').count(), project.files)
      await sample(surface)
    } else if (surface === 'source') {
      const search = panel.getByRole('searchbox', { name: '搜索项目文件' })
      await search.fill(path.basename(project.path))
      await panel.locator(`.n-tree button[title="${project.path}"]`).click()
      const code = panel.locator('.n-code code')
      await page.waitForFunction(
        (expected) => document.querySelector('.n-code code')?.textContent === expected,
        project.source
      )
      assert.equal(await code.textContent(), project.source)
      await panel.locator('.n-code').evaluate((el) => {
        el.scrollTop = el.scrollHeight
      })
      await panel.locator('.n-code [data-line="540"]').waitFor()
      await sample(surface)
    }
    const round = index + 1
    const key = `load-${round}`
    const activity = [{ key, target: 'local-text', started: Date.now(), phase: 'streaming' }]
    const pieces = streamPieces(round)
    const text = pieces.join('')
    await draft.press('End')
    await send({ activity })
    await page.locator('.n-busy').first().waitFor()
    const frames = page.evaluate(
      async ({ pieces, activity, key }) => {
        let chunks = 0
        const frames: number[] = []
        const start = performance.now()
        let offset = 0,
          last = start,
          handle = 0
        const paint = () => {
          const now = performance.now()
          frames.push(now - last)
          last = now
          handle = requestAnimationFrame(paint)
        }
        handle = requestAnimationFrame(paint)
        const foreground = () => !document.hidden && document.hasFocus()
        await new Promise<void>((resolve, reject) => {
          function stop() {
            clearInterval(timer)
            cancelAnimationFrame(handle)
            window.removeEventListener('blur', interrupted)
            document.removeEventListener('visibilitychange', interrupted)
          }
          function interrupted() {
            stop()
            reject(Error('Workload lost foreground visibility or focus'))
          }
          const timer = setInterval(() => {
            if (!foreground()) return interrupted()
            const text = pieces[chunks]
            const detail = JSON.stringify({ activity, chunk: { key, offset, text } })
            window.dispatchEvent(new CustomEvent('fixture:load', { detail }))
            offset += text.length
            if (++chunks === pieces.length) {
              stop()
              resolve()
            }
          }, 10)
          window.addEventListener('blur', interrupted)
          document.addEventListener('visibilitychange', interrupted)
        })
        return { frames, elapsed: performance.now() - start, chunks, foreground: foreground() }
      },
      { pieces, activity, key }
    )
    const typing = async () => {
      const delays: number[] = []
      for (let n = 1; n <= 8; n++) {
        await page.waitForFunction(
          (min) => (document.querySelector('.n-busy .n-stream')?.textContent?.length ?? 0) >= min,
          Math.floor((text.length * n) / 10)
        )
        const value = `[${round}-${n}]`
        retained += value
        const start = performance.now()
        await page.keyboard.insertText(value)
        const echo = await draft.evaluate(
          (el) =>
            new Promise<string>((resolve) =>
              requestAnimationFrame(() => resolve((el as HTMLTextAreaElement).value))
            )
        )
        delays.push(performance.now() - start)
        assert.equal(echo, retained)
      }
      return delays
    }
    const [windowSample, inputMs] = await Promise.all([frames, typing()])
    assert.equal(windowSample.chunks, pieces.length)
    await page.waitForFunction(
      (text) => document.querySelector('.n-busy .n-stream')?.textContent === text,
      text
    )
    await send({
      activity: [],
      messages: [
        { id: key, sender: 'local-text', kind: 'reply', at: new Date().toISOString(), text, cards: false },
      ],
    })
    await page.locator('.n-busy').first().waitFor({ state: 'detached' })
    const reply = list.locator(`article[data-id="${key}"] .nd-text`)
    assert.equal(await reply.textContent(), text)
    assert.equal(await draft.inputValue(), retained)
    const stats = {
      surface,
      chunks: windowSample.chunks,
      characters: text.length,
      elapsedMs: Math.round(windowSample.elapsed),
      foreground: windowSample.foreground,
      frameMs: foregroundFrames(windowSample),
      inputMs: percentiles(inputMs),
    }
    console.log(`NEKO_LOAD_ROUND ${JSON.stringify(stats)}`)
    rounds.push(stats)
    await sample(key)
  }
  await page.waitForTimeout(3000)
  for (const [index] of rounds.entries()) {
    const id = `load-${index + 1}`
    assert.equal(
      await list.locator(`article[data-id="${id}"] .nd-text`).textContent(),
      streamPieces(index + 1).join('')
    )
  }
  assert.equal(await historyRows.count(), messages.length)
  assert.equal(await draft.inputValue(), retained)
  await sample('settled')
  return {
    files: project.files,
    diffRows,
    historyMessages: messages.length,
    baselineFrameMs,
    rounds,
    heapBytes,
    elapsedMs,
  }
}
