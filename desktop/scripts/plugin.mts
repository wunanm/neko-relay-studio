// Author utility. Private keys stay outside the plugin file and the app bundle.
import { generateKeyPairSync, createPublicKey, sign, createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { inspectPackage } from '../../backend/src/ecosystem.mjs'

const [action, key, manifest, out] = process.argv.slice(2)
if (action === 'keygen' && key) {
  const pair = generateKeyPairSync('ed25519')
  await writeFile(key, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), { flag: 'wx', mode: 0o600 })
  const fingerprint = createHash('sha256')
    .update(pair.publicKey.export({ format: 'der', type: 'spki' }))
    .digest('hex')
  console.log('Ed25519 SHA-256', fingerprint)
} else if (action === 'sign' && key && manifest && out) {
  const privateKey = await readFile(key)
  const payload = JSON.stringify(JSON.parse((await readFile(manifest, 'utf8')).replace(/^\uFEFF/, '')))
  const raw = JSON.stringify({
    payload,
    publicKey: createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).toString('base64'),
    signature: sign(null, Buffer.from(payload), privateKey).toString('base64'),
  })
  const info = inspectPackage(raw)
  await writeFile(out, raw, { flag: 'wx' })
  console.log(info.id, info.version, 'SHA-256', info.hash)
} else
  throw Error(
    'node desktop/scripts/plugin.mjs keygen publisher.pem | sign publisher.pem manifest.json plugin.neko.json'
  )
