// Child process for installed-version acceptance. A fresh module cache for each
// installed version keeps 2.x code out of 3.x data operations and vice versa.
import assert from 'node:assert/strict'
import path from 'node:path'
import { realpath, readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { verificationRoot } from '../../backend/scripts/verification-temp.mjs'

const [directory, operation, argument, baseline] = process.argv.slice(2)
const root = await realpath(directory)
const windows = process.platform === 'win32'
const mac = process.platform === 'darwin'
assert.equal(
  path.dirname(root),
  await realpath(windows ? verificationRoot : path.resolve(import.meta.dirname, '../build'))
)
assert.match(
  path.basename(root),
  windows ? /^win3-(?:upgrade|fresh)-[0-9a-z]{6}$/i : /^installed-[0-9a-z]{6}$/i
)
const folder = windows
  ? path.join(root, 'Neko Relay Studio')
  : mac
    ? '/Applications/Neko Relay Studio.app/Contents'
    : '/opt/neko-relay-studio'
const profile = path.join(root, windows ? 'User/AppData/Roaming/Neko Relay Studio' : 'migrated')
const app = path.join(folder, mac ? 'Resources/app' : 'resources/app')
const text = async (file: string) => (await readFile(file, 'utf8')).trim()
const { version } = JSON.parse(await text(path.join(app, 'package.json')))
const config = JSON.parse(await text(path.join(app, 'desktop/release.json')))
const { maintenance } = await import(pathToFileURL(path.join(app, 'desktop/maintenance.mjs')).href)
const { profileStore } = await import(pathToFileURL(path.join(app, 'desktop/profileStore.mjs')).href)
// An optional local, signed original is needed to exercise a pre-receipt
// version ported to Unix. Newer versions use their own verified cache.
const origin = windows ? await text(path.join(folder, 'neko-source.txt')) : baseline
if (!windows) assert.equal(config.mode, 'test')

let installer: { file: string; version: string } | undefined
let shutdown = 0,
  quit = 0,
  restart = 0,
  confirms = 0
const api = maintenance({
  profile,
  version,
  config,
  origin,
  exe: path.join(folder, 'neko.exe'),
  pick: async (type: string) => {
    assert.equal(type, 'package')
    return argument
  },
  confirm: async () => {
    confirms++
    return true
  },
  idle: async () => {},
  shutdown: async () => {
    shutdown++
  },
  relaunch: () => {
    restart++
  },
  quit: () => {
    quit++
  },
  install: async (file: string, release: import('../updates.mjs').Release) => {
    installer = { file, version: release.version }
  },
})
await api.beforeStart()
await api.ready()
let result: unknown
try {
  const store = profileStore(profile, version)
  const data = await api.run({ action: 'status' })
  if (operation === 'restore') {
    const item = data.backups.find((v: { reason: string }) => v.reason === argument)
    assert.ok(item && !item.busy)
    await api.run({ action: 'restore', id: item.id })
    assert.deepEqual([confirms, shutdown, restart, quit], [1, 1, 1, 0])
    result = { tasks: item.tasks }
  } else if (operation === 'cache') {
    const current = await api.run({ action: 'package' })
    assert.equal(current.candidate, undefined)
    assert.match(current.message, /缓存当前版本/)
    result = { version, cached: true }
  } else if (operation === 'backup') {
    const saved = await api.run({ action: 'backup' })
    const item = saved.backups.find((v: { reason: string }) => v.reason === 'manual')
    assert.ok(item && !item.busy)
    result = await store
      .verify(item.id)
      .then((v: { tasks: number; version: string }) => ({ tasks: v.tasks, version: v.version }))
  } else if (operation === 'status') {
    const backups: object[] = []
    result = { version, previous: data.previous, backups }
    for (const b of data.backups) {
      const verified = await store.verify(b.id)
      backups.push({ reason: b.reason, tasks: verified.tasks, version: verified.version })
    }
  } else {
    assert.ok(['previous', 'package'].includes(operation))
    const checked = await api.run({ action: operation })
    assert.ok(checked.candidate && checked.cached)
    assert.equal(checked.canRestore, operation === 'previous')
    await api.run({ action: 'install', version: checked.candidate })
    assert.deepEqual([confirms, shutdown, restart, quit], [1, 1, 0, 1])
    assert.ok(installer)
    assert.equal(installer.version, checked.candidate)
    const cache = path.join(profile, 'maintenance', 'packages')
    assert.equal(path.dirname(path.dirname(await realpath(installer.file))), await realpath(cache))
    result = installer
  }
  console.log(JSON.stringify(result))
} finally {
  api.close()
}
