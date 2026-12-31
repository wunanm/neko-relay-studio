import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

test('protocol / route discovery does not build unused schemas and first use caches them', async () => {
  // Count construction, not GC timing or an OS-specific RSS threshold. Forward
  // every call to the actual Zod implementation so the parsers are exercised.
  const original = JSON.stringify(import.meta.resolve('zod/v4/mini'))
  const source = `
    export * from ${original}
    import * as z from ${original}
    export const shapes = []
    const track = (create) => (shape, ...args) => {
      shapes.push(Object.keys(shape))
      return create(shape, ...args)
    }
    export const object = track(z.object)
    export const looseObject = track(z.looseObject)
    export const strictObject = track(z.strictObject)
  `
  const url = `data:text/javascript,${encodeURIComponent(source)}`
  const hook = registerHooks({
    resolve(name, context, next) {
      if (name === 'zod/v4/mini' && context.parentURL?.includes('/packages/protocol/'))
        return { shortCircuit: true, url }
      return next(name, context)
    },
  })
  try {
    const { shapes }: { shapes: string[][] } = await import(url)
    const { parseRequest, parseResponse, routeName } = await import('../../../packages/protocol/index.mts')
    const counts = () =>
      ['customPlan', 'estimatedCny', 'reviewedProjectTypes', 'amendFinal'].map(
        (field) => shapes.filter((shape) => shape.includes(field)).length
      )
    assert.equal(routeName('POST', '/api/orchestration/tasks', {}), 'create')
    assert.equal(routeName('GET', '/api/orchestration/tasks/test/ledger', undefined), 'ledger')
    parseResponse('history', { tasks: [] })
    assert.deepEqual(counts(), [0, 0, 0, 0])
    for (let i = 0; i < 2; i++) {
      assert.throws(() => parseRequest('create', { idempotencyKey: 'test' }), { code: 'INVALID_TASK' })
      assert.throws(() => parseResponse('ledger', { ledger: [{}] }), { code: 'INVALID_RESPONSE' })
      const receipt = { ledger: [], extra: 'keep' }
      assert.strictEqual(parseResponse('ledger', receipt), receipt)
      assert.deepEqual(counts(), [1, 1, 0, 0])
    }
  } finally {
    hook.deregister()
  }
})
