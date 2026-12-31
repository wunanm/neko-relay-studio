import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { backupPackages } from './backup-packages.mts'

const hash = (s: string | Buffer) => createHash('sha256').update(s).digest('hex')
function put(file: string, data: string | Buffer) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, data)
}
const name = 'before-v5.9.0-20261224-0945'
const exe = 'Neko-Relay-Studio-5.9.0-win-x64.exe'
const contents = 'verified package'
const installer = path.join('UserData', 'maintenance', 'packages', hash(contents), exe)
const command = (base: string, ...args: string[]) =>
  spawnSync(
    'pwsh.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-File',
      path.join(import.meta.dirname, 'backup-rotation.ps1'),
      '-Base',
      base,
      ...args,
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 120000 }
  )
function fixture(t: import('node:test').TestContext, suffix = '') {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), `neko rotate 轮转-${suffix}`)))
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 4 }))
  const root = path.join(base, 'Backups')
  const old = path.join(root, name)
  const archive = path.join(root, 'Archives', name)
  const make = (label: string) => {
    const folder = path.join(root, label)
    for (const part of ['App', 'UserData']) {
      const files: Array<[string, string | Buffer]> =
        part === 'App'
          ? [
              ['neko.exe', 'app'],
              ['plugins/.hidden', 'hidden'],
            ]
          : [['projects/资料.bin', Buffer.from([0, 255, 64])]]
      if (folder === old && part === 'UserData') {
        const rel = path.relative('UserData', installer)
        files.push(
          [rel, contents],
          [
            `${rel}.update.json`,
            JSON.stringify({
              payload: JSON.stringify({
                name: exe,
                version: '5.9.0',
                product: 'neko-relay-studio',
                platform: 'win32-x64',
                size: contents.length,
                sha256: hash(contents),
              }),
            }),
          ]
        )
      }
      const index = files.map(([key, data]) => {
        const filename = path.normalize(key)
        put(path.join(folder, part, filename), data)
        return { name: filename, sha256: hash(data) }
      })
      put(path.join(folder, `${part}-sha256.json`), JSON.stringify(index))
    }
    fs.mkdirSync(path.join(folder, 'UserData', 'empty'))
    put(path.join(folder, 'dock_config.json'), 'dock')
    return folder
  }
  make(name)
  const latest = make('before-v6.0.7-20261226-123000')
  return { base, root, old, archive, make, latest }
}

if (process.platform === 'win32') {
  test('rotation / preserves installer hard links beyond MAX_PATH through archive and restore', (t) => {
    const { base, old, archive, latest } = fixture(t, '长路径-'.repeat(24))
    const source = path.join(old, installer)
    const saved = path.join(archive, installer)
    assert.ok(source.length > 260 && saved.length > 260)
    const original = fs.statSync(source, { bigint: true }).ino
    const rotated = command(base, '-Latest', latest, '-MaxBackups', '1')
    assert.equal(rotated.status, 0, rotated.stdout + rotated.stderr)
    assert.ok(!fs.existsSync(old), rotated.stdout + rotated.stderr)
    assert.equal(fs.statSync(saved, { bigint: true }).ino, original)
    const restored = command(base, '-Restore', name)
    assert.equal(restored.status, 0, restored.stdout + restored.stderr)
    assert.equal(fs.statSync(source, { bigint: true }).ino, original)
    assert.equal(fs.statSync(saved, { bigint: true }).ino, original)
    assert.equal(fs.readFileSync(source, 'utf8'), contents)
  })
  test('rotation / keeps verified versions, archives older snapshots, restores bytes and shares only installer', async (t) => {
    const { base, old, archive, latest, make } = fixture(t)
    const frozen = make('before-v5.8.9-20261222-1130')
    const retained = make('before-v6.0.1-20261225-1424')
    const damaged = make('before-v6.0.2-20261225-1444')
    put(path.join(damaged, 'App', 'neko.exe'), 'tampered')
    const inode = (file: string) => fs.statSync(file, { bigint: true }).ino
    const original = inode(path.join(old, installer))
    const result = command(base, '-Latest', latest, '-MaxBackups', '2')
    assert.equal(result.status, 0, result.stderr)
    assert(!fs.existsSync(old), result.stdout + result.stderr)
    assert.equal(inode(path.join(archive, installer)), original)
    for (const file of [frozen, retained, latest, damaged]) assert(fs.existsSync(file))
    const next = path.join(base, 'Backups', 'before-v6.0.8-20261226-1300')
    fs.mkdirSync(next)
    put(path.join(base, installer), contents)
    put(
      `${path.join(base, installer)}.update.json`,
      fs.readFileSync(`${path.join(archive, installer)}.update.json`)
    )
    const counts = await backupPackages(base, next)
    assert.equal(counts.linked, 1)
    assert.equal(inode(path.join(next, installer)), original)
    assert.notEqual(inode(path.join(base, installer)), original)
    const restored = command(base, '-Restore', name)
    assert.equal(restored.status, 0, restored.stderr)
    assert.equal(inode(path.join(old, installer)), original)
    assert(fs.statSync(path.join(old, 'UserData', 'empty')).isDirectory())
    assert.equal(fs.readFileSync(path.join(old, 'App', 'plugins', '.hidden'), 'utf8'), 'hidden')
    assert.equal(fs.readFileSync(path.join(old, 'dock_config.json'), 'utf8'), 'dock')
    assert.deepEqual(
      fs.readFileSync(path.join(old, 'UserData', 'projects', '资料.bin')),
      Buffer.from([0, 255, 64])
    )
    assert.notEqual(command(base, '-Restore', name).status, 0)
    assert.notEqual(command(base, '-Restore', '../App').status, 0)
  })
  test('rotation / rejects corrupted ZIP and leaves original when a directory redirects', (t) => {
    const { base, root, old, archive, latest, make } = fixture(t)
    const linked = make('before-v6.0.1-20261225-1620')
    fs.symlinkSync(latest, path.join(linked, 'UserData', 'redirect'), 'junction')
    const result = command(base, '-Latest', latest, '-MaxBackups', '1')
    assert.equal(result.status, 0, result.stderr)
    assert(!fs.existsSync(old), result.stdout + result.stderr)
    assert(fs.existsSync(path.join(linked, 'UserData', 'redirect')))
    put(path.join(archive, 'snapshot.zip'), 'bad')
    assert.notEqual(command(base, '-Restore', name).status, 0)
    assert(!fs.existsSync(old))
    assert.deepEqual(fs.readdirSync(path.join(root, 'Archives')), [name])
  })
}

if (process.platform === 'win32')
  test('quota / five verified snapshots and newest archive survive, unrelated backups stay intact', (t) => {
    const { base, make, latest, archive, root } = fixture(t)
    for (let i = 0; i < 5; i++) make(`before-v6.0.1-20261225-142${i}`)
    const manual = path.join(root, 'Archives', 'personal', 'notes')
    put(manual, 'personal')
    const result = command(base, '-Latest', latest, '-MaxArchiveGiB', '0.000001')
    assert.equal(result.status, 0, result.stderr)
    assert.equal(fs.existsSync(archive), false, result.stdout)
    assert.ok(fs.existsSync(path.join(root, 'Archives', 'before-v6.0.1-20261225-1420', 'archive.json')))
    assert.equal(fs.readdirSync(root).filter((n) => n.startsWith('before-v')).length, 5)
    assert.equal(fs.readFileSync(manual, 'utf8'), 'personal')
  })
