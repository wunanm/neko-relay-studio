import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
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
  assert.equal(sha(inventory.join('')), '7a1276b38d42ac6c4653ebc88cfc71d9411fa2c06e5dde0b244d9782e4f87195')
})
