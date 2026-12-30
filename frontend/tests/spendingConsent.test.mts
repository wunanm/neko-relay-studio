import assert from 'node:assert/strict'
import { test } from 'node:test'
import { reserveConsent, spendingConsent } from '../src/channels/spendingConsent.ts'

test('spending / reserve ceilings even without receipts and never silently renew', () => {
  const first = spendingConsent('room1', 5)
  const second = reserveConsent(first, 'room1', 2)
  const third = reserveConsent(second, 'room1', 2)
  assert.equal(first.remaining, 5)
  assert.equal(third?.remaining, 1)
  assert.equal(reserveConsent(third, 'room1', 2), undefined)
  assert.equal(reserveConsent(first, 'room2', 2), undefined)
  for (const n of [0, -1, NaN, 0.1, Infinity]) assert.equal(reserveConsent(first, 'room1', n), undefined)
  assert.throws(() => spendingConsent('', 5))
  assert.throws(() => spendingConsent('room1', 500))
})
test('spending / local midnight, clock rollback and explicit revocation', () => {
  const now = new Date(2026, 11, 31, 23, 59, 59, 990).getTime()
  const grant = spendingConsent('one', 10, now)
  assert.equal(reserveConsent(grant, 'one', 2, now + 9)?.remaining, 8)
  assert.equal(reserveConsent(grant, 'one', 2, now + 10), undefined)
  assert.equal(reserveConsent(grant, 'one', 2, now - 1), undefined)
  assert.equal(reserveConsent(undefined, 'one', 2, now), undefined)
})
