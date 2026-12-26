// Run with Node. Both Electron processes use a newly created profile and one
// synthetic credential, and only the second process may request a model list.
import { tcpPort } from '../../backend/src/tcpPort.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { existsSync } from 'node:fs'
import { sha } from '../profileStore.mjs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import electron from 'electron'
import { memberCenter, secureVault } from '../memberCenter.mjs'

async function probe() {
  const { app, safeStorage } = electron
  const {
    NEKO_TEST_PROFILE: dir,
    NEKO_TEST_DUMMY: key,
    NEKO_TEST_URL: base,
    NEKO_TEST_PHASE: phase,
  } = process.env
  assert(dir && base && key)
  assert.match(path.basename(dir), /^neko-vault-[a-zA-Z0-9]{6}$/)
  assert.match(base, /^http:\/\/127\.0\.0\.1:\d+\/v1$/)
  assert.match(key, /^fixture-[a-f0-9]{48}$/)
  app.setPath('userData', dir)
  app.on('window-all-closed', () => {})
  app.setName('Neko Vault Test')
  await app.whenReady()
  const storage = process.platform === 'linux' ? safeStorage.getSelectedStorageBackend() : process.platform
  const center = memberCenter(dir, safeStorage)
  let members: import('../../backend/src/orchestration/drivers/runtime.mjs').Driver[] = []
  center.bind({
    list: () => members,
    apply: ({ custom }) => {
      members = custom
    },
  })
  const input = { action: 'save', name: '离线验收', model: 'fixture', key, base }
  if (phase === 'reject') {
    assert.equal(secureVault(safeStorage), false)
    await assert.rejects(center.invoke(input), /加密不可用/)
    await assert.rejects(stat(center.file), { code: 'ENOENT' })
    console.log('PASS', storage, 'refused saving without a secure key store')
    return
  }
  assert.equal(secureVault(safeStorage), true, `Secure store unavailable on ${storage}`)
  if (phase === 'save') {
    const result = await center.invoke(input)
    assert.ok(result && 'members' in result)
    assert.equal(result.members[0].hasKey, true)
    assert.equal(JSON.stringify(result).includes(key), false)
    const saved = await readFile(center.file, 'utf8')
    assert.equal(saved.includes(key), false)
    assert.equal(Buffer.from(JSON.parse(saved).profiles[0].secret, 'base64').includes(key), false)
    if (process.platform !== 'win32') assert.equal((await stat(center.file)).mode & 0o077, 0)
    console.log('PASS', storage, 'encrypted fixture on disk')
  } else {
    assert.equal(phase, 'reopen')
    assert.equal(members.length, 1)
    const result = await center.invoke({ action: 'test', id: members[0].agentId })
    assert.ok(result && 'members' in result)
    assert.equal(result.members[0].status, 'available')
    assert.equal(JSON.stringify(result).includes(key), false)
    console.log('PASS', storage, 'cold start and authenticated catalog only')
  }
}

async function check(reject: boolean) {
  // An Electron tree that already contains the product launches its bundled
  // application instead of this test script. Require a clean matching runtime.
  assert.equal(typeof electron, 'string')
  const exe = process.env.NEKO_VAULT_RUNTIME || String(electron)
  if (exe !== String(electron)) assert.equal(await sha(exe), await sha(String(electron)))
  const resources = path.resolve(
    path.dirname(exe),
    process.platform === 'darwin' ? '../Resources' : 'resources'
  )
  for (const name of ['app', 'app.asar'])
    assert.ok(
      !existsSync(path.join(resources, name)),
      'Use an unpacked Electron runtime without a bundled app (NEKO_VAULT_RUNTIME).'
    )
  const root = await realpath(tmpdir())
  const dir = await mkdtemp(path.join(root, 'neko-vault-'))
  const key = `fixture-${randomBytes(24).toString('hex')}`
  let calls = 0
  const server = createServer((req, res) => {
    calls++
    if (req.method !== 'GET' || req.url !== '/v1/models' || req.headers.authorization !== `Bearer ${key}`)
      return res.writeHead(403).end()
    res
      .writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ data: [{ id: 'fixture' }] }))
  })
  try {
    await once(server.listen(0, '127.0.0.1'), 'listening')
    for (const phase of reject ? ['reject'] : ['save', 'reopen']) {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        NEKO_TEST_PROFILE: dir,
        NEKO_TEST_PHASE: phase,
        NEKO_TEST_DUMMY: key,
        NEKO_TEST_URL: `http://127.0.0.1:${tcpPort(server)}/v1`,
      }
      delete env.ELECTRON_RUN_AS_NODE
      const flags =
        process.platform === 'linux' ? [`--password-store=${reject ? 'basic' : 'gnome-libsecret'}`] : []
      const child = spawn(exe, [...flags, `--user-data-dir=${dir}`, import.meta.filename], {
        env,
        windowsHide: true,
        stdio: 'inherit',
        timeout: 30000,
      })
      const [status, signal] = await once(child, 'close')
      assert.equal(signal, null)
      const receipt = await readFile(path.join(dir, `${phase}.receipt`), 'utf8').catch(() => 'no receipt')
      console.log('Vault', process.platform, phase, receipt)
      assert.equal(receipt, 'done')
      assert.equal(status, 0)
      assert.equal(calls, phase === 'reopen' ? 1 : 0)
    }
  } finally {
    server.close()
    assert.equal(await realpath(dir), dir)
    assert.equal(path.dirname(dir), root)
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  }
}

if (process.versions.electron) {
  assert(process.env.NEKO_TEST_PROFILE)
  const receipt = path.join(process.env.NEKO_TEST_PROFILE, `${process.env.NEKO_TEST_PHASE}.receipt`)
  probe()
    .then(() => writeFile(receipt, 'done', { flag: 'wx' }))
    .then(
      () => electron.app.exit(0),
      async (error) => {
        console.error(error.message)
        await writeFile(
          receipt,
          'failed ' +
            (error.code ?? 'error') +
            ' at ' +
            error.stack.split('\n').find((line: string) => line.includes('verify-vault.mjs:')),
          { flag: 'wx' }
        )
        electron.app.exit(1)
      }
    )
} else {
  await check(false)
  if (process.platform === 'linux') await check(true)
}
