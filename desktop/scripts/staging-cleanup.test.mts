import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import {
  copyFile,
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createStage, registerLegacyStage, retireStage, sweepStages } from './staging-cleanup.mjs'

async function fixture(t: import('node:test').TestContext) {
  const desktop = await mkdtemp(path.join(tmpdir(), 'neko-stage-'))
  t.after(() => rm(desktop, { recursive: true, force: true, maxRetries: 3 }))
  const dist = path.join(desktop, 'node_modules/electron/dist')
  await mkdir(dist, { recursive: true })
  const stage = await createStage(desktop)
  const name = path.basename(stage.dir)
  const first = path.join(stage.dir, 'ffmpeg.dll')
  const last = path.join(stage.dir, 'vulkan-1.dll')
  for (const file of [first, last]) {
    await writeFile(path.join(dist, path.basename(file)), path.basename(file))
    await writeFile(file, path.basename(file))
  }
  const ticket = path.join(desktop, 'build', `.neko-retire-${name}.json`)
  const register = () => registerLegacyStage(desktop, name)
  return { desktop, stage, name, first, last, ticket, register }
}

test('only registered DLLs are recovered, including a partially cleared stage', async (t) => {
  const { desktop, first, stage, register } = await fixture(t)
  const concurrent = await createStage(desktop)
  const other = path.join(concurrent.dir, 'ffmpeg.dll')
  await copyFile(first, other)
  await register()
  await assert.rejects(register(), { code: 'EEXIST' })
  await unlink(first)
  assert.deepEqual(await sweepStages(desktop), [])
  await assert.rejects(readdir(stage.dir), { code: 'ENOENT' })
  assert.equal(await readFile(other, 'utf8'), 'ffmpeg.dll')
  assert.equal(await retireStage(desktop, concurrent), true)
})

test('an unknown sibling, changed bytes or a hard link blocks the entire sweep', async (t) => {
  const { desktop, first, last, stage, register, name } = await fixture(t)
  await register()
  const extra = path.join(stage.dir, 'notes.md')
  await writeFile(extra, 'user')
  assert.deepEqual(await sweepStages(desktop), [name])
  await unlink(extra)
  await writeFile(last, 'new content')
  assert.deepEqual(await sweepStages(desktop), [name])
  await writeFile(last, 'vulkan-1.dll')
  await link(last, path.join(desktop, 'other'))
  assert.deepEqual(await sweepStages(desktop), [name])
  assert.equal(await readFile(first, 'utf8'), 'ffmpeg.dll')
})

test('replacing a file or the directory with the same bytes invalidates its identity', async (t) => {
  const { desktop, last, stage, register, name } = await fixture(t)
  await register()
  const saved = path.join(desktop, 'saved')
  await rename(last, saved)
  await copyFile(saved, last)
  assert.deepEqual(await sweepStages(desktop), [name])
  await rename(stage.dir, path.join(desktop, 'old'))
  await mkdir(stage.dir)
  await writeFile(last, 'vulkan-1.dll')
  await assert.rejects(retireStage(desktop, stage))
  assert.deepEqual(await sweepStages(desktop), [name])
  assert.equal(await readFile(last, 'utf8'), 'vulkan-1.dll')
})

test('legacy registration rejects ambiguous paths, links and DLLs unlike Electron', async (t) => {
  const { desktop, stage, first, last, register, name } = await fixture(t)
  await assert.rejects(registerLegacyStage(desktop, `../${name}`))
  await writeFile(last, 'modified')
  await assert.rejects(register())
  await unlink(last)
  await link(first, last)
  await assert.rejects(register())
  await unlink(last)
  await rename(stage.dir, path.join(desktop, 'saved'))
  await symlink(path.join(desktop, 'saved'), stage.dir, 'junction')
  await assert.rejects(register())
  await assert.rejects(retireStage(desktop, stage))
  assert.equal(await readFile(first, 'utf8'), 'ffmpeg.dll')
})

test('a malformed ticket cannot supply paths, block other jobs or authorize removal', async (t) => {
  const { desktop, first, ticket, name, register } = await fixture(t)
  await register()
  const valid = JSON.parse(await readFile(ticket, 'utf8'))
  await writeFile(ticket, JSON.stringify({ ...valid, name: `../${name}` }))
  assert.deepEqual(await sweepStages(desktop), [name])
  await writeFile(ticket, '{')
  assert.deepEqual(await sweepStages(desktop), [name])
  assert.equal(await readFile(first, 'utf8'), 'ffmpeg.dll')
})
