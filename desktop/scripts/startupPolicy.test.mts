import assert from 'node:assert/strict'
import { test } from 'node:test'
import { desktopStartup } from '../startupPolicy.mts'

function harness(platform: NodeJS.Platform = 'win32', env: NodeJS.ProcessEnv = {}, customFlags = false) {
  const calls: string[] = []
  const switches: [string, string?][] = []
  const ready = Promise.withResolvers<void>()
  const startup = desktopStartup(
    {
      commandLine: {
        hasSwitch: (name: string) => name === 'js-flags' && customFlags,
        appendSwitch: (name: string, value?: string) => switches.push([name, value]),
      },
      disableHardwareAcceleration: () => calls.push('software'),
      whenReady: () => ready.promise,
    },
    platform,
    env
  )
  return { calls, ready, startup, switches }
}
test('startup / compact renderer policy respects explicit V8 flags and hardware settings', () => {
  const flags = [
    '--optimize-for-size',
    '--memory-saver-mode',
    '--invocation-count-for-feedback-allocation=256',
    '--gc-memory-reducer-start-delay-ms=1000',
    '--memory-reducer-delay-ms=1000',
  ].join(' ')
  assert.deepEqual(harness().switches, [
    ['in-process-gpu', undefined],
    ['js-flags', flags],
  ])
  assert.deepEqual(harness('win32', { NEKO_SEPARATE_GPU: '1' }).switches, [['js-flags', flags]])
  assert.deepEqual(
    harness('win32', { NEKO_VERIFY_WINDOW: 'hidden', NEKO_VERIFY_BUDGET: '1' }).switches,
    harness().switches
  )
  const accelerated = harness('win32', { NEKO_HARDWARE_ACCELERATION: '1' })
  assert.deepEqual(accelerated.calls, [])
  assert.deepEqual(accelerated.switches, [['js-flags', '--optimize-for-size']])
  assert.deepEqual(harness('win32', { NEKO_HARDWARE_ACCELERATION: '1' }, true).switches, [])
  assert.deepEqual(harness('win32', {}, true).switches, [['in-process-gpu', undefined]])
  assert.deepEqual(harness('win32', { NEKO_SEPARATE_GPU: '1' }, true).switches, [])
  assert.deepEqual(harness('linux').switches, [])
  const mac = harness('darwin')
  assert.deepEqual(mac.switches, harness().switches)
  assert.deepEqual(mac.calls, ['software'])
  assert.deepEqual(harness('darwin', {}, true).switches, [['in-process-gpu', undefined]])
  const separate = harness('darwin', { NEKO_SEPARATE_GPU: '1' })
  assert.deepEqual(separate.calls, ['software'])
  assert.deepEqual(separate.switches, [['js-flags', flags]])
  const hardware = harness('darwin', { NEKO_HARDWARE_ACCELERATION: '1' })
  assert.deepEqual(hardware.calls, [])
  assert.deepEqual(hardware.switches, accelerated.switches)
  assert.deepEqual(harness('darwin', { NEKO_VERIFY_BUDGET: '1' }).switches, mac.switches)
})
test('startup / preloads only after maintenance and waits for Electron before serving', async () => {
  const { calls, ready, startup } = harness()
  const files = Promise.withResolvers<void>()
  const run = startup
    .ready(
      () => files.promise,
      () => calls.push('preload')
    )
    .then(() => calls.push('serve'))
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(calls, ['software'])
  files.resolve()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(calls, ['software', 'preload'])
  ready.resolve()
  await run
  assert.deepEqual(calls, ['software', 'preload', 'serve'])
})
test('startup / failed maintenance prevents engine launch even with a ready window system', async () => {
  const { calls, ready, startup } = harness('win32', { NEKO_HARDWARE_ACCELERATION: '1' })
  ready.resolve()
  await assert.rejects(
    startup.ready(
      async () => {
        throw Error('restore')
      },
      () => calls.push('startup')
    ),
    /restore/
  )
  assert.deepEqual(calls, [])
})
test('startup / Linux waits for Chromium and never preloads the engine', async () => {
  const { calls, ready, startup } = harness('linux')
  const run = startup.ready(
    async () => {
      calls.push('maintenance')
    },
    () => calls.push('warm')
  )
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(calls, [])
  ready.resolve()
  await run
  assert.deepEqual(calls, ['maintenance'])
})

test('startup / macOS overlaps validation, but recovery still requires Chromium', async () => {
  const { calls, ready, startup } = harness('darwin')
  const run = startup.ready(
    async (waitForReady) => {
      calls.push('validate')
      assert.ok(waitForReady)
      await waitForReady()
      calls.push('recover')
    },
    () => calls.push('warm')
  )
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(calls, ['software', 'validate'])
  ready.resolve()
  await run
  assert.deepEqual(calls, ['software', 'validate', 'recover'])
})

test('startup / macOS aborts before recovery when Chromium fails during validation', async () => {
  const { calls, ready, startup } = harness('darwin')
  const run = startup.ready(
    async (waitForReady) => {
      calls.push('validate')
      assert.ok(waitForReady)
      await waitForReady()
      calls.push('recover')
    },
    () => calls.push('warm')
  )
  ready.reject(Error('chromium'))
  await assert.rejects(run, /chromium/)
  assert.deepEqual(calls, ['software', 'validate'])
})

test('startup / Chromium rejection during maintenance cannot leave a late preload', async () => {
  const { calls, ready, startup } = harness()
  const files = Promise.withResolvers<void>()
  const run = assert.rejects(
    startup.ready(
      () => files.promise,
      () => calls.push('preload')
    ),
    /window/
  )
  ready.reject(Error('window'))
  await new Promise((resolve) => setImmediate(resolve))
  files.resolve()
  await run
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(calls, ['software'])
})
