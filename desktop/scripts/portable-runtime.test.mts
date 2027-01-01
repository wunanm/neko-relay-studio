import assert from 'node:assert/strict'
import child from 'node:child_process'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import timers, { setImmediate as nextTurn } from 'node:timers/promises'
import { maintenance } from '../maintenance.mts'
import {
  archiveRuntime,
  inspectRuntime,
  inspectStartupRuntime,
  readRuntime,
  sealRuntime,
} from '../portableRuntime.mts'
import { artifactName, updateStore } from '../updates.mts'
import { inspectPackage } from './platform-matrix.mts'
import inventory from './runtime-inventory.cts'

const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const save = (name: string, text = 'content') => {
  fs.mkdirSync(path.dirname(name), { recursive: true })
  fs.writeFileSync(name, text)
}
const get = (name: string) => fs.readFileSync(name, 'utf8')
const json = (name: string) => JSON.parse(get(name))

function fixture(t: import('node:test').TestContext, platform = 'linux-x64', extra = 0) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'neko-runtime-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const config = {
    platform,
    mode: 'test',
    runtimeFormat: 1,
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
  }
  const mac = platform.startsWith('darwin-')
  save(path.join(root, 'preview-public.json'), JSON.stringify(config))
  function make(version: string, asset: string) {
    const slot = path.join(root, version, mac ? 'Neko Relay Studio.app' : 'opt/neko-relay-studio')
    const resources = path.join(slot, mac ? 'Contents/Resources' : 'resources')
    const app = path.join(resources, 'app')
    const exe = path.join(slot, mac ? 'Contents/MacOS/Electron' : 'neko')
    const marker = path.join(resources, 'neko-runtime.json')
    const main = path.join(app, 'desktop/main.mjs')
    const stale = path.join(app, 'frontend/dist/assets', asset)
    if (mac) save(path.join(slot, 'Contents/Info.plist'))
    else save(path.join(slot, 'locales/en.pak'))
    save(exe, 'binary')
    save(main, version)
    save(path.join(app, 'package.json'), JSON.stringify({ version }))
    save(path.join(app, 'desktop/release.json'), JSON.stringify(config))
    save(stale, asset)
    for (let i = 0; i < extra; i++) save(path.join(app, `000-${i}.js`))
    const { raw, runtimeSha256 } = sealRuntime(slot, platform, version, privateKey)
    const name = artifactName(platform, version)
    const setup = path.join(root, name)
    const release = {
      product: 'neko-relay-studio',
      mode: 'test',
      version,
      platform,
      name,
      size: version.length,
      sha256: hash(version),
      runtimeSha256,
      executableSha256: hash('binary'),
    }
    const payload = JSON.stringify(release)
    const envelope = { payload, signature: sign(null, Buffer.from(payload), privateKey).toString('base64') }
    save(setup, version)
    save(`${setup}.runtime.json`, raw)
    save(`${setup}.update.json`, JSON.stringify(envelope))
    save(path.join(root, 'latest.json'), JSON.stringify(envelope))
    save(`${setup}.sha256`, `${release.sha256}  ${name}\n`)
    return { slot, resources, app, exe, marker, main, stale, version, setup, release }
  }
  return { root, config, old: make('5.9.0', 'gone.js'), next: make('6.0.0', 'new.js') }
}

function macPlatform(t: import('node:test').TestContext) {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  assert(platform)
  Object.defineProperty(process, 'platform', { value: 'darwin' })
  t.after(() => {
    Object.defineProperty(process, 'platform', platform)
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
}

test('macOS startup combines quick inventory batches and yields again after slow work', async (t) => {
  const { config, next } = fixture(t, 'darwin-arm64', 256)
  macPlatform(t)
  const turns = t.mock.method(timers, 'setImmediate')
  t.mock.method(child, 'execFile', (_cmd: string, _args: string[], _opts: object, done: () => void) => done())
  syncBuiltinESMExports()
  let ms = 0
  t.mock.method(performance, 'now', () => ms)
  const checked: string[] = []
  const batches: number[] = []
  const verify = inventory.verifyFiles
  t.mock.method(inventory, 'verifyFiles', (...args: Parameters<typeof verify>) => {
    batches.push(turns.mock.callCount())
    checked.push(...Object.keys(args[1]))
    verify(...args)
    ms += batches.length === 3 ? 20 : 1
  })
  const result = await inspectStartupRuntime(next.exe, config, next.version)
  assert.deepEqual(checked, Object.keys(result.expectedFiles))
  assert.deepEqual(batches, [1, 2, 2, 3, 3])
})

for (const failure of [
  'none',
  'signature',
  'inventory',
  'ready',
  'last batch',
  'journal denied',
  'data denied',
]) {
  test(`macOS startup waits for both concurrent checks · ${failure}`, async (t) => {
    const { root, config, next } = fixture(t, 'darwin-arm64', failure === 'last batch' ? 64 : 0)
    macPlatform(t)
    const profile = path.join(root, 'profile')
    const denied = failure === 'journal denied' ? 'maintenance/switch.json' : 'data'
    if (failure.endsWith('denied')) {
      const stat = fs.lstatSync
      t.mock.method(fs, 'lstatSync', (...args: Parameters<typeof stat>) => {
        if (args[0] === path.join(profile, denied)) throw Object.assign(Error('denied'), { code: 'EACCES' })
        return stat(...args)
      })
    }
    if (failure === 'inventory' || failure === 'last batch') save(next.main, 'tampered')
    const order: string[] = []
    const hashed = Promise.withResolvers<void>()
    const verify = inventory.verifyFiles
    t.mock.method(inventory, 'verifyFiles', (...args: Parameters<typeof verify>) => {
      order.push('inventory')
      hashed.resolve()
      return verify(...args)
    })
    let finish: (error: Error | null) => void = () => assert.fail('codesign was not started')
    t.mock.method(child, 'execFileSync', () => assert.fail('startup blocked on synchronous codesign'))
    t.mock.method(
      child,
      'execFile',
      (command: string, args: string[], options: object, callback: typeof finish) => {
        assert.equal(command, '/usr/bin/codesign')
        assert.deepEqual(args, ['--verify', '--deep', '--strict', next.slot])
        assert.deepEqual(options, { timeout: 120000 })
        order.push('codesign')
        finish = callback
      }
    )
    syncBuiltinESMExports()
    const api = maintenance({
      profile,
      version: next.version,
      config,
      exe: next.exe,
      pick: async () => undefined,
      confirm: async () => false,
      openFolder: () => assert.fail(),
      idle: async () => {},
      quit: () => {},
      shutdown: async () => {},
      relaunch: () => assert.fail(),
    })
    t.after(() => api.close())
    const ready = Promise.withResolvers<void>()
    const boot = api.beforeStart(() => {
      order.push('barrier')
      return ready.promise
    })
    const settled = boot.then(
      () => order.push('ready'),
      () => order.push('failed')
    )
    assert.deepEqual(order, ['codesign'])
    await Promise.resolve()
    assert.deepEqual(order, ['codesign'])
    await Promise.race([hashed.promise, settled])
    if (failure === 'last batch') {
      assert.deepEqual(order, ['codesign', 'inventory'])
      finish(null)
      await assert.rejects(boot, /Incomplete installation: .*desktop\/main\.mjs/)
      assert.deepEqual(order, ['codesign', 'inventory', 'inventory', 'failed'])
      return
    }
    await nextTurn()
    assert.deepEqual(order, ['codesign', 'inventory'])
    finish(failure === 'signature' ? Error('bad signature') : null)
    if (failure === 'signature' || failure === 'inventory') {
      await assert.rejects(boot, failure === 'signature' ? /bad signature/ : /Incomplete installation/)
      assert.deepEqual(order, ['codesign', 'inventory', 'failed'])
      return
    }
    await nextTurn()
    assert.deepEqual(order, ['codesign', 'inventory', 'barrier'])
    if (failure === 'ready') {
      ready.reject(Error('Chromium failed'))
      await assert.rejects(boot, /Chromium failed/)
    } else {
      ready.resolve()
      if (failure.endsWith('denied')) await assert.rejects(boot, { code: 'EACCES' })
      else await boot
    }
  })
}

test('runtime traversal inspects each file once and still rejects hard links', (t) => {
  const { next, config, root } = fixture(t)
  const stat = t.mock.method(fs, 'lstatSync')
  inspectRuntime(next.exe, config, next.version)
  assert.equal(stat.mock.calls.filter((call) => call.arguments[0] === next.main).length, 1)
  fs.linkSync(next.main, path.join(root, 'duplicate'))
  assert.throws(() => inspectRuntime(next.exe, config, next.version), /链接/)
})

for (const platform of ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64']) {
  test(`${platform} · runtime inventory is authenticated, removed assets archived without mutating the live tree`, async (t) => {
    // Verify fixture metadata here. A native bundle signature is checked only on a real macOS build.
    if (process.platform === 'darwin') {
      const original = await import('node:child_process')
      t.mock.method(original.default, 'execFileSync', (command: string, args: string[]) => {
        assert.equal(command, '/usr/bin/codesign')
        assert.deepEqual(args.slice(0, 3), ['--verify', '--deep', '--strict'])
      })
      const { syncBuiltinESMExports } = await import('node:module')
      syncBuiltinESMExports()
      t.after(() => {
        t.mock.restoreAll()
        syncBuiltinESMExports()
      })
    }
    const { root, config, old, next } = fixture(t, platform)
    const report = await inspectPackage(next.setup, undefined, platform, next.exe)
    assert.equal(report.runtimeSha256, next.release.runtimeSha256)
    assert.ok((report.installedFiles ?? 0) >= 5)
    assert.equal(
      archiveRuntime({
        exe: old.exe,
        config,
        version: old.version,
        root,
        setup: next.setup,
        release: next.release,
      }),
      1
    )
    const [archive] = fs.readdirSync(root).filter((name) => name.startsWith('Neko-retired-'))
    assert.equal(get(path.join(root, archive, path.relative(old.slot, old.stale))), 'gone.js')
    assert.equal(get(old.stale), 'gone.js')
    const check = () =>
      inspectRuntime(
        next.exe,
        config,
        next.version,
        next.release.runtimeSha256,
        next.release.executableSha256
      )
    check()
    const leftover = path.join(next.slot, path.relative(old.slot, old.stale))
    save(leftover, 'gone.js')
    assert.throws(check, /额外文件/)
    await assert.rejects(inspectPackage(next.setup, undefined, platform, next.exe), /额外文件/)
    assert.equal(get(leftover), 'gone.js')
    fs.unlinkSync(leftover)
    save(next.main, 'tampered')
    assert.throws(check, /Incomplete installation/)
    save(next.main, next.version)
    save(next.exe, 'tampered')
    assert.throws(check, /应用入口|Incomplete installation/)
    save(next.exe, 'binary')
    const raw = json(next.marker)
    save(next.marker, JSON.stringify({ ...raw, payload: raw.payload.replace(next.version, '6.0.1') }))
    assert.throws(check, /不匹配/)
    assert.throws(() => readRuntime(next.marker, config, next.version), /签名/)
    assert.throws(() => readRuntime(old.marker, config, next.version), /版本/)
  })
}

test('modified assets, foreign files, and resource junctions never become retirement inputs', (t) => {
  const { root, config, old, next } = fixture(t)
  const retire = () =>
    archiveRuntime({
      exe: old.exe,
      config,
      version: old.version,
      root,
      setup: next.setup,
      release: next.release,
    })
  save(old.stale, 'local edit')
  assert.throws(retire, /Incomplete installation/)
  assert.equal(get(old.stale), 'local edit')
  save(old.stale, 'gone.js')
  const extra = path.join(old.app, 'user.txt')
  save(extra, 'mine')
  assert.throws(retire, /额外文件/)
  assert.equal(get(extra), 'mine')
  fs.unlinkSync(extra)
  const other = path.join(root, 'user')
  save(path.join(other, 'external.js'), 'untouched')
  fs.symlinkSync(other, path.join(old.app, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.throws(retire, /链接/)
  assert.equal(get(path.join(other, 'external.js')), 'untouched')
  assert.ok(!fs.readdirSync(root).some((name) => name.startsWith('Neko-retired-')))
})

test('Unix cache rejects mismatched inventory sidecars before publishing or reusing a setup', async (t) => {
  const { root, config, old, next } = fixture(t)
  const store = updateStore({
    root: path.join(root, 'cache'),
    config,
    version: old.version,
    origin: undefined,
  })
  const target = await store.load(`${next.setup}.update.json`)
  const sidecar = `${next.setup}.runtime.json`
  save(sidecar, get(old.marker))
  await assert.rejects(store.stage(target), /不匹配/)
  assert.equal(fs.existsSync(store.location(target.release)), false)
  await assert.rejects(inspectPackage(next.setup, undefined, config.platform), /不匹配/)
  save(sidecar, get(next.marker))
  const staged = await store.stage(target)
  assert.equal(get(`${staged}.runtime.json`), get(next.marker))
  save(`${staged}.runtime.json`, 'changed')
  await assert.rejects(store.stage(target), /不匹配/)
})

test('maintenance only accepts a complete system replacement before changing task or rollback state', async (t) => {
  const { root, config, old, next } = fixture(t)
  const profile = path.join(root, 'profile')
  const state = path.join(profile, 'maintenance/settings.json')
  let launched = 0
  function start(target: { version: string; exe: string }) {
    const api = maintenance({
      profile,
      version: target.version,
      config,
      origin: undefined,
      exe: target.exe,
      pick: async () => `${next.setup}.update.json`,
      confirm: async () => true,
      openFolder: async () => assert.fail(),
      idle: async () => {},
      quit: () => {},
      shutdown: async () => {},
      relaunch: () => assert.fail(),
      install: async () => {
        launched++
      },
    })
    t.after(() => api.close())
    return api
  }
  const api = start(old)
  await api.beforeStart()
  await api.ready()
  await api.run({ action: 'package' })
  await api.run({ action: 'install', version: next.version })
  assert.equal(launched, 1)
  const prepared = json(state)
  assert.equal(prepared.pending.runtimeSha256, next.release.runtimeSha256)
  assert.ok(fs.readdirSync(path.dirname(state)).some((name) => name.startsWith('Neko-retired-')))
  save(next.main, 'bad')
  await assert.rejects(start(next).beforeStart(), /Incomplete installation/)
  assert.deepEqual(json(state), prepared)
  save(next.main, next.version)
  const complete = start(next)
  await complete.beforeStart()
  await complete.ready()
  assert.equal(json(state).pending, null)
  assert.equal(json(state).version, next.version)
})
