import { randomBytes } from 'node:crypto'
import { createServer } from 'node:https'
import { networkInterfaces } from 'node:os'
import type { PhoneRequest, PhoneStatus } from '../../../packages/protocol/phone.mts'
import { required } from '../required.mts'
import { sameSecret } from '../runtimeSafety.mts'
import { tcpPort } from '../tcpPort.mts'
import { phoneAuthentication } from './remoteAuth.mts'
import { phoneServer } from './remoteServer.mts'
import { type Device, deny, type GateOptions, type Link, minute, pin } from './remoteSession.mts'
import { deviceSubnet } from './trustedPhones.mts'

export {
  type ApprovedDevice,
  type Device,
  deny,
  type PhoneInput,
  type PhoneOptions,
} from './remoteSession.mts'

function localAddresses() {
  return Object.entries(networkInterfaces()).flatMap(([name, list]) =>
    required(list, 'list').flatMap(({ family, address, internal, netmask }) => {
      const [a, b] = address.split('.').map(Number)
      return family === 'IPv4' &&
        !internal &&
        (a === 10 ||
          (a === 192 && b === 168) ||
          (a === 172 && b >= 16 && b <= 31) ||
          (a === 100 && b >= 64 && b <= 127))
        ? [{ name, address, netmask }]
        : []
    })
  )
}

// This listener never forwards a URL, request body or credentials to the desktop HTTP server.
export function remoteGate({
  onChange,
  tls,
  trusted = undefined,
  exportCertificate = undefined,
  addresses = localAddresses,
  now = Date.now,
  describe,
  perform,
  members,
  chat = undefined,
}: GateOptions) {
  let active: Link | null,
    starting = false,
    closed = false
  const cooldown = 0
  let queued = false
  function notify() {
    if (queued || closed || !onChange) return
    queued = true
    queueMicrotask(() => {
      queued = false
      if (!closed) onChange()
    })
  }

  function remove(link: Link, id: string) {
    const device = link.devices.get(id)
    if (!device) return
    link.devices.delete(id)
    notify()
    for (const stream of device.streams) stream.close()
    chat?.cancelAll(device)
  }
  function invalidate(device: Device) {
    for (const stream of device.streams) stream.sync()
  }
  function stop() {
    const link = active
    active = null
    if (!link) return
    notify()
    clearInterval(link.timer)
    link.unwatch?.()
    for (const id of link.devices.keys()) remove(link, id)
    required(link.server, 'link.server').close()
    required(link.server, 'link.server').closeAllConnections()
    for (const socket of link.sockets) socket.destroy()
  }
  function sameNetwork(link: Link, device: Device) {
    if (!device.resumed || (!device.rights?.chat && !device.rights?.approve)) return true
    const network = addresses().find(({ address }) => address === link.address)
    return (
      !!network &&
      !!device.subnetPrefix &&
      deviceSubnet(link.address, device.ip, network.netmask) === device.subnetPrefix
    )
  }
  function expire() {
    if (!active) return
    if (now() >= active.until) return stop()
    for (const d of active.devices.values()) {
      if (now() >= d.until || !sameNetwork(active, d)) remove(active, d.id)
    }
    if (active.code && now() >= required(active.pinUntil, 'active.pinUntil')) {
      active.code = null
      notify()
    }
  }
  function issue() {
    if (required(active, 'active').devices.size >= 4) deny(409, '最多同时连接四台设备')
    required(active, 'active').code = pin()
    required(active, 'active').pinUntil = Math.min(required(active, 'active').until, now() + 3 * minute)
  }

  const hooks = { active: () => active, remove, expire }
  const auth = phoneAuthentication({ ...hooks, trusted, addresses, now, chat, notify })
  const { serve, listen } = phoneServer({ ...hooks, closed: () => closed, trusted, chat, perform }, auth)
  async function start({
    address,
    task,
    hours,
    channels = [],
    remember = false,
  }: Extract<PhoneRequest, { action: 'start' }>) {
    if (closed || active || starting) throw Error('已有共享会话')
    if (!addresses().some((a) => a.address === address) || ![1, 4, 8].includes(hours))
      throw Error('请选择局域网网卡和有效期')
    if (
      !Array.isArray(channels) ||
      channels.length > 16 ||
      new Set(channels).size !== channels.length ||
      channels.some((id) => typeof id !== 'string' || !id) ||
      (!task && !channels.length) ||
      (task != null && typeof task !== 'string')
    )
      throw Error('请选择具体任务或最多 16 个会话')
    const { title } = await describe(task, channels)
    if (closed || active || starting) throw Error('无法启动共享')
    starting = true
    try {
      const stable = !!trusted && remember === true
      const { key, cert, fingerprint, caFingerprint } = await tls(address, stable)
      if (closed) return
      const link: Link = {
        task,
        address,
        channels: [...channels],
        title,
        fingerprint,
        stable,
        caFingerprint,
        until: now() + hours * 60 * minute,
        devices: new Map(),
        cookie: `__Host-neko-${randomBytes(6).toString('hex')}`,
        sockets: new Set(),
      }
      link.server = createServer(
        { key, cert, minVersion: 'TLSv1.2', requestTimeout: 15000, headersTimeout: 10000 },
        (req, res) => void serve(link, req, res)
      )
      const server = link.server
      server.maxConnections = 32
      server.setTimeout(20000, (socket) => socket.destroy())
      server.on('connection', (s) => {
        link.sockets.add(s)
        s.on('close', () => link.sockets.delete(s))
      })
      if (!(await listen(server, link))) return
      if (closed) {
        server.close()
        return
      }
      link.host = `${address}:${tcpPort(server)}`
      link.url = `https://${link.host}`
      active = link
      link.unwatch = chat?.watch((channelId?: string) => {
        if (channelId && !link.channels.includes(channelId)) return
        if (!channelId && !chat.valid(link)) return stop()
        for (const device of link.devices.values()) invalidate(device)
      })
      if (chat && !chat.valid(link)) {
        stop()
        throw Error('共享范围已变化，请重新选择')
      }
      issue()
      link.timer = setInterval(expire, 1000)
      link.timer.unref()
    } finally {
      starting = false
    }
  }
  function checkedDevice(input: Extract<PhoneRequest, { action: 'allow' }>) {
    const { id } = input
    const link = required(active, 'active'),
      d = link.devices.get(id)
    if (
      !d ||
      active !== link ||
      !link.devices.has(id) ||
      d.busy ||
      d.rights ||
      !d.check ||
      !sameSecret(input.check, d.check)
    )
      throw Error('配对请求已失效')
    if (input.member && (!link.task || !members().some((a) => a.id === input.member)))
      throw Error('请选择可用的文字成员')
    return { link, d, id }
  }
  async function saveTrust<T>(change: Promise<T>) {
    try {
      return await change
    } catch (cause) {
      throw Error(
        '手机授权变更未能确认保存，已暂停自动重连。重启后旧授权可能仍然有效。请关闭共享，恢复磁盘写入后清除授权记录。',
        { cause }
      )
    }
  }
  async function allow(input: Extract<PhoneRequest, { action: 'allow' }>) {
    const { link, d, id } = checkedDevice(input)
    const canChat = link.channels.length > 0 && input.chat === true
    const approve = !!link.task && input.approve === true
    const permission =
      input.rememberAccess === true && d.subnetPrefix && (canChat || approve)
        ? { subnetPrefix: d.subnetPrefix, chat: canChat, approve }
        : undefined
    if (input.rememberAccess === true && (!permission || input.remember !== true || !link.stable || !d.key))
      throw Error('请先选择记住手机，并在同一局域网段明确授权会话或计划审批')
    if (link.stable && d.key) {
      d.busy = true
      try {
        const trust = required(trusted, 'trusted')
        const identity =
          input.remember === true ? await saveTrust(trust.remember(link, d.key, permission)) : undefined
        if (!identity) await saveTrust(trust.forgetKey(d.key))
        if (active !== link || !link.devices.has(id) || d.rights || now() >= d.until) {
          if (identity) await saveTrust(trust.forget(identity))
          throw Error('手机授权已过期')
        }
        d.identity = identity
      } finally {
        d.busy = false
      }
    }
    if (canChat) d.handoffs = chat?.handoffs?.()
    d.rights = {
      chat: canChat,
      approve,
      write: approve && input.write === true,
      amend: !!link.task && input.amend === true,
      member: input.member || null,
    }
    d.until = link.until
    delete d.check
  }
  async function forgetDevices() {
    const link = active
    if (link)
      for (const device of link.devices.values())
        if (device.identity || (!device.rights && device.busy)) remove(link, device.id)
    await saveTrust(required(trusted, 'trusted').forget())
  }
  async function changeSharing(input: PhoneRequest) {
    expire()
    const { action } = input
    if (action === 'status') return
    if (action === 'exportCertificate' && exportCertificate) return exportCertificate()
    if (action === 'forgetPhones' && trusted) return forgetDevices()
    if (action === 'start') return start(input)
    if (action === 'stop') return stop()
    if (!active) throw Error('共享已结束')
    if (action === 'renew') return issue()
    if (action === 'allow') return allow(input)
    if (action !== 'revoke') throw Error('未知配对操作')
    const { id } = input
    const device = active.devices.get(id)
    // A refreshed tab has a new id, and an expired session may still have a
    // remembered grant. Never acknowledge revocation of a stale UI row.
    if (!device) throw Error('手机连接已变化，本次未撤销授权。请刷新后重试，或选择「忘记已配对手机」。')
    remove(active, id)
    if (device.identity) await saveTrust(required(trusted, 'trusted').forget(device.identity))
  }

  async function desktop(input: PhoneRequest): Promise<PhoneStatus> {
    try {
      await changeSharing(input)
    } finally {
      if (input.action !== 'status') notify()
    }
    const availableChannels = await chat?.available()
    const pairing = trusted
      ? await trusted.count().then(
          (remembered) => ({ persistent: true, remembered }),
          () => ({ trustError: true })
        )
      : {}
    const link = active
    if (!link) return { addresses: addresses(), cooldown, availableChannels, ...pairing }
    const { task, title, until, url, code, pinUntil, fingerprint } = link
    return {
      task,
      channels: [...link.channels],
      availableChannels,
      title,
      until,
      url,
      code,
      pinUntil,
      fingerprint,
      cooldown,
      members: members(),
      ...pairing,
      ...(link.stable && { caFingerprint: link.caFingerprint }),
      devices: [...link.devices.values()].map(
        ({ id, check, ip, until, rights, key, identity, subnetPrefix, resumed }) => ({
          ...(key && { canRemember: true, subnetPrefix }),
          ...(identity && { remembered: true }),
          ...(resumed && { resumed: true }),
          id,
          check,
          ip,
          until,
          rights,
        })
      ),
    }
  }
  return {
    desktop,
    close() {
      closed = true
      stop()
    },
    changed(id: string) {
      if (active)
        for (const device of active.devices.values()) if (device.ids.includes(id)) invalidate(device)
    },
  }
}
