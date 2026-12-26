import { test } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/channels/replyBuffer.ts', import.meta.url))],
  write: false,
  bundle: true,
  platform: 'node',
  format: 'esm',
})
const { createReplyBuffer, sameProgress } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
)
test('only a changed call wakes its token subscribers, metadata is still propagated', () => {
  const feed = createReplyBuffer(),
    trace: Array<unknown> = []
  const unsubscribe = feed.subscribe('a', () => trace.push(feed.read('a')))
  feed.subscribe('b', () => trace.push(feed.read('b')))
  const before = [
    { key: 'a', partial: 'one' },
    { key: 'b', partial: 'two' },
  ]
  const after = [{ key: 'a', partial: 'one more' }, before[1]]
  feed.update(before)
  feed.update(after)
  assert.deepEqual(trace, ['one', 'two', 'one more'])
  assert.equal(sameProgress(before, after), true)
  assert.equal(sameProgress(before, [{ ...after[0], phase: 'stopping' }, before[1]]), false)
  assert.equal(sameProgress([], after), false)
  unsubscribe()
  feed.update([])
  assert.deepEqual(trace, ['one', 'two', 'one more', ''])
})
