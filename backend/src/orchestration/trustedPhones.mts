type DeviceBinding = { url?: string; task?: string; channels: string[] }
type Permission = { subnetPrefix: string; chat: boolean; approve: boolean }
type Access = Permission & { write: false; expiresAt: number }
export type RememberedPhone = { id: string; scope: string; until: number; access?: Access }

import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto'
import { isIPv4 } from 'node:net'

const day = 86400000
// Both endpoints come from the accepted socket. Never use proxy headers,
// browser-supplied addresses, or a routable/VPN address as a LAN claim.
export function deviceSubnet(local: string | undefined, remote: string, mask?: string) {
  if (!local || !isIPv4(local) || !isIPv4(remote)) return
  // Only a listener bound exclusively to loopback can exercise local pairing.
  if (local === '127.0.0.1' && remote === local) return '127.0.0.1/32'
  if (!/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(local) || !mask || !isIPv4(mask)) return
  const bits = mask
    .split('.')
    .map((part) => Number(part).toString(2).padStart(8, '0'))
    .join('')
  if (!/^1+0*$/.test(bits)) return
  // A narrow interface must not authorize the rest of its /24.
  const width = Math.max(24, bits.lastIndexOf('1') + 1)
  const network = (ip: string) =>
    ip
      .split('.')
      .map((part, i) => (i === 3 ? Number(part) & (255 << (32 - width)) : Number(part)))
      .join('.')
  const base = network(local)
  return base === network(remote) ? `${base}/${width}` : undefined
}

const keyId = (key: string) => createHash('sha256').update(key).digest('hex')
function publicKey(value: string) {
  if (typeof value !== 'string' || value.length > 180) throw Error('无效的手机身份')
  const key = createPublicKey({ key: Buffer.from(value, 'base64'), format: 'der', type: 'spki' })
  if (
    key.asymmetricKeyType !== 'ec' ||
    key.asymmetricKeyDetails?.namedCurve !== 'prime256v1' ||
    key.export({ type: 'spki', format: 'der' }).toString('base64') !== value
  )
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
  let generation = 0
  let locked = false
  const warning = '手机授权记录无法确认，已暂停自动重连。请在手机协作中清除授权记录。'
  async function records() {
    if (locked) throw Error(warning)
    try {
      return (await read()).filter((item) => item.until > now())
    } catch (cause) {
      locked = true
      throw Error(warning, { cause })
    }
  }
  async function change(fn: (items: RememberedPhone[]) => RememberedPhone[], reset = false) {
    generation++
    nonces.clear()
    const run = tail.then(async () => {
      try {
        // Reset can always overwrite damaged storage without decrypting it.
        const items = reset ? [] : await records()
        const next = fn(items)
        if (reset || next !== items) await write(next)
        locked = false
      } catch (cause) {
        locked = true
        throw Error(warning, { cause })
      } finally {
        nonces.clear()
      }
    })
    // Keep the queue usable for an explicit reset. The caller receives the rejection.
    tail = run.catch(() => {})
    return run
  }
  function binding(link: DeviceBinding) {
    return keyId(JSON.stringify([link.url, link.task ?? null, [...link.channels].sort()]))
  }
  return {
    // Keep a fallback origin stable after restart without persisting extra
    // addresses or attempting to move a device identity between origins.
    async preferredPort(link: DeviceBinding, address: string, ports: number[]) {
      await tail
      const items = await records()
      return ports.find((port) => {
        const scope = binding({ ...link, url: `https://${address}:${port}` })
        return items.some((item) => item.scope === scope)
      })
    },
    forget: (id?: string) =>
      change((items: RememberedPhone[]) => items.filter((item) => id && item.id !== id), id === undefined),
    forgetKey(value: string) {
      // This is a desktop-approved PIN downgrade. Only the host's hash of a
      // canonical P-256 SPKI can match the previous remembered identity.
      publicKey(value)
      const id = keyId(value)
      return change((items) =>
        items.some((item) => item.id === id) ? items.filter((item) => item.id !== id) : items
      )
    },
    remember(link: DeviceBinding, value: string, permission?: Permission) {
      publicKey(value)
      const id = keyId(value),
        scope = binding(link)
      const issued = now()
      const chat = !!link.channels.length && permission?.chat === true
      const approve = !!link.task && permission?.approve === true
      const record: RememberedPhone = { id, scope, until: issued + 30 * day }
      if (permission?.subnetPrefix && (chat || approve)) {
        record.access = {
          subnetPrefix: permission.subnetPrefix,
          chat,
          approve,
          write: false,
          expiresAt: issued + 7 * day,
        }
      }
      return change((items: RememberedPhone[]) => [
        ...items.filter((item) => item.id !== id).slice(-7),
        record,
      ]).then(() => id)
    },
    async count() {
      await tail
      return (await records()).length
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
      { challenge, key, signature }: { challenge: string; key: string; signature: string },
      subnetPrefix?: string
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
        const version = generation
        await tail
        const record = (await records()).find(
          (item: { until: number; id: string; scope: string }) =>
            item.until > now() && item.id === id && item.scope === binding(link)
        )
        if (
          !record ||
          !Number.isSafeInteger(record.until) ||
          version !== generation ||
          pending.until <= now()
        )
          return
        const access = record.access
        const valid =
          access &&
          subnetPrefix &&
          access.subnetPrefix === subnetPrefix &&
          access.write === false &&
          Number.isSafeInteger(access.expiresAt) &&
          access.expiresAt > now() &&
          access.expiresAt <= record.until &&
          access.expiresAt <= now() + 7 * day
        const chat = !!valid && !!link.channels.length && access?.chat === true
        const approve = !!valid && !!link.task && access?.approve === true
        return {
          id,
          current: () => version === generation,
          until: record.until,
          ...(access && (chat || approve) && { access: { chat, approve, expiresAt: access.expiresAt } }),
        }
      } catch {
        return
      }
    },
  }
}
