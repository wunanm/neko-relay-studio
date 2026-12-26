import { terminalPosition } from '../terminalPosition.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { verificationRoot } from '../../backend/scripts/verification-temp.mjs'
import path from 'node:path'

test('terminal bookmark / serialized updates, isolation, no PTY content, clearing', async (t) => {
  const profile = await mkdtemp(path.join(verificationRoot, 'bookmark-'))
  t.after(() => rm(profile, { recursive: true, force: true, maxRetries: 3 }))
  const save = terminalPosition(profile)
  assert.equal(await save(), undefined)
  const task = `core-${randomUUID()}`,
    call = randomUUID()
  await Promise.all(
    ['', 'latest', randomUUID(), call].map((id) => save({ task, call: id, text: 'must not persist' }))
  )
  assert.deepEqual(await terminalPosition(profile)(), { task, call })
  assert.deepEqual(JSON.parse(await readFile(path.join(profile, 'terminal-position.json'), 'utf8')), {
    task,
    call,
  })
  assert.equal(await terminalPosition(`${profile}-other`)(), undefined)
  await save(null)
  assert.equal(await terminalPosition(profile)(), null)
})

test('terminal bookmark / malformed file, rejected input and recovery', async (t) => {
  const profile = await mkdtemp(path.join(verificationRoot, 'bookmark-'))
  t.after(() => rm(profile, { recursive: true, force: true, maxRetries: 3 }))
  await writeFile(path.join(profile, 'terminal-position.json'), '{')
  const save = terminalPosition(profile)
  assert.equal(await save(), undefined)
  const task = `core-${randomUUID()}`
  for (const value of [{ task, call: 'path/../' }, { task: 'shell', call: '' }, { task, call: [] }, false])
    assert.throws(() => save(value))
  await save({ task, call: 'latest' })
  assert.deepEqual(await save(), { task, call: 'latest' })
})
