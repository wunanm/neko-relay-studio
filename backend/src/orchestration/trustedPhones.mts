type DeviceBinding = { url?: string; task?: string; channels: string[] }
export type RememberedPhone = { id: string; scope: string; until: number }

import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto'

const keyId = (key: string) => createHash('sha256').update(key).digest('hex')
function publicKey(value: string) {
  if (typeof value !== 'string' || value.length > 180) throw Error('无效的手机身份')
  const key = createPublicKey({ key: Buffer.from(value, 'base64'), format: 'der', type: 'spki' })
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1')
    throw Error('请重新配对')
  return key
}
export function trustedPhones({
  read,
  write,
  now = Date.now,
}: {
  read: () => Promise<RememberedPhone[]> | RememberedPhone[]
  write: (items: RememberedPhone[]) => unknown
  now?: () => number
}) {
  const nonces = new Map<string, { ip: string; link: DeviceBinding; until: number }>()
  let tail = Promise.resolve()
  async function change(fn: (items: RememberedPhone[]) => RememberedPhone[]) {
    const run = tail.then(async () => {
      const items = (await read()).filter((item: { until: number }) => item.until > now())
      const next = fn(items)
      await write(next)
      nonces.clear()
    })
    tail = run.catch(() => {})
    return run
  }
  function binding(link: DeviceBinding) {
    return keyId(JSON.stringify([link.url, link.task ?? null, [...link.channels].sort()]))
  }
  return {
    forget: (id?: string) =>
      change((items: RememberedPhone[]) => items.filter((item) => id && item.id !== id)),
    remember(link: DeviceBinding, value: string) {
      publicKey(value)
      const id = keyId(value),
        scope = binding(link)
      return change((items: RememberedPhone[]) => [
        ...items.filter((item) => item.id !== id).slice(-7),
        { id, scope, until: now() + 30 * 86400000 },
      ]).then(() => id)
    },
    async count() {
      return (await read()).filter((item: { until: number }) => item.until > now()).length
    },
    challenge(link: DeviceBinding, ip: string) {
      for (const [id, row] of nonces) if (row.until <= now()) nonces.delete(id)
      if (nonces.size >= 128) throw Error('请稍后重试')
      const id = `neko-phone-v1:${link.url}:${randomBytes(32).toString('base64url')}`
      nonces.set(id, { ip, link, until: now() + 30000 })
      return id
    },
    async authenticate(
      link: DeviceBinding,
      ip: string,
      { challenge, key, signature }: { challenge: string; key: string; signature: string }
    ) {
      const pending = nonces.get(challenge)
      nonces.delete(challenge)
      if (
        !pending ||
        pending.ip !== ip ||
        pending.link !== link ||
        pending.until <= now() ||
        typeof signature !== 'string' ||
        signature.length > 100
      )
        return
      try {
        const publicDevice = publicKey(key)
        if (
          !verify(
            'sha256',
            Buffer.from(challenge),
            { key: publicDevice, dsaEncoding: 'ieee-p1363' },
            Buffer.from(signature, 'base64')
          )
        )
          return
        const id = keyId(key)
        const record = (await read()).find(
          (item: { until: number; id: string; scope: string }) =>
            item.until > now() && item.id === id && item.scope === binding(link)
        )
        return record?.id
      } catch {
        return
      }
    },
  }
}
