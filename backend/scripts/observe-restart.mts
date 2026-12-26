type RestartEvent = { url: string; id: string; kind: string; phase: number }
function assertRestartEvent(m: object): asserts m is RestartEvent {
  assert(
    'kind' in m &&
      typeof m.kind === 'string' &&
      'url' in m &&
      typeof m.url === 'string' &&
      'id' in m &&
      typeof m.id === 'string' &&
      'phase' in m &&
      typeof m.phase === 'number'
  )
}
// Test-only adapter: use the actual HTTP/SSE server and stop after the existing
// receipt transaction commits. No injected agents or scheduler state changes.
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const digest = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex')
export function journal(dir: string) {
  const db = new DatabaseSync(path.join(dir, 'orchestration.sqlite'), { readOnly: true })
  try {
    return db
      .prepare(
        'SELECT task_id,invocation_id,agent_id,node_id,workspace_id,seq,at,channel,text FROM core_terminal ORDER BY id'
      )
      .all()
      .map(({ text, task_id, invocation_id, agent_id, node_id, workspace_id, seq, at, channel }) => {
        assert(typeof invocation_id === 'string' && typeof agent_id === 'string' && typeof seq === 'number')
        return {
          task_id,
          invocation_id,
          agent_id,
          node_id,
          workspace_id,
          seq,
          at,
          channel,
          hash: digest(text),
        }
      })
  } finally {
    db.close()
  }
}
export async function withServer({
  dir,
  app,
  phase,
  options,
}: {
  dir: string
  app: string
  phase: number
  options: {
    dataFile: string
    env: NodeJS.ProcessEnv
    resources: unknown
    broadcast: (kind: string, payload: { event: { kind: string } }) => void
  }
}) {
  const load = (f: string) => import(pathToFileURL(path.join(app, 'backend/src', `${f}.mjs`)).href)
  const { createRelayServer } = await load('server')
  const { createApiStore } = await load('orchestration/apiStore')
  const store = createApiStore(path.join(dir, 'orchestration.sqlite'))
  const commit = store.commit
  store.commit = (...args: unknown[]) => {
    const response = commit(...args)
    const event = response.task?.orchestration.events.at(-1)
    if (!response.replay && event?.kind === 'nativeReceipt')
      options.broadcast('orchestration_event', { event })
    return response
  }
  const file = path.join(dir, 'port.txt')
  const port = phase ? Number(await readFile(file, 'utf8')) : 0
  const server = await createRelayServer({
    port,
    seedDemo: false,
    dataFile: options.dataFile,
    projectRoot: app,
    env: options.env,
    orchestration: { resources: options.resources, store },
  })
  const address = server.address().port,
    url = `http://127.0.0.1:${address}`
  if (!phase) await writeFile(file, String(address), { flag: 'wx' })
  return {
    async start() {},
    async handle(method: string, route: string, body?: object) {
      const response = await fetch(url + route, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      })
      return { status: response.status, body: await response.json() }
    },
    desktopProject: server.desktopProject,
    async notify(kind: string, id: string) {
      const result = once(process, 'message')
      assert(process.send)
      process.send({ kind, id, phase, url })
      await result
    },
    close: () => server.shutdown(),
  }
}

export async function observer(dir: string) {
  const { chromium } = await import('../../desktop/node_modules/playwright-core/index.js')
  const executablePath = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ].find(existsSync)
  const browser = await chromium.launch({
    executablePath,
    headless: true,
    args: [
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
    ],
  })
  const errors: string[] = [],
    signals: unknown[] = [],
    frames: {
      at: number
      v: {
        board: { members: (string | null | undefined)[][] }
        compare: { pairs: number; follow?: string | null }
      }
    }[] = [],
    stops: { rows: ReturnType<typeof journal>; phase: number; detected?: number }[] = [],
    ready: object[] = [],
    packets: [string, number][] = []
  const button = (p: View, name: string) => p.getByRole('button', { name, exact: true }).first()
  const tab = (p: View, text: string) =>
    p.locator('.pane-tabs button').filter({ hasText: text }).first().click()
  type View = Awaited<ReturnType<typeof startPage>>
  let pages: View[] = [],
    graph: View,
    watch: View,
    diff: View,
    timer: NodeJS.Timeout,
    sampling = false
  const shot = (p: View, name: string) => p.screenshot({ path: path.join(dir, `${name}.png`) })
  const save = () =>
    writeFile(
      path.join(dir, 'restart-views.json'),
      JSON.stringify({ errors, signals, frames, stops, ready, packets }, null, 2)
    )
  const pulse = (mode: string) =>
    Promise.all(
      pages.map((p) => p.locator(`.core-pulse[data-observation="${mode}"]`).waitFor({ timeout: 45000 }))
    )
  async function startPage(url: string) {
    const p = await browser.newPage({ viewport: { width: 1500, height: 940 }, locale: 'zh-CN' })
    p.setDefaultTimeout(20000)
    p.on('pageerror', (e) => errors.push(e.name))
    await p.exposeFunction('observeLink', (value: unknown) => signals.push(value))
    await p.addInitScript(() => {
      let last = ''
      new MutationObserver(() => {
        const value = document.querySelector('.core-pulse')?.getAttribute('data-observation')
        if (value && last !== value) {
          last = value
          Reflect.get(window, 'observeLink')([Date.now(), value])
        }
      }).observe(document, {
        attributes: true,
        attributeFilter: ['data-observation'],
        childList: true,
        subtree: true,
      })
    })
    await p.goto(url, { waitUntil: 'domcontentloaded' })
    await button(p, '稍后设置')
      .click({ timeout: 2000 })
      .catch(() => {})
    await p.locator('.lb').waitFor()
    return p
  }
  async function sample() {
    if (sampling || !pages.length) return
    sampling = true
    try {
      const [board, lanes, compare] = await Promise.all([
        graph.evaluate(() => ({
          nodes: [...document.querySelectorAll('.lb-node')].map((n) => n.getAttribute('data-tone')),
          members: [...document.querySelectorAll('.lb-team button')].map((m) => [
            m.querySelector('b')?.textContent,
            m.getAttribute('data-tone'),
          ]),
        })),
        watch.evaluate(() =>
          [...document.querySelectorAll('.wc')].map((c) => ({
            member: c.getAttribute('data-member'),
            status: c.getAttribute('data-tone'),
            rows: [...c.querySelectorAll('[data-seq]')].map(
              (row) => `${row.getAttribute('data-call')}/${row.getAttribute('data-seq')}`
            ),
          }))
        ),
        diff.evaluate(() => ({
          id: document.querySelector('.ct-history')?.getAttribute('data-attempt'),
          follow: document.querySelector('.ct-history button')?.getAttribute('aria-pressed'),
          pairs: document.querySelectorAll('.pd-pair').length,
        })),
      ])
      const v = { board, lanes, compare }
      if (JSON.stringify(v) !== JSON.stringify(frames.at(-1)?.v)) frames.push({ at: Date.now(), v })
    } finally {
      sampling = false
    }
  }
  async function checkPage(m: RestartEvent) {
    const snapshot = journal(dir)
    for (const [i, stop] of stops.entries()) {
      assert.deepEqual(snapshot.slice(0, stop.rows.length), stop.rows, `changed prefix ${i}`)
    }
    const prefix = stops.at(-1)?.rows ?? []
    for (const invocation of new Set(prefix.map((r) => r.invocation_id))) {
      const expected = prefix.filter((r) => r.invocation_id === invocation)
      const url = `${m.url}/api/orchestration/tasks/${m.id}/terminal/${invocation}`
      let cursor = '',
        got = []
      do {
        const r = await (await fetch(url + cursor)).json()
        assert(r.archived && !r.degraded)
        got.unshift(...r.rows)
        cursor = r.older ? `/${r.rows[0].seq}` : ''
      } while (cursor)
      assert.deepEqual(
        got.map((r) => [r.seq, digest(r.text)]),
        expected.map((r) => [r.seq, r.hash])
      )
    }
    return prefix.length
  }
  return {
    async handle(m: object) {
      assertRestartEvent(m)
      if (m.kind === 'ready') {
        if (!pages.length) {
          pages = await Promise.all([0, 1, 2].map(() => startPage(m.url)))
          ;[graph, watch, diff] = pages
          await watch.exposeFunction('recordPacket', (p: [string, number]) => packets.push(p))
          await watch.evaluate(() =>
            window.addEventListener('neko:terminal', (event) => {
              if (event instanceof CustomEvent) {
                const p = event.detail
                Reflect.get(window, 'recordPacket')([p.invocationId, p.row.seq])
              }
            })
          )
          await tab(watch, '终端')
          await watch.locator('.wc').nth(2).waitFor()
          await tab(diff, 'Diff')
          await button(diff, '跟随最新提交').click()
          timer = setInterval(() => sample().catch((e) => errors.push(e.name)), 420)
        }
        await pulse('live')
        const count = await checkPage(m)
        if (count) {
          const previous = stops.at(-1)
          assert(previous)
          for (const r of previous.rows) {
            await watch
              .locator(
                '[data-member="' +
                  r.agent_id +
                  '"] [data-call="' +
                  r.invocation_id +
                  '"][data-seq="' +
                  r.seq +
                  '"]'
              )
              .waitFor()
          }
        }
        ready.push({ at: Date.now(), phase: m.phase, restored: count })
        await sample()
        await shot(watch, `ready-${m.phase}`)
        if (m.phase) await shot(diff, `diff-${m.phase}`)
      } else if (m.kind === 'complete') {
        await pulse('live')
        await graph.locator('.lb-node[data-tone=done]').nth(4).waitFor()
        await sample()
        clearInterval(timer)
        await shot(graph, 'complete')
        await shot(watch, 'channels')
        await diff.locator('.pd-pair').first().waitFor()
        await shot(diff, 'diff-final')
        const all = journal(dir)
        assert(all.length > 0)
        for (const r of all) {
          assert.equal(
            await watch
              .locator(
                '[data-member="' +
                  r.agent_id +
                  '"] [data-call="' +
                  r.invocation_id +
                  '"][data-seq="' +
                  r.seq +
                  '"]'
              )
              .count(),
            1
          )
        }
        await button(watch, '终端历史').click()
        const chooser = watch.getByLabel('历史调用')
        const reads = []
        for (const id of new Set(all.map((r) => r.invocation_id))) {
          await chooser.selectOption(id)
          const expected = all.filter((r) => r.invocation_id === id)
          const pane = watch.locator(`.th-log[data-invocation="${id}"]`)
          await pane.locator('[data-history-seq]').first().waitFor()
          const values = await pane.locator('[data-history-seq]>span').allTextContents()
          assert.deepEqual(
            values.map(digest),
            expected.map((r) => r.hash)
          )
          reads.push({ id, count: values.length })
        }
        const choice = await chooser.inputValue()
        await shot(watch, 'history')
        await watch.reload({ waitUntil: 'domcontentloaded' })
        await watch.locator(`.th-log[data-invocation="${choice}"] [data-history-seq]`).first().waitFor()
        await shot(watch, 'reopened')
        await writeFile(
          path.join(dir, 'restart-history.json'),
          JSON.stringify({ choice, reads, total: all.length }, null, 2)
        )
      }
      await save()
    },
    async stopped(phase: number) {
      const rows = journal(dir)
      const initialStop = { phase, at: Date.now(), rows },
        stop: typeof initialStop & { detected?: number } = initialStop
      stops.push(stop)
      await pulse('retry')
      stop.detected = Date.now()
      await shot(watch, `down-${phase}`)
      await save()
    },
    async close() {
      clearInterval(timer)
      await save()
      await browser.close()
    },
    async verify() {
      assert.equal(stops.length, 2)
      assert.equal(ready.length, 3)
      assert.deepEqual(errors, [])
      assert(stops[0].rows.length > 0 && stops[1].rows.length > stops[0].rows.length)
      assert(frames.some((f) => f.v.board.members.filter((m) => m[1] === 'live').length >= 2))
      assert(frames.some((f) => f.v.compare.pairs && f.v.compare.follow === 'true'))
      assert.equal(new Set(packets.map((r) => r.join('/'))).size, packets.length)
      const report = JSON.parse(await readFile(path.join(dir, 'restart-history.json'), 'utf8'))
      assert(report.total >= stops[1].rows.length)
      console.log('PASS durable output, two restarts, browser reconnect and cold reload', report.total)
    },
    fail(e: Error) {
      errors.push(`${e.name}: ${String(e.message).slice(0, 180)}`)
      console.error('Observer', e.stack?.slice(0, 420))
    },
  }
}
