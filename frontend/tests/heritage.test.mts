import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { packagedSprites } from '../../desktop/scripts/runtimeFiles.mts'

const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
// Changing approved art calls for a gallery review before refreshing the fingerprint.
test('artwork / validate distributed portraits and desktop packaging allowlist', () => {
  const root = new URL('../public/sprites/', import.meta.url)
  const names = readdirSync(root).sort()
  assert.equal(names.length, 32)
  assert.deepEqual(
    [...packagedSprites].sort(),
    names.map((name) => `sprites/${name}`)
  )
  const inventory = names.map((name) => `${name}:${sha(readFileSync(new URL(name, root)))}\n`)
  assert.equal(sha(inventory.join('')), '3152115195597d6861167600a65edfec575b001f736b35bccdc9cb256c8d5d67')
})
