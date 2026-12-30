import { execFileSync } from 'node:child_process'
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import forge from 'node-forge'
import { feedAddress } from '../updates.mts'

// The offline update identity belongs to the builder, never to a Git checkout or installer.
function transform(bytes: Buffer, mode: string) {
  const script =
    "$ErrorActionPreference='Stop';$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd());" +
    '[Console]::Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::' +
    mode +
    "($bytes,$null,'CurrentUser')))"
  const result = execFileSync(
    process.env.NEKO_PWSH || 'pwsh.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
    { input: bytes.toString('base64'), encoding: 'utf8', windowsHide: true }
  )
  return Buffer.from(result, 'base64')
}
async function signingKey(test: boolean) {
  const toolsRoot = process.env.LOCALAPPDATA
  if (!toolsRoot) throw Error('Missing LOCALAPPDATA')
  const dir = path.join(toolsRoot, 'Neko Release Tools')
  await mkdir(dir, { recursive: true })
  const file = path.join(dir, test ? 'test-key.dpapi' : 'release-key.dpapi')
  if (!existsSync(file)) {
    const key = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'der' })
    await writeFile(file, transform(key, 'Protect'), { flag: 'wx', mode: 0o600 })
  }
  return createPrivateKey({ key: transform(await readFile(file), 'Unprotect'), type: 'pkcs8', format: 'der' })
}
async function sdk() {
  if (process.env.NEKO_SIGNTOOL) return process.env.NEKO_SIGNTOOL
  const sdkRoot = process.env['ProgramFiles(x86)']
  if (!sdkRoot) throw Error('Missing ProgramFiles(x86)')
  const base = path.join(sdkRoot, 'Windows Kits', '10', 'bin')
  const paths = (await readdir(base)).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
  const found = paths.map((p) => path.join(base, p, 'x64', 'signtool.exe')).find(existsSync)
  if (!found) throw Error('请安装 Windows SDK 签名工具，或指定 NEKO_SIGNTOOL。')
  return found
}
function testCertificate() {
  const { pki, md, asn1, pkcs12 } = forge
  const pair = pki.rsa.generateKeyPair(2048)
  const cert = pki.createCertificate()
  cert.publicKey = pair.publicKey
  cert.serialNumber = `01${randomBytes(15).toString('hex')}`
  cert.validity.notBefore = new Date(Date.now() - 300000)
  cert.validity.notAfter = new Date(Date.now() + 30 * 86400000)
  cert.setSubject([{ name: 'commonName', value: 'Neko Local Test - Not for Distribution' }])
  cert.setIssuer(cert.subject.attributes)
  cert.setExtensions([
    { name: 'basicConstraints', cA: false },
    { name: 'keyUsage', digitalSignature: true },
    { name: 'extKeyUsage', codeSigning: true },
  ])
  cert.sign(pair.privateKey, md.sha256.create())
  return Buffer.from(
    asn1.toDer(pkcs12.toPkcs12Asn1(pair.privateKey, cert, '', { algorithm: '3des' })).getBytes(),
    'binary'
  )
}
export async function releaseSigner() {
  const platform = `win32-${process.arch}`
  const id = process.env.NEKO_SIGN_CERT?.trim().toUpperCase()
  const test = !id
  if (test && process.env.NEKO_TEST_SIGN !== '1') {
    if (process.env.NEKO_RELEASE === '1') throw Error('正式发行必须配置 NEKO_SIGN_CERT。')
    return { mode: 'unsigned', flags: [], close: async () => {} }
  }
  if (test && process.env.NEKO_RELEASE === '1') throw Error('正式发行禁止使用测试证书。')
  if (id && !/^[A-F0-9]{40}$/.test(id)) throw Error('NEKO_SIGN_CERT 应为证书指纹。')
  const tool = await sdk()
  const key = await signingKey(test)
  const mode = test ? 'test' : 'release'
  const publicKey = createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64')
  const feed = process.env.NEKO_UPDATE_URL || ''
  if (feed) feedAddress(feed)
  let temp: string
  const args = ['sign', '/fd', 'SHA256']
  if (test) {
    temp = await mkdtemp(path.join(os.tmpdir(), 'neko-test-cert-'))
    const file = path.join(temp, 'test.pfx')
    await writeFile(file, testCertificate(), { flag: 'wx', mode: 0o600 })
    args.push('/f', file)
  } else args.push('/sha1', id, '/tr', 'http://timestamp.digicert.com', '/td', 'SHA256')
  const command = `${[tool, ...args].map((a) => (/\s/.test(a) ? `$q${a}$q` : a)).join(' ')} $f`
  const run = (...params: string[]) => execFileSync(tool, params, { windowsHide: true, stdio: 'inherit' })
  return {
    mode,
    config: { mode, publicKey, feed, platform, ...(id && { publisher: id }) },
    flags: ['/DSignRelease=1', `/Sneko=${command}`],
    sign: (file: string) => run(...args, file),
    verify(file: string) {
      if (!test) run('verify', '/pa', '/all', file)
    },
    async manifest(file: string, version: string, sha256: string, size: number) {
      const payload = JSON.stringify({
        product: 'neko-relay-studio',
        platform,
        mode,
        version,
        name: path.basename(file),
        sha256,
        size,
      })
      const signature = sign(null, Buffer.from(payload), key).toString('base64')
      const json = JSON.stringify({ payload, signature })
      await writeFile(`${file}.update.json`, json)
      await writeFile(path.join(path.dirname(file), 'latest.json'), json)
    },
    async close() {
      if (temp) await rm(temp, { recursive: true, force: true })
    },
  }
}
