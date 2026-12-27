import assert from 'node:assert/strict'
import { createHash, webcrypto, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Worker } from 'node:worker_threads'
import { rpcPeer } from '../enginePort.mts'
import { installMemory, memoryDir, memoryInstalled } from '../memoryAssets.mts'
import { trimPackages } from '../packageRetention.mts'
import { phoneOptions } from '../phoneTls.mts'

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
async function fixture(t: import('node:test').TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neko-maintenance-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  return root
}
test('optional model verifies both files before local CPU inference', async (t) => {
  const profile = await fixture(t)
  assert.equal(await memoryInstalled(profile), false)
  await assert.rejects(
    installMemory(profile, async () => Buffer.from('test')),
    /校验/
  )
  await installMemory(profile, (_url, _size, name) =>
    readFile(
      new URL(
        name.endsWith('.onnx')
          ? `../../backend/models/bge-small-zh-v1.5/${name}`
          : `../../backend/node_modules/onnxruntime-web/dist/${name}`,
        import.meta.url
      )
    )
  )
  assert.equal(await memoryInstalled(profile), true)
  const worker = new Worker(new URL('../../backend/src/orchestration/semanticWorker.mts', import.meta.url), {
    workerData: { folder: memoryDir(profile) },
  })
  t.after(async () => {
    await worker.terminate()
  })
  worker.postMessage(['独立本机检索'])
  const [[vector]] = await once(worker, 'message')
  assert.equal(vector.length, 512)
})
test('optional phone trust retains the issuer across sessions, rotates leaves and only exports a public certificate', async (t) => {
  const profile = await fixture(t)
  const encryption = {
    isEncryptionAvailable: () => true,
    encryptString: async (text: string) => Buffer.from(text),
    decryptString: async (bytes: Buffer) => bytes.toString(),
  }
  let publicCert = ''
  const options = () =>
    phoneOptions(profile, encryption, (cert) => {
      publicCert = cert
    })
  const { tls, exportCertificate } = options()
  assert(exportCertificate)
  await exportCertificate()
  assert.ok(!publicCert.includes('PRIVATE KEY'))
  const authority = new X509Certificate(publicCert)
  assert.ok(authority.ca)
  const a = await tls('192.168.1.10', true)
  const b = await options().tls('192.168.1.10', true)
  assert.notEqual(a.fingerprint, b.fingerprint)
  for (const issued of [a, b]) {
    const leaf = new X509Certificate(issued.cert)
    assert.ok(leaf.verify(authority.publicKey))
    assert.equal(leaf.checkIP('192.168.1.10'), '192.168.1.10')
    assert.equal(leaf.ca, false)
  }
})
test('failed phone revocation refuses stale grants on restart and supports an explicit reset', async (t) => {
  const profile = await fixture(t)
  let fail = false
  const options = () =>
    phoneOptions(
      profile,
      {
        isEncryptionAvailable: () => true,
        encryptString: async (text: string) => {
          if (fail) throw Error('simulated encryption failure')
          return Buffer.from(text)
        },
        decryptString: async (bytes: Buffer) => bytes.toString(),
      },
      () => {}
    )
  const trust = () => {
    const value = options().trusted
    assert.ok(value)
    return value
  }
  const pair = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
    'sign',
    'verify',
  ])
  const key = Buffer.from(await webcrypto.subtle.exportKey('spki', pair.publicKey)).toString('base64')
  const link = { url: 'https://127.0.0.1:52147', channels: ['a'] }
  const first = trust()
  const id = await first.remember(link, key, { chat: true, approve: false, subnetPrefix: '127.0.0.1/32' })
  assert.equal(await first.count(), 1)
  fail = true
  await assert.rejects(first.forget(id), /暂停自动重连/)
  fail = false
  await assert.rejects(first.count(), /暂停自动重连/)
  const restarted = trust()
  await assert.rejects(restarted.count(), /暂停自动重连/)
  await restarted.forget()
  assert.equal(await trust().count(), 0)
  const marker = path.join(profile, 'mobile-devices-pending.json')
  await mkdir(marker)
  await assert.rejects(restarted.forget(), /暂停自动重连/)
  await assert.rejects(restarted.count(), /暂停自动重连/)
  await rm(marker, { recursive: true })
  await writeFile(path.join(profile, 'mobile-devices.json'), '{damaged')
  const damaged = trust()
  await assert.rejects(damaged.count(), /暂停自动重连/)
  await damaged.forget()
  assert.equal(await trust().count(), 0)
})
test('private engine channel propagates cancellation, rejects unregistered calls and disconnects cleanly', async () => {
  let server: ReturnType<typeof rpcPeer>,
    stopped = false
  const client = rpcPeer((event) => void server.receive(structuredClone(event)), {})
  server = rpcPeer((event) => void client.receive(structuredClone(event)), {
    echo: async ([value]) => value,
    hold: async (_, signal) =>
      new Promise((resolve) =>
        signal.addEventListener('abort', () => {
          stopped = true
          resolve(false)
        })
      ),
  })
  assert.deepEqual(await client.call('echo', [{ a: 1 }]), { a: 1 })
  await assert.rejects(client.call('constructor'))
  const controller = new AbortController()
  const job = client.call('hold', [], controller.signal)
  controller.abort()
  await assert.rejects(job)
  assert.equal(stopped, true)
  const paused = client.call('hold')
  client.close()
  await assert.rejects(paused)
  server.close()
})
test('cache GC only removes verified superseded installers and never touches pending, malformed or staged entries', async (t) => {
  const root = await fixture(t),
    cache = path.join(root, 'packages')
  const load = async (file: string) => ({ release: JSON.parse(await readFile(file, 'utf8')) })
  async function seed(version: string) {
    const bytes = Buffer.from(version),
      sha256 = hash(bytes)
    const name = `Neko-Relay-Studio-${version}-win-x64.exe`
    const release = { version, name, sha256, size: bytes.length }
    const file = path.join(cache, sha256, name)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, bytes)
    const source = `${file}.update.json`
    await writeFile(source, JSON.stringify(release))
    return { source, release, file, version }
  }
  const old = await seed('1.0.0'),
    prior = await seed('2.0.0'),
    live = await seed('3.0.0'),
    candidate = await seed('4.0.0'),
    invalid = await seed('0.0.1')
  await copyFile(live.file, invalid.file)
  const state = { installed: live.release.sha256, version: live.version, previous: prior }
  assert.equal((await trimPackages(root, { ...state, pending: {} }, load, candidate)).count, 0)
  assert.equal((await trimPackages(root, state, load, candidate)).count, 1)
  assert.equal((await readdir(cache)).length, 4)
  assert.ok(!(await readdir(cache)).includes(old.release.sha256))
  assert.equal((await trimPackages(root, state, load, candidate)).count, 0)
})
