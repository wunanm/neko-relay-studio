import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { maintenance } from '../maintenance.mts'
import { exists, profileStore, readJson, sha, writeJson } from '../profileStore.mts'
import { feedAddress, parseManifest, publishPackage, redirectAddress, updateStore } from '../updates.mts'

async function temp(t: import('node:test').TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neko-version-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  return root
}
const legacy = (id: string) => [
  { id, workspacePath: 'D:/test', stage: 'APPROVED', timeline: [], artifacts: [], reviewChecklist: [] },
]

test('任务库恢复、切换中断与失败回退都保留本机原生目录，外部副本不导入', async (t) => {
  const root = await temp(t),
    profile = path.join(root, 'profile'),
    source = path.join(root, 'source')
  const store = profileStore(profile, '3.0.0')
  const native = path.join(store.live, 'native'),
    record = path.join(native, 'base', 'marker.json')
  await writeJson(record, { local: true })
  await writeJson(path.join(source, 'native', 'base', 'marker.json'), { local: false })
  await writeJson(path.join(source, 'tasks.json'), legacy('external'))
  const live = path.join(store.live, 'tasks.json')
  await writeJson(live, legacy('original'))
  const incoming = await store.importData(source)
  assert.equal(await exists(path.join(store.root, 'backups', incoming.id, 'data', 'native')), false)
  for (const phase of ['switching', 'booting', 'cancelled']) {
    await store.swap(incoming.id)
    assert.equal((await readJson(live))[0].id, 'external')
    assert.deepEqual(await readJson(record), { local: true })
    if (phase === 'switching') {
      const journal = path.join(store.root, 'switch.json')
      await writeJson(journal, { ...(await readJson(journal)), phase })
    }
    if (phase === 'booting') assert.ok(await store.recover())
    assert.equal(await store.recover(phase === 'cancelled'), false)
    assert.equal((await readJson(live))[0].id, 'original')
    assert.deepEqual(await readJson(record), { local: true })
  }
  await store.swap(incoming.id)
  assert.ok(await store.recover())
  await store.finish()
  assert.equal((await readJson(live))[0].id, 'external')
  assert.deepEqual(await readJson(record), { local: true })
  const alt = profileStore(path.join(root, 'other'), '3.0.0')
  await mkdir(alt.live, { recursive: true })
  await symlink(native, path.join(alt.live, 'native'), process.platform === 'win32' ? 'junction' : 'dir')
  const blank = await alt.save()
  await assert.rejects(alt.swap(blank.id), /链接/)
  assert.deepEqual(await readJson(record), { local: true })
})

test('超长历史任务可备份和读取，任务对象损坏时不得生成新备份', async (t) => {
  const store = profileStore(await temp(t), '6.4.0')
  await mkdir(store.live, { recursive: true })
  const db = new DatabaseSync(path.join(store.live, 'orchestration.sqlite'))
  const { installTaskStorage, migrateTaskStorage, packTask } = await import(
    '../../backend/src/orchestration/taskStorage.mts'
  )
  try {
    db.exec(`PRAGMA journal_mode=WAL;
        CREATE TABLE core_tasks(id TEXT PRIMARY KEY,body TEXT NOT NULL);
        CREATE TABLE core_commands(scope TEXT PRIMARY KEY,response TEXT NOT NULL)`)
    installTaskStorage(db)
    migrateTaskStorage(db)
    db.exec('BEGIN IMMEDIATE')
    const body = packTask(db, {
      id: 'old',
      workspacePath: 'project',
      title: '旧标题'.repeat(5000),
      orchestration: {
        status: 'completed',
        events: [],
        invocations: [],
        documents: { file: 'x'.repeat(512) },
      },
    })
    db.prepare("INSERT INTO core_tasks VALUES('old',?)").run(body)
    db.exec('COMMIT')
    assert.ok(Buffer.byteLength(body) < 16 * 1024)
    const valid = await store.save()
    assert.equal((await store.verify(valid.id)).tasks, 1)
    db.exec("UPDATE core_task_objects SET body='null'")
    await assert.rejects(store.save(), /摘要校验失败/)
    assert.equal((await store.list()).length, 1)
  } finally {
    db.close()
  }
})

test('旧版导入带 WAL、记忆、附件，保留本机授权，恢复启动中断和损坏备份', async (t) => {
  const root = await temp(t),
    source = path.join(root, 'source'),
    profile = path.join(root, 'profile')
  const store = profileStore(profile, '2.0.0')
  const media = path.join(source, '.relay', 'attachments', `${'f'.repeat(64)}.png`)
  await mkdir(path.dirname(media), { recursive: true })
  await writeFile(media, 'sample')
  await writeJson(path.join(source, 'tasks.json'), legacy('legacy'))
  await writeJson(path.join(source, 'tasks.json.projects.json'), [{ notes: [{ text: '数据' }] }])
  await writeJson(path.join(source, 'tasks.json.ecosystem.json'), { untrusted: true })
  await writeJson(path.join(store.live, 'tasks.json.ecosystem.json'), { local: true })
  await writeJson(path.join(store.live, 'tasks.json'), legacy('original'))
  const db = new DatabaseSync(path.join(source, 'orchestration.sqlite'))
  db.exec('PRAGMA journal_mode=WAL;CREATE TABLE core_tasks(id TEXT PRIMARY KEY,body TEXT NOT NULL)')
  db.prepare('INSERT INTO core_tasks VALUES (?,?)').run(
    'one',
    JSON.stringify({ id: 'one', workspacePath: root, orchestration: { status: 'completed' } })
  )
  const imported = await store.importData(source)
  db.close()
  assert.equal(imported.tasks, 2)
  assert.equal(imported.memory, 1)
  await store.swap(imported.id)
  assert.ok(await store.recover())
  assert.equal((await readJson(path.join(store.live, 'tasks.json')))[0].id, 'legacy')
  assert.deepEqual(await readJson(path.join(store.live, 'tasks.json.ecosystem.json')), { local: true })
  assert.equal(await readFile(path.join(store.live, path.relative(source, media)), 'utf8'), 'sample')
  // A boot interrupted before finish must restore the previous data on next startup.
  assert.equal(await store.recover(), false)
  assert.equal((await readJson(path.join(store.live, 'tasks.json')))[0].id, 'original')
  const before = await store.swap(imported.id)
  await store.recover()
  await store.finish()
  await store.swap(before.id)
  await store.recover()
  await store.finish()
  assert.equal((await readJson(path.join(store.live, 'tasks.json')))[0].id, 'original')
  await writeFile(path.join(store.root, 'backups', imported.id, 'data', 'tasks.json'), '[]')
  await assert.rejects(store.swap(imported.id), /已变化/)
  assert.ok(await exists(path.join(source, 'tasks.json')))
  await assert.rejects(store.verify('../outside'), /编号/)
})

test('自动获取签名更新，拒绝换钥和损坏文件，阻止活动任务切换，升级后回退对应数据', async (t) => {
  const root = await temp(t),
    profile = path.join(root, 'profile')
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const config = {
    mode: 'test',
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
  }
  async function make(version: string) {
    const name = `Neko-Relay-Studio-${version}-win-x64.exe`,
      file = path.join(root, name)
    await writeFile(file, version)
    const payload = JSON.stringify({
      name,
      version,
      platform: 'win32-x64',
      product: 'neko-relay-studio',
      mode: 'test',
      size: version.length,
      sha256: await sha(file),
    })
    const raw = { payload, signature: sign(null, Buffer.from(payload), privateKey).toString('base64') }
    await writeJson(`${file}.update.json`, raw)
    await writeJson(path.join(root, 'latest.json'), raw)
    return { file, raw }
  }
  const old = await make('2.0.0'),
    fresh = await make('2.1.0')
  assert.throws(
    () => parseManifest({ ...fresh.raw, payload: fresh.raw.payload.replace('2.1', '9.9') }, config),
    /签名/
  )
  const other = generateKeyPairSync('ed25519')
    .publicKey.export({ format: 'der', type: 'spki' })
    .toString('base64')
  assert.throws(() => parseManifest(fresh.raw, { ...config, publicKey: other }), /签名/)
  const updates = updateStore({ root, config, version: '2.0.0', origin: old.file })
  const next = await updates.load(path.join(root, 'latest.json'))
  await writeFile(fresh.file, 'xxxxx')
  await assert.rejects(updates.stage(next), /校验/)
  await make('2.1.0')
  const staged = await Promise.all([updates.stage(next), updates.stage(next)])
  assert.equal(staged[0], staged[1])
  assert.equal(await sha(staged[0]), next.release.sha256)
  await writeJson(`${staged[0]}.update.json`, old.raw)
  await assert.rejects(updates.stage(next), /不一致/)
  let blocked = true,
    confirmed = false
  const actions: Array<string> = []
  const makeApp = async (version: string, origin: string | undefined) => {
    const app = maintenance({
      profile,
      version,
      config,
      origin,
      exe: undefined,
      openFolder: async () => assert.fail(),
      pick: async () => root,
      confirm: async () => confirmed,
      idle: async () => {
        if (blocked) throw Error('运行中')
      },
      shutdown: async () => {
        actions.push('shutdown')
      },
      install: async (_, r) => {
        actions.push(r.version)
      },
      quit: () => actions.push('exit'),
      relaunch: () => actions.push('restart'),
    })
    await app.beforeStart()
    await app.ready()
    return app
  }
  const api = await makeApp('2.0.0', old.file)
  const data = path.join(profile, 'data', 'tasks.json')
  await writeJson(data, legacy('first'))
  await api.run({ action: 'folder' })
  await api.run({ action: 'auto', enabled: true })
  const checked = await api.run({ action: 'check' })
  assert.equal(checked.candidate, '2.1.0')
  assert.equal(checked.progress, '')
  await assert.rejects(api.run({ action: 'install', version: '2.1.0' }), /运行中/)
  blocked = false
  await api.run({ action: 'install', version: '2.1.0' })
  assert.deepEqual(actions, [])
  confirmed = true
  await api.run({ action: 'install', version: '2.1.0' })
  assert.deepEqual(actions, ['shutdown', '2.1.0', 'exit'])
  const upgraded = await makeApp('2.1.0', fresh.file)
  await writeJson(data, legacy('second'))
  const checkpoint = path.join(profile, 'data', 'native', 'base', 'marker.json')
  await writeJson(checkpoint, { preserved: true })
  assert.equal((await upgraded.run({ action: 'previous' })).candidate, '2.0.0')
  await upgraded.run({ action: 'install', version: '2.0.0' })
  // Setup was launched, then cancelled. Restart the source version before
  // trying again, with the previous task database already prepared.
  assert.equal((await readJson(data))[0].id, 'first')
  const cancelled = await makeApp('2.1.0', fresh.file)
  assert.equal((await readJson(data))[0].id, 'second')
  assert.deepEqual(await readJson(checkpoint), { preserved: true })
  assert.equal((await cancelled.run({ action: 'previous' })).candidate, '2.0.0')
  await cancelled.run({ action: 'install', version: '2.0.0' })
  const restored = await makeApp('2.0.0', old.file)
  assert.equal((await readJson(data))[0].id, 'first')
  assert.deepEqual(await readJson(checkpoint), { preserved: true })
  assert.ok((await restored.run({ action: 'status' })).backups.length >= 3)
  restored.close()
})

test('安装目录被短暂占用时只重试本地改名，遇到持久锁、磁盘故障或已有目录及时停止', async (t) => {
  const root = await temp(t),
    destination = path.join(root, 'digest'),
    waits: Array<number> = []
  const error = (code: string) => Object.assign(new Error(code), { code })
  let calls = 0
  const wait = async (ms: number) => {
    waits.push(ms)
  }
  assert.equal(
    await publishPackage(
      'tmp',
      destination,
      async (from, to) => {
        assert.deepEqual([from, to], ['tmp', destination])
        const code = ['EPERM', 'EBUSY', 'EACCES'][calls++]
        if (code) throw error(code)
      },
      wait
    ),
    true
  )
  assert.deepEqual(waits, [50, 100, 200])
  assert.equal(calls, 4)
  waits.length = 0
  await assert.rejects(
    publishPackage(
      'tmp',
      destination,
      async () => {
        throw error('EPERM')
      },
      wait
    ),
    { code: 'EPERM' }
  )
  assert.equal(waits.length, 7)
  assert.ok(waits.reduce((a, b) => a + b, 0) < 6000)
  waits.length = 0
  await assert.rejects(
    publishPackage(
      'tmp',
      destination,
      async () => {
        throw error('ENOSPC')
      },
      wait
    ),
    { code: 'ENOSPC' }
  )
  await mkdir(destination)
  assert.equal(
    await publishPackage(
      'tmp',
      destination,
      async () => {
        throw error('EPERM')
      },
      wait
    ),
    false
  )
  assert.deepEqual(waits, [])
})

test('更新限制来源和重定向，正式通道只信任本机固定的发布者', () => {
  const url = 'https://updates.example.org/latest.json'
  assert.equal(feedAddress(url), url)
  for (const host of [
    'localhost',
    '127.0.0.1',
    '[::1]',
    'site.local',
    'a.internal',
    'name@example.org',
    'example.org:8080',
  ]) {
    assert.throws(() => feedAddress(`https://${host}/latest.json`))
  }
  assert.equal(redirectAddress(url, '/latest.json'), url)
  assert.throws(() => redirectAddress(url, 'https://elsewhere.example.org/a'))
  assert.throws(() => redirectAddress(url, 'http://updates.example.org/a'))
  const gh = 'https://release-assets.githubusercontent.com/download?signature=fixture'
  assert.equal(redirectAddress('https://github.com/a/b', gh), gh)
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const config = {
    mode: 'release',
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
  }
  const payload = JSON.stringify({
    mode: 'release',
    product: 'neko-relay-studio',
    platform: 'win32-x64',
    version: '4.0.0',
    name: 'Neko-Relay-Studio-4.0.0-win-x64.exe',
    size: 1,
    sha256: '0'.repeat(64),
    publisher: 'A'.repeat(40),
  })
  const raw = { payload, signature: sign(null, Buffer.from(payload), privateKey).toString('base64') }
  assert.throws(() => parseManifest(raw, config), /发布者/)
  assert.equal(parseManifest(raw, { ...config, publisher: 'B'.repeat(40) }).publisher, 'B'.repeat(40))
})

test('Windows startup validates normal profiles before the first I/O turn and still gates on recovery', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const profile = await temp(t)
  const open = () =>
    maintenance({
      profile,
      version: '7.0.0',
      openFolder: async () => assert.fail(),
      pick: async () => false,
      confirm: async () => false,
      idle: async () => {},
      shutdown: async () => {},
      quit: () => {},
      relaunch: () => {},
    })
  const folder = path.join(profile, 'maintenance')
  for (const existing of [false, true]) {
    if (existing) await writeJson(path.join(folder, 'settings.json'), { version: '7.0.0' })
    const app = open()
    const task = app.beforeStart()
    const phase = await Promise.race([
      task.then(() => 'maintenance'),
      new Promise((resolve) => setImmediate(() => resolve('io'))),
    ])
    await task
    assert.equal(phase, 'maintenance')
    app.close()
  }
  const journal = path.join(folder, 'switch.json')
  await writeJson(journal, { phase: 'ready' })
  const recovering = open()
  await recovering.beforeStart()
  assert.equal((await readJson(journal)).phase, 'booting')
  await recovering.ready()
  assert.equal(await exists(journal), false)
  recovering.close()
  await writeFile(path.join(folder, 'settings.json'), '{')
  await assert.rejects(open().beforeStart(), SyntaxError)
})
