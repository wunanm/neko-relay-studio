import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

test('startup / importing environment checks leaves the npm dependency scanner unloaded', async () => {
  const loaded: string[] = []
  const hook = registerHooks({
    resolve(name, context, next) {
      const result = next(name, context)
      if (name === 'semver' || /\/npmChecks\.m[jt]s$/.test(result.url)) loaded.push(name)
      return result
    },
  })
  try {
    await import('./environment.mts')
    assert.equal(loaded.length, 0)
    const { checkNpm } = await import('./npmChecks.mts')
    assert.equal(typeof checkNpm, 'function')
    assert.ok(loaded.includes('semver'))
  } finally {
    hook.deregister()
  }
})
