import { generateKeyPair, randomBytes, X509Certificate } from 'node:crypto'
import { promisify } from 'node:util'

async function makeKeys() {
  return promisify(generateKeyPair)('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
}
// Each session gets a fresh leaf key. Never install trust automatically.
export async function phoneTls(ip: string, ca?: { key: string; cert: string }) {
  const { privateKey, publicKey } = await makeKeys()
  const { default: forge } = await import('node-forge')
  const cert = forge.pki.createCertificate()
  cert.publicKey = forge.pki.publicKeyFromPem(publicKey)
  cert.serialNumber = `01${randomBytes(15).toString('hex')}`
  cert.validity.notBefore = new Date(Date.now() - 60000)
  cert.validity.notAfter = new Date(Date.now() + 9 * 3600000)
  cert.setSubject([{ name: 'commonName', value: `Neko ${ip}` }])
  cert.setIssuer(ca ? forge.pki.certificateFromPem(ca.cert).subject.attributes : cert.subject.attributes)
  cert.setExtensions([
    { name: 'basicConstraints', cA: false, critical: true },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
    { name: 'extKeyUsage', serverAuth: true },
    { name: 'subjectAltName', altNames: [{ type: 7, ip }] },
  ])
  cert.sign(forge.pki.privateKeyFromPem(ca?.key ?? privateKey), forge.md.sha256.create())
  const pem = forge.pki.certificateToPem(cert)
  return { key: privateKey, cert: pem, fingerprint: new X509Certificate(pem).fingerprint256 }
}

import { unlink } from 'node:fs/promises'
import { isIPv4 } from 'node:net'
import path from 'node:path'
import { trustedPhones } from '../backend/src/orchestration/trustedPhones.mts'
import { exists, readJson, writeJson } from './profileStore.mts'

async function makeRoot() {
  const pair = await makeKeys()
  const { default: forge } = await import('node-forge')
  const cert = forge.pki.createCertificate()
  cert.publicKey = forge.pki.publicKeyFromPem(pair.publicKey)
  cert.serialNumber = `01${randomBytes(15).toString('hex')}`
  cert.validity.notBefore = new Date(Date.now() - 60000)
  cert.validity.notAfter = new Date(Date.now() + 365 * 86400000)
  cert.setSubject([{ name: 'commonName', value: `Neko LAN ${randomBytes(6).toString('hex')}` }])
  cert.setIssuer(cert.subject.attributes)
  cert.setExtensions([
    { name: 'basicConstraints', cA: true, pathLenConstraint: 0, critical: true },
    { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true },
    { name: 'extKeyUsage', serverAuth: true },
  ])
  cert.sign(forge.pki.privateKeyFromPem(pair.privateKey), forge.md.sha256.create())
  return { key: pair.privateKey, cert: forge.pki.certificateToPem(cert) }
}

import type { Vault } from './memberCenter.mts'
export function phoneOptions(
  profile: string,
  encryption: Vault,
  exportCertificate: (cert: string) => unknown
) {
  const { encryptString, decryptString } = encryption
  if (
    !encryptString ||
    !decryptString ||
    !encryption.isEncryptionAvailable() ||
    encryption.getSelectedStorageBackend?.() === 'basic_text'
  )
    return { tls: (address: string, _stable = false) => phoneTls(address) }
  const file = (key: string) => path.join(profile, `mobile-${key}.json`)
  const store = async (key: string, value: unknown) => {
    const sealed = await encryptString.call(encryption, JSON.stringify(value))
    await writeJson(file(key), { sealed: Buffer.from(sealed).toString('base64') })
  }
  const load = async (key: string) => {
    if (!(await exists(file(key)))) return
    const data = await readJson(file(key))
    const plain = await decryptString.call(encryption, Buffer.from(data.sealed, 'base64'))
    return JSON.parse(plain)
  }
  let pending: ReturnType<typeof authority> | undefined
  async function authority() {
    const saved = await load('ca')
    if (saved && Date.parse(new X509Certificate(saved.cert).validTo) > Date.now() + 86400000) return saved
    const next = await makeRoot()
    await store('ca', next)
    return next
  }
  const root = () =>
    (pending ??= authority().finally(() => {
      pending = undefined
    }))
  // An interrupted write must never make the previous grant active again.
  // Check only on demand so damaged phone data cannot block desktop startup.
  const pendingDevices = file('devices-pending')
  const trusted = trustedPhones({
    read: async () => {
      if (await exists(pendingDevices)) throw Error('手机授权更新中断，请清除授权记录后重新配对。')
      return (await load('devices')) ?? []
    },
    write: async (items: unknown) => {
      await writeJson(pendingDevices, { pending: true })
      await store('devices', items)
      await unlink(pendingDevices)
    },
  })
  return {
    trusted,
    exportCertificate: async () => exportCertificate((await root()).cert),
    tls: async (address: string, stable = false) => {
      if (!stable) return phoneTls(address)
      if (!isIPv4(address)) throw Error('仅支持选定的局域网地址')
      const ca = await root()
      return { ...(await phoneTls(address, ca)), caFingerprint: new X509Certificate(ca.cert).fingerprint256 }
    },
  }
}
