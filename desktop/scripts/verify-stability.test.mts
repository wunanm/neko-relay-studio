import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compactRenderer } from '../startupPolicy.mts'
import { rendererVariants, threeRounds } from './verify-stability.mts'

test('Windows diagnostic controls differ from the shipped flags by exactly one switch', () => {
  const { full, longCalls, normalMemory } = rendererVariants()
  assert.equal(full, compactRenderer)
  assert.doesNotMatch(full, /--no-short-builtin-calls/)
  assert.equal(longCalls, `${full} --no-short-builtin-calls`)
  assert.match(full, /--memory-saver-mode/)
  assert.equal(normalMemory, full.replace(' --memory-saver-mode', ''))
})

test('Windows stability checks retain the first and last overrun even if the middle round passes', async () => {
  const seen: number[] = []
  const errors = await threeRounds(async (round = undefined) => {
    seen.push(round ?? 1)
    if (!round) throw Error('idleKiB 460801 > 460800')
    if (round === 3) throw Error('coldStartMs 1451 > 1450')
  })
  assert.deepEqual(seen, [1, 2, 3])
  assert.deepEqual(errors, ['round 1: idleKiB 460801 > 460800', 'round 3: coldStartMs 1451 > 1450'])
})

test('a broken probe halts the series without retrying', async () => {
  let count = 0
  await assert.rejects(
    threeRounds(async () => {
      count++
      throw Error('Crashpad 0xE9')
    }),
    /Crashpad/
  )
  assert.equal(count, 1)
  assert.deepEqual(await threeRounds(async () => true), [])
})
