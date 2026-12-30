import assert from 'node:assert/strict'
import test from 'node:test'
import { errorInfo } from '../errorInfo.mts'
import { type HeaderInput, type TaskHeader, taskHeader } from './taskHeader.mts'

const limit = 16 * 1024
const task: HeaderInput = { id: 'sample', title: '', orchestration: { status: 'queued', planVersion: 1 } }
const pack = (title: string) => taskHeader({ ...task, title }, 'local', 1234)

test('task header / UTF-8 boundary preserves the full title until the serialized header reaches 16 KiB', () => {
  const room = limit - Buffer.byteLength(pack(''))
  const text = '😀'.repeat(Math.floor((room - 1) / 4))
  const title = text.padEnd(text.length + room - 1 - Buffer.byteLength(text), 'a')
  const almost = pack(title)
  assert.equal(Buffer.byteLength(almost), limit - 1)
  const full: TaskHeader = JSON.parse(almost)
  assert.equal(full.title, title)
  assert.equal(full.partial, undefined)
  assert.equal((JSON.parse(pack('😀'.repeat(2000))) as TaskHeader).partial, undefined)
  for (const size of [1, 2]) {
    const header: TaskHeader = JSON.parse(pack(title + 'b'.repeat(size)))
    assert.equal(header.partial, true)
    assert.equal(header.title, undefined)
    assert.equal(header._storage?.root, 'local')
    assert.equal(header._storage?.length, 1234)
  }
})

test('task header / oversize fallback drops title and keeps valid metadata and full code points', () => {
  const encoded = pack('🐟'.repeat(limit / 4 + 1))
  assert(Buffer.byteLength(encoded) < limit)
  const header: TaskHeader = JSON.parse(encoded)
  assert.equal(header.partial, true)
  assert.equal(header.title, undefined)
  assert.equal(header.id, task.id)
  assert.deepEqual(header._storage, { format: 2, root: 'local', length: 1234 })
  assert.equal(header.orchestration.planVersion, 1)
  assert(encoded.isWellFormed())
})

test('error normalization / retain original and do not read or write a frozen Error message', () => {
  const blank = new Error('')
  const coded = Object.freeze(Object.assign(new Error(''), { code: 'RETRY', status: 503 }))
  const throwing = Object.defineProperty(new Error(), 'message', {
    get() {
      throw new Error('unexpected read')
    },
  })
  for (const value of [blank, coded, throwing]) assert.equal(errorInfo(value), value)
  assert.equal(blank.message, '')
  assert.equal(errorInfo(coded).code, 'RETRY')
  assert.equal(errorInfo(coded).status, 503)
  assert.equal(errorInfo('plain').message, 'plain')
})
