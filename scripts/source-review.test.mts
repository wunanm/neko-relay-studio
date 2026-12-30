import assert from 'node:assert/strict'
import { test } from 'node:test'
import { risky } from './source-review.mts'

test('source review blocks private runtime material and tokens without blocking examples', () => {
  for (const name of [
    '.relay/notes.md',
    'folder/.env.local',
    'signing/key.pem',
    'data/tasks.json',
    'a/project.sqlite-wal',
    'x\\auth.json',
  ])
    assert.ok(risky(name, ''))
  assert.equal(risky('docs/.env.example', 'API_KEY='), false)
  assert.equal(risky('src/credentialParser.ts', 'export {}'), false)
  assert.ok(risky('notes.md', `-----BEGIN RSA PRIVATE KEY-----\n${'A'.repeat(64)}`))
  assert.ok(!risky('demo.test.ts', "const bad = '-----BEGIN RSA PRIVATE KEY-----'"))
  assert.ok(risky('notes.md', `ghp_${'x'.repeat(36)}`))
})
