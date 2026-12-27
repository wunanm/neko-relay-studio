import assert from 'node:assert/strict'
import type { Page } from 'playwright-core'

// Measure the minified production functions. Calibrate every target with a real
// render, and fail closed if a renamed marker or missing script prevents measurement.
export async function verifyStreamingRender(page: Page, openChat: () => Promise<void>) {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Debugger.enable')
  await cdp.send('Profiler.enable')
  await cdp.send('Profiler.startPreciseCoverage', { callCount: true, detailed: false })
  const coverage = async () => (await cdp.send('Profiler.takePreciseCoverage')).result
  const key = {
    composer: '"n-compose"',
    tools: '"n-row n-tools"',
    stream: '"n-log"',
    bubble: '"n-busy"',
    settled: '"n-withdrawn"',
  }
  type Name = keyof typeof key
  const ids = Object.keys(key) as Name[]
  type Report = Awaited<ReturnType<typeof coverage>>
  const targets = new Map<Name, { scriptId: string; from: number; len: number }>()
  async function calibrate(report: Report) {
    for (const script of report) {
      if (!script.url.startsWith(locationOrigin) || !script.url.endsWith('.js')) continue
      const { scriptSource } = await cdp.send('Debugger.getScriptSource', { scriptId: script.scriptId })
      for (const name of ids) {
        const position = scriptSource.indexOf(key[name])
        if (position < 0) continue
        for (const fn of script.functions) {
          const { startOffset, endOffset, count } = fn.ranges[0]
          if (!count || position < startOffset || position >= endOffset) continue
          const len = endOffset - startOffset
          if ((targets.get(name)?.len ?? Infinity) > len)
            targets.set(name, { scriptId: script.scriptId, from: startOffset, len })
        }
      }
    }
    assert.deepEqual([...targets.keys()].sort(), [...ids].sort(), 'Missing a positive calibration render')
  }
  function counts(report: Report) {
    return Object.fromEntries(
      ids.map((name) => {
        const target = targets.get(name)
        assert(target)
        const rows = report.find((entry) => entry.scriptId === target.scriptId)?.functions
        return [name, rows?.find((fn) => fn.ranges[0].startOffset === target.from)?.ranges[0].count ?? 0]
      })
    )
  }
  const locationOrigin = new URL(page.url()).origin
  const input = page.locator('.n-compose textarea').first()
  const stream = page.locator('.n-busy .n-stream')
  const jobs = ['left', 'right'].map((key, i) => ({
    key,
    phase: 'submitted',
    target: i ? 'assistant' : 'local-text',
    started: Date.now(),
  }))
  const seed = [
    {
      id: 'ask',
      sender: 'user',
      kind: 'ask',
      at: new Date().toISOString(),
      text: '试验流式显示',
      cards: false,
    },
  ]
  await page.evaluate(() => {
    const Real = window.EventSource
    class ChannelSource extends Real {
      constructor(url: string | URL, opts?: EventSourceInit) {
        super(url, opts)
        if (!this.url.includes('/channels/') || !this.url.endsWith('/events')) return
        window.addEventListener('fixture:delta', (e) =>
          this.dispatchEvent(new MessageEvent('message', { data: (e as CustomEvent).detail }))
        )
      }
    }
    window.EventSource = ChannelSource
  })
  async function send(data: object) {
    await page.evaluate(
      (value) => window.dispatchEvent(new CustomEvent('fixture:delta', { detail: JSON.stringify(value) })),
      data
    )
  }
  try {
    await openChat()
    await input.waitFor()
    await input.fill('保留草稿与光标')
    await input.press('ArrowLeft')
    await page.waitForTimeout(500)
    await send({ activity: jobs, messages: seed })
    await page.locator('.n-busy').nth(1).waitFor()
    await page.waitForTimeout(250)
    const positive = await coverage()
    await calibrate(positive)
    console.log('Calibration', counts(positive))
    const caret = async () => input.evaluate((el) => (el as HTMLTextAreaElement).selectionStart)
    const start = await caret()
    jobs[0].phase = 'streaming'
    const pieces = ['首', '段', '完成', '。', '第二段', '继续', '发送', '。']
    let partial = ''
    for (const text of pieces) {
      await send({ activity: jobs, chunk: { key: 'left', offset: partial.length, text } })
      partial += text
      await page.waitForFunction(
        (value) => document.querySelector('.n-busy .n-stream')?.textContent === value,
        partial
      )
    }
    const measured = counts(await coverage())
    console.log('First token through last token', measured)
    assert.deepEqual(measured, { composer: 0, tools: 0, stream: 0, bubble: pieces.length, settled: 0 })
    assert.equal(await input.inputValue(), '保留草稿与光标')
    assert.equal(await caret(), start)
    assert(await input.evaluate((el) => document.activeElement === el))
    assert.equal(await stream.count(), 1)
    assert.equal(await stream.first().innerText(), partial)
    // Cross a real background health heartbeat, independent of chunk cadence.
    await page.waitForTimeout(15500)
    jobs[1].phase = 'streaming'
    await send({ activity: jobs, chunk: { key: 'right', offset: 0, text: '单独更新' } })
    await stream.nth(1).waitFor()
    assert.equal(await stream.first().innerText(), partial)
    const other = counts(await coverage())
    console.log('Second call', other)
    assert.deepEqual(other, { composer: 0, tools: 0, stream: 0, bubble: 1, settled: 0 })
    await send({
      activity: [],
      messages: [
        { ...seed[0], id: 'final', sender: 'local-text', kind: 'reply', text: '回复已完成', quote: 'ask' },
      ],
    })
    await page.locator('.n-busy').first().waitFor({ state: 'detached' })
    await page.locator('.n-log').getByText('回复已完成', { exact: true }).first().waitFor()
    assert.equal(await input.inputValue(), '保留草稿与光标')
  } finally {
    await cdp.send('Profiler.stopPreciseCoverage')
    await cdp.detach()
  }
}
