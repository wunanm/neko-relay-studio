import assert from 'node:assert/strict'
import { test } from 'node:test'
import { upgradeFixture } from './release-fixture.mts'

test('Windows upgrade uses the installed baseline dialog and rejects unknown or identical builds', () => {
  for (const version of ['7.0.0', '7.1.0', '7.1.1', '7.1.2']) {
    assert.deepEqual(upgradeFixture(version, '7.1.3'), { legacyDialog: false })
  }
  for (const version of ['2.6.2', '3.0.1', '3.6.0', '3.6.1', '6.4.0']) {
    assert.deepEqual(upgradeFixture(version, '7.1.3'), { legacyDialog: true })
  }
  assert.equal(upgradeFixture('7.1.0', '7.1.0'), undefined)
  assert.equal(upgradeFixture('unknown', '7.1.3'), undefined)
})
