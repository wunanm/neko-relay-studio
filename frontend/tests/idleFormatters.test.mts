import assert from 'node:assert/strict'
import { type TestContext, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

function observe(t: TestContext, key: 'DateTimeFormat' | 'NumberFormat') {
  const original = Intl[key]
  const counts = { attempts: 0, failNext: false }
  const probe = new Proxy(original, {
    construct(target, args) {
      counts.attempts++
      if (counts.failNext) {
        counts.failNext = false
        throw Error('formatter unavailable')
      }
      return Reflect.construct(target, args)
    },
  })
  t.after(() => {
    Reflect.set(Intl, key, original)
  })
  Reflect.set(Intl, key, probe)
  return counts
}

test('an empty inbox loads no date or price formatters and retries failed first use', async (t) => {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL('../src/channels/', import.meta.url)),
      loader: 'tsx',
      contents: `
        import { renderToStaticMarkup } from 'react-dom/server.browser'
        import { MessageBubble } from './MessageBubble'
        export { receiptCost, recentCost } from './receiptCost'
        const chat = { person: () => undefined, name: id => id }
        export const show = at => renderToStaticMarkup(
          <MessageBubble chat={chat} message={{ id: 'm', sender: 'user', kind: 'notice', text: 'hi', at }} />
        )
      `,
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'esm',
    jsx: 'automatic',
    loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
  })
  const at = '2026-12-12T08:23:00.000Z'
  const expected = new Intl.DateTimeFormat('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(at))
  const dates = observe(t, 'DateTimeFormat')
  const prices = observe(t, 'NumberFormat')
  const { show, receiptCost, recentCost } = await import(
    `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
  )
  assert.equal(recentCost([]), '')
  assert.equal(receiptCost({ phase: 'usage_recorded', quota: true }), '额度消耗')
  assert.deepEqual([dates.attempts, prices.attempts], [0, 0])
  dates.failNext = true
  assert.throws(() => show(at), /formatter unavailable/)
  assert.ok(show(at).includes(`<time>${expected}</time>`))
  show(at)
  assert.deepEqual([dates.attempts, prices.attempts], [2, 0])
  prices.failNext = true
  const charge = { phase: 'usage_recorded', billed: 1234567 }
  assert.throws(() => receiptCost(charge), /formatter unavailable/)
  assert.equal(receiptCost(charge), '已核定 ¥1.234567')
  assert.match(recentCost([charge]), /¥1\.234567/)
  assert.equal(prices.attempts, 2)
})
