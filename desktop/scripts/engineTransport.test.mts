import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { engineFlags, forkEngine, forkEnvironment, standaloneEngine } from '../engineTransport.mts'

const transport = JSON.stringify(new URL('../engineTransport.mts', import.meta.url).href)
const standalone = { skip: !standaloneEngine(), timeout: 20000 }

test('engine transport / host and child select the same channel by platform', () => {
  assert.equal(standaloneEngine('win32'), true)
  assert.equal(standaloneEngine('darwin'), true)
  assert.equal(standaloneEngine('linux'), false)
})

test('the Electron worker reduces idle memory without a hard heap cap', () => {
  assert.deepEqual(engineFlags, [
    '--optimize-for-size',
    '--invocation-count-for-feedback-allocation=256',
    '--gc-memory-reducer-start-delay-ms=1000',
    '--memory-reducer-delay-ms=1000',
    '--efficiency-mode',
  ])
  assert(Object.isFrozen(engineFlags))
})

test('engine fork strips startup overrides without mutating the parent environment', () => {
  const env = {
    NEKO_HOME: 'profile',
    PATH: 'kept',
    chrome_crashpad_pipe_name: 'foreign',
    ELECTRON_RUN_AS_NODE: '0',
    electron_no_asar: '1',
    NODE_OPTIONS: '--require untrusted',
    Node_Path: 'external',
    NODE_CHANNEL_FD: '42',
    NODE_CHANNEL_SERIALIZATION_MODE: 'json',
    NODE_UNIQUE_ID: '2',
  }
  assert.deepEqual(forkEnvironment(env), { NEKO_HOME: 'profile', PATH: 'kept', ELECTRON_RUN_AS_NODE: '1' })
  assert.equal(env.ELECTRON_RUN_AS_NODE, '0')
  assert.equal(env.NODE_CHANNEL_FD, '42')
})

test(
  'engine fork preserves binary RPC, early exit listeners and shutdown idempotence',
  standalone,
  async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'neko-engine-ipc-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const entry = path.join(dir, 'engine.mjs')
    writeFileSync(
      entry,
      `
    import { engineParent } from ${transport}
    const port = engineParent()
    port.on('message', ({data}) => {
      if (data.quit) return process.exit(13)
      port.postMessage({ ...data, pid:process.pid, argv:process.execArgv })
    })
  `
    )
    const child = forkEngine(entry)
    const first = new Promise<number>((resolve) => child.once('exit', resolve))
    const second = new Promise<number>((resolve) => child.once('exit', resolve))
    t.after(() => child.kill())
    const reply = new Promise<object>((resolve) => child.on('message', resolve))
    const packet = { key: new Uint8Array([0, 255, 4]), buffer: Buffer.from('hello'), empty: undefined }
    child.postMessage(packet)
    assert.notEqual(child.pid, process.pid)
    assert.deepEqual(await Promise.race([reply, first]), {
      ...packet,
      pid: child.pid,
      argv: process.versions.electron ? [...engineFlags] : ['--optimize-for-size'],
    })
    child.postMessage({ quit: true })
    assert.deepEqual(await Promise.all([first, second]), [13, 13])
    assert.equal(await new Promise<number>((resolve) => child.once('exit', resolve)), 13)
    assert.throws(() => child.postMessage({ late: true }))
    child.kill()
  }
)

test('a preloaded engine exits on IPC disconnect even with an active event loop', standalone, async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'neko-engine-ipc-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const entry = path.join(dir, 'engine.mjs')
  writeFileSync(
    entry,
    `
    import { engineParent } from ${transport}
    engineParent()
    setTimeout(() => process.exit(17), 4000)
    process.disconnect()
  `
  )
  const child = forkEngine(entry)
  t.after(() => child.kill())
  assert.equal(await new Promise<number>((resolve) => child.once('exit', resolve)), 1)
})

test('a preloaded engine cannot outlive a lost host', standalone, (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'neko-engine-loss-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const entry = path.join(dir, 'engine.mjs')
  // Keep stdout open across both generations. On Windows the OS can terminate
  // the child with its host before JavaScript exit handlers have a chance to run.
  writeFileSync(
    entry,
    `
    import { engineParent } from ${transport}
    const port = engineParent()
    setTimeout(() => { console.log('orphan'); process.exit(17) }, 4000)
    process.stdout.write('ready', () => port.postMessage({ ready: true }))
  `
  )
  const host = path.join(dir, 'host.mjs')
  writeFileSync(
    host,
    `
    import { forkEngine } from ${transport}
    const child = forkEngine(${JSON.stringify(entry)})
    child.on('message', () => process.exit(0))
    child.once('exit', () => process.exit(2))
  `
  )
  const result = spawnSync(process.execPath, [host], { encoding: 'utf8', timeout: 12000, windowsHide: true })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'ready')
})
