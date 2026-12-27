// Keep private keys non-extractable. Never persist a session, pairing PIN or conversation.
function keyStore() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('neko-phone-v1', 1)
    request.onerror = () => reject(request.error)
    request.onupgradeneeded = () => request.result.createObjectStore('device')
    request.onsuccess = () => resolve(request.result)
  })
}
async function accessDevice(value?: CryptoKeyPair) {
  const db = await keyStore()
  try {
    return await new Promise<CryptoKeyPair | undefined>((resolve, reject) => {
      const tx = db.transaction('device', value ? 'readwrite' : 'readonly'),
        store = tx.objectStore('device')
      const req = value ? store.put(value, 'identity') : store.get('identity')
      tx.oncomplete = () => resolve(value ?? (req.result as CryptoKeyPair | undefined))
      tx.onabort = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}
const encodeDevice = (buffer: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buffer)))
export async function phoneIdentity(create = false) {
  if (!['52147', '42147'].includes(location.port) || !crypto.subtle) return
  let pair = await accessDevice()
  if (!pair && create) {
    pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])
    await accessDevice(pair)
  }
  if (!pair) return
  const key = encodeDevice(await crypto.subtle.exportKey('spki', pair.publicKey))
  return {
    key,
    sign: async (challenge: string) =>
      encodeDevice(
        await crypto.subtle.sign(
          { name: 'ECDSA', hash: 'SHA-256' },
          pair.privateKey,
          new TextEncoder().encode(challenge)
        )
      ),
  }
}
