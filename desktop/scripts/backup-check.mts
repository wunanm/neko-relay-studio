import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import inventory from './runtime-inventory.cjs'

const parts = ['App', 'UserData'] as const
const optional = new Set(['dock_config.json', 'Neko Relay Studio.lnk'])
const auditFiles = new Set([
  'counts.json',
  'prepared.json',
  'install.log',
  'copy-App.log',
  'copy-UserData.log',
])
const packageFile = /^maintenance\\packages\\[a-f0-9]{64}\\Neko-Relay-Studio-\d+\.\d+\.\d+-win-x64\.exe$/
const same = (left: string, right: string) => left.toLowerCase() === right.toLowerCase()

function safeName(name: string) {
  assert.ok(name && !/[. ]$|[<>:"|?*\\/\p{Cc}]/u.test(name), 'Invalid Windows path component')
  assert.ok(!/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name), 'Reserved Windows path')
}

function directory(file: string) {
  assert.ok(
    fs.lstatSync(file).isDirectory() && same(fs.realpathSync.native(file), file),
    'Unexpected directory or redirection'
  )
}

function regular(file: string, allowLinks = false) {
  const info = fs.lstatSync(file, { bigint: true })
  assert.ok(info.isFile() && (allowLinks || info.nlink === 1n), 'Expected an ordinary file')
  return [info.dev, info.ino, info.size, info.mtimeNs].join(':')
}

function verifyLocation(base: string, backup: string) {
  for (const file of [base, backup]) {
    assert.match(file, /^[a-z]:\\/i)
    const names = file.slice(3).split('\\')
    for (const name of names) safeName(name)
  }
  const parent = path.join(base, 'Backups')
  assert.equal(path.dirname(backup), parent, 'Expected a direct child of Backups')
  assert.match(path.basename(backup), /^before-v\d+\.\d+\.\d+-[a-zA-Z0-9_-]+$/)
  // native realpath resolves every ancestor; the caller need not have listing
  // rights on parent folders outside the installation.
  directory(base)
  directory(parent)
}

function checkRoot(backup: string, step: string) {
  directory(backup)
  for (const name of fs.readdirSync(backup)) {
    const file = path.join(backup, name)
    if (step !== 'preflight' && parts.some((part) => part === name)) directory(file)
    else {
      const after =
        step === 'verify' && (auditFiles.has(name) || parts.some((part) => name === `${part}-sha256.json`))
      assert.ok(optional.has(name) || after, 'Backup directory is not fresh or has unknown contents')
      regular(file)
    }
  }
}

// Walk ordinary directories only. Paths in existing manifests are *never* used
// to open files, even if an older backup's inventory has been edited.
function tree(root: string, part: string, backup: boolean) {
  const files = new Map()
  const dirs: Array<string> = []
  const base = path.join(root, part)
  function visit(relative: string) {
    const folder = path.join(base, relative)
    directory(folder)
    const seen = new Set()
    for (const name of fs.readdirSync(folder).sort()) {
      safeName(name)
      assert.ok(!seen.has(name.toLowerCase()), 'Duplicate Windows path')
      seen.add(name.toLowerCase())
      const key = path.join(relative, name)
      const file = path.join(base, key)
      if (fs.lstatSync(file).isDirectory()) {
        dirs.push(key)
        visit(key)
      } else {
        const shared = backup && part === 'UserData' && packageFile.test(key)
        files.set(key, regular(file, !!shared))
      }
    }
  }
  visit('')
  assert.ok(files.size, `Empty ${part} tree`)
  return { dirs, files }
}

function liveTrees(base: string) {
  const app = tree(base, 'App', false)
  assert.ok(app.files.has('neko.exe'), 'Missing Neko application')
  const data = tree(base, 'UserData', false)
  for (const name of ['switch.json', 'before-switch', 'staged']) {
    assert.ok(!fs.existsSync(path.join(base, 'UserData', 'maintenance', name)), 'Unfinished data switch')
  }
  const settings = path.join(base, 'UserData', 'maintenance', 'settings.json')
  if (fs.existsSync(settings)) assert.ok(!json(settings).pending, 'Pending update')
  return { App: app, UserData: data }
}

function json(file: string) {
  regular(file)
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
}

function snapshot(base: string, backup: string) {
  const live = liveTrees(base)
  const manifests = []
  for (const part of parts) {
    const original = live[part]
    const copy = tree(backup, part, true)
    assert.deepEqual(copy.dirs, original.dirs, `${part} directories differ`)
    assert.deepEqual([...copy.files.keys()], [...original.files.keys()], `${part} files differ`)
    const records = []
    for (const [name, identity] of original.files) {
      assert.notEqual(copy.files.get(name), identity, `Backup shares a live file: ${name}`)
      const sha256 = inventory.digest(path.join(base, part, name))
      assert.equal(inventory.digest(path.join(backup, part, name)), sha256, name)
      records.push({ name, sha256 })
    }
    assert.deepEqual(tree(backup, part, true), copy, `${part} backup changed during audit`)
    manifests.push({ part, records })
  }
  assert.deepEqual(liveTrees(base), live, 'Live files changed during audit')
  checkRoot(backup, 'snapshot')
  for (const { part, records } of manifests) {
    fs.writeFileSync(path.join(backup, `${part}-sha256.json`), JSON.stringify(records), { flag: 'wx' })
    console.log('Verified files', part, records.length)
  }
}

function verify(backup: string) {
  for (const part of parts) {
    const records = json(path.join(backup, `${part}-sha256.json`))
    const copy = tree(backup, part, true)
    assert.ok(Array.isArray(records) && records.length === copy.files.size, `Wrong ${part} file count`)
    const expected = new Map(records.map(({ name, sha256 }) => [name, sha256]))
    assert.equal(expected.size, records.length, 'Duplicate manifest entry')
    for (const name of copy.files.keys()) {
      assert.equal(inventory.digest(path.join(backup, part, name)), expected.get(name), name)
    }
    assert.deepEqual(tree(backup, part, true), copy, `${part} changed during audit`)
    console.log('Verified files', part, records.length)
  }
}

// Compare all files including optional audit records, Dock settings and
// shortcuts. The source tree, never the archive manifest, supplies the paths.
function compare(base: string, backup: string, trial: string) {
  const trialBase = path.dirname(path.dirname(trial))
  if (trial === path.join(base, 'retired')) {
    assert.match(path.basename(base), /^\.work-[a-f0-9]{32}$/)
    assert.equal(path.basename(path.dirname(base)), 'Archives')
  } else {
    assert.equal(path.dirname(trialBase), path.join(base, 'Backups', 'Archives'))
    assert.match(path.basename(trialBase), /^\.work-[a-f0-9]{32}$/)
    assert.equal(path.basename(trial), path.basename(backup))
    verifyLocation(trialBase, trial)
  }
  checkRoot(trial, 'verify')
  verify(trial)
  const a = Buffer.alloc(256 * 1024),
    b = Buffer.alloc(a.length)
  function visit(left: string, right: string) {
    directory(left)
    directory(right)
    const names = fs.readdirSync(left).sort()
    assert.deepEqual(fs.readdirSync(right).sort(), names, 'Directory listing mismatch')
    for (const name of names) {
      safeName(name)
      const from = path.join(left, name),
        to = path.join(right, name)
      if (fs.lstatSync(from).isDirectory()) {
        visit(from, to)
        continue
      }
      regular(from, true)
      regular(to, true)
      const first = fs.openSync(from, 'r')
      try {
        const second = fs.openSync(to, 'r')
        try {
          for (;;) {
            const count = fs.readSync(first, a)
            assert.equal(fs.readSync(second, b), count, 'Restored length mismatch')
            if (!count) break
            assert.ok(a.subarray(0, count).equals(b.subarray(0, count)), 'Restored bytes differ')
          }
        } finally {
          fs.closeSync(second)
        }
      } finally {
        fs.closeSync(first)
      }
    }
  }
  visit(backup, trial)
}
function main(args: string[]) {
  const [step, base, backup, ...rest] = args
  assert.equal(process.platform, 'win32')
  assert.ok(
    step === 'compare'
      ? rest.length === 1
      : ['preflight', 'snapshot', 'verify'].includes(step) && !rest.length
  )
  verifyLocation(base, backup)
  if (step === 'preflight') {
    liveTrees(base)
    if (!fs.existsSync(backup)) fs.mkdirSync(backup)
  }
  checkRoot(backup, step === 'compare' ? 'verify' : step)
  if (step === 'snapshot') snapshot(base, backup)
  if (step === 'compare') compare(base, backup, rest[0])
  if (step === 'verify') verify(backup)
}

main(process.argv.slice(2))
