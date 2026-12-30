import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { maintenance } from '../maintenance.mts'
import { secureVault } from '../memberCenter.mts'
import { readJson, sha, writeJson } from '../profileStore.mts'
import { artifactName, parseManifest } from '../updates.mts'
import { platformTarget } from './package-files.mts'
import { inspectPackage, matrix, testCounts } from './platform-matrix.mts'

test('矩阵只声明原生支持的平台，KWallet 与 Secret Service 不降为明文', () => {
  assert.equal(matrix().filter((t) => t.native).length, 1)
  for (const t of matrix()) {
    const [platform, arch] = t.id.split('-')
    const target = platformTarget(platform, arch)
    assert.equal(target.pty, `prebuilds/${t.id}/`)
    assert.equal(target.esbuild, `@esbuild/${t.id}`)
    assert.ok(artifactName(t.id, '3.6.0').endsWith(`.${t.format}`))
  }
  assert.equal(platformTarget('win32', 'arm64').id, 'win32-arm64')
  assert.equal(artifactName('win32-arm64', '7.0.1'), 'Neko-Relay-Studio-7.0.1-win-arm64.exe')
  assert.throws(() => platformTarget('win32', 'ia32'))
  assert.throws(() => platformTarget('linux', 'ia32'))
  for (const backend of ['basic_text', 'kwallet6', 'gnome_libsecret']) {
    assert.equal(
      secureVault({ isEncryptionAvailable: () => true, getSelectedStorageBackend: () => backend }),
      backend !== 'basic_text'
    )
  }
  assert.equal(secureVault({ isEncryptionAvailable: () => false }), false)
})

test('TAP 计数保留失败、跳过和耗时，拒绝串接、截断或分母不一致的证据', () => {
  const log = '# tests 5\n# pass 4\n# fail 0\n# cancelled 0\n# skipped 1\n# todo 0\n# duration_ms 133.35\n'
  assert.deepEqual(testCounts(log), {
    tests: 5,
    pass: 4,
    fail: 0,
    cancelled: 0,
    skipped: 1,
    todo: 0,
    duration_ms: 133.35,
    passed: true,
  })
  assert.equal(testCounts(log.replace('pass 4', 'pass 3').replace('fail 0', 'fail 1')).passed, false)
  for (const invalid of [log + log, log.replace('tests 5', 'tests 4'), log.slice(0, 50), ''])
    assert.throws(() => testCounts(invalid))
})

async function fixture(t: import('node:test').TestContext, platform: string) {
  const root = await mkdtemp(path.join(tmpdir(), 'neko-matrix-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const config = {
    platform,
    mode: 'test',
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
  }
  await writeJson(path.join(root, 'preview-public.json'), config)
  const make = async (version: string) => {
    const name = artifactName(platform, version),
      file = path.join(root, name)
    await writeFile(file, version)
    const sha256 = await sha(file)
    const payload = JSON.stringify({
      platform,
      product: 'neko-relay-studio',
      version,
      mode: 'test',
      size: version.length,
      name,
      sha256,
    })
    const raw = { payload, signature: sign(null, Buffer.from(payload), privateKey).toString('base64') }
    await writeFile(`${file}.sha256`, `${sha256}  ${name}\n`)
    await writeJson(`${file}.update.json`, raw)
    await writeJson(path.join(root, 'latest.json'), raw)
    return { file, raw }
  }
  return { root, config, make }
}

test('Windows、Linux、macOS 的清单与产物绑定平台、架构、通道、名称与摘要', async (t) => {
  for (const { id } of matrix()) {
    const { root, config, make } = await fixture(t, id)
    const { file, raw } = await make('3.6.0')
    assert.equal((await inspectPackage(file, undefined, id)).publisher, 'unverified')
    const other = id === 'linux-x64' ? 'darwin-x64' : 'linux-x64'
    await assert.rejects(inspectPackage(file, undefined, other), /平台/)
    assert.throws(() => parseManifest(raw, { ...config, platform: other }), /平台/)
    assert.throws(() => parseManifest(raw, { ...config, mode: 'release' }), /通道/)
    await writeFile(file, '9.9.9')
    await assert.rejects(inspectPackage(file, undefined, id), /校验/)
    await writeFile(file, '3.6.0')
    await writeJson(path.join(root, 'latest.json'), {
      ...raw,
      payload: raw.payload.replace('3.6.0', '5.0.0'),
    })
    await assert.rejects(inspectPackage(file, undefined, id), /签名/)
    await make('3.6.1')
    await assert.rejects(inspectPackage(file, undefined, id), /不一致/)
  }
})

test('系统安装器无来源回执时手动缓存、升级、恢复旧任务并再升级，缓存篡改阻止回退', async (t) => {
  const { root, config, make } = await fixture(t, 'linux-x64')
  const old = await make('3.0.1'),
    next = await make('3.6.0')
  const profile = path.join(root, 'profile')
  let selected = old.file
  const switches: Array<{ file: string; version: string }> = []
  const boot = async (version: string) => {
    const api = maintenance({
      profile,
      version,
      config,
      origin: undefined,
      exe: undefined,
      openFolder: async () => assert.fail(),
      pick: async () => `${selected}.update.json`,
      idle: async () => {},
      confirm: async () => true,
      shutdown: async () => {},
      quit: () => {},
      relaunch: () => {},
      install: async (file, r) => {
        switches.push({ file, version: r.version })
      },
    })
    await api.beforeStart()
    await api.ready()
    t.after(() => api.close())
    return api
  }
  const api = await boot('3.0.1')
  const tasks = path.join(profile, 'data/tasks.json')
  const write = (id: string) =>
    writeJson(tasks, [
      { id, workspacePath: root, stage: 'APPROVED', timeline: [], artifacts: [], reviewChecklist: [] },
    ])
  await write('old')
  assert.match((await api.run({ action: 'package' })).message ?? '', /缓存当前版本/)
  selected = next.file
  assert.equal((await api.run({ action: 'package' })).candidate, '3.6.0')
  await api.run({ action: 'install', version: '3.6.0' })
  const newer = await boot('3.6.0')
  await write('new')
  assert.equal((await newer.run({ action: 'previous' })).candidate, '3.0.1')
  await newer.run({ action: 'install', version: '3.0.1' })
  const restored = await boot('3.0.1')
  assert.equal((await readJson(tasks))[0].id, 'old')
  assert.equal((await restored.run({ action: 'previous' })).candidate, '3.6.0')
  await restored.run({ action: 'install', version: '3.6.0' })
  const again = await boot('3.6.0')
  assert.equal((await readJson(tasks))[0].id, 'new')
  await writeFile(switches[1].file, '9.9.9')
  await assert.rejects(again.run({ action: 'previous' }), /校验/)
  assert.deepEqual(
    switches.map((x) => x.version),
    ['3.6.0', '3.0.1', '3.6.0']
  )
})
