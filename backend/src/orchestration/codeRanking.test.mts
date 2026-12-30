import assert from 'node:assert/strict'
import { test } from 'node:test'

test('ranking starts the Chinese segmenter on demand and caches only a successful construction', async (t) => {
  const original = Intl.Segmenter
  let attempts = 0
  let failNext = false
  const probe = new Proxy(original, {
    construct(target, args) {
      attempts++
      if (failNext) {
        failNext = false
        throw Error('segmenter unavailable')
      }
      return Reflect.construct(target, args)
    },
  })
  t.after(() => {
    Reflect.set(Intl, 'Segmenter', original)
  })
  Reflect.set(Intl, 'Segmenter', probe)
  const { makeIndex, queryTerms } = await import('./codeRanking.mts')
  makeIndex(['src/UserLogin.tsx'])
  assert.ok(queryTerms('displayName').has('display'))
  assert.equal(attempts, 0)
  failNext = true
  assert.throws(() => queryTerms('登录按钮'), /segmenter unavailable/)
  const terms = queryTerms('登录按钮')
  assert.ok(terms.has('登录') && terms.has('按钮') && terms.has('button'))
  makeIndex(['src/验证页面.tsx'])
  assert.equal(attempts, 2)
})
