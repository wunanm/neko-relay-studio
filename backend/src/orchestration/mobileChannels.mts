import type { ChatBody, StoreHandle } from '../contracts.mjs'
import { errorInfo } from '../errorInfo.mjs'
import type { ChannelDirectory } from './drivers/channelMembers.mjs'
import type { ApprovedDevice, Device, PhoneInput } from './remoteGate.mjs'

type MessageInput = ChatBody & {
  channelId: string
  relay?: { members: { id: string; key: string }[]; limit: number }
}

import { mobileAvatar } from './mobilePortraits.mjs'
import { phoneEvents } from './phoneEvents.mjs'
import { deny } from './remoteGate.mjs'

const allowed = new Set([
  'channelId',
  'key',
  'revision',
  'message',
  'target',
  'optionKey',
  'resolveRound',
  'handoff',
  'quote',
  'relay',
])
function validate(
  input: MessageInput,
  group: { revision: number; kind: string; members: { id: string; key: string }[] }
) {
  if (Object.keys(input).some((field) => !allowed.has(field))) deny(400, '仅支持文字、点名与本轮接力')
  if (group.revision !== input.revision) deny(409, '会话配置已更改，请重新确认')
  if (typeof input.message !== 'string' || !input.message.trim() || input.message.length > 32000)
    deny(400, '请发送 1–32000 字的消息')
  if (input.target != null || group.kind === 'direct') {
    const seat = group.members.find((item) => item.id === input.target)
    if (!seat) deny(403, '请点名本会话的工友')
    if (seat.key !== input.optionKey) deny(409, '工友型号已更改，请重新确认')
  }
  if (
    input.resolveRound != null &&
    (typeof input.resolveRound !== 'string' || !/^[0-9a-f-]{36}$/i.test(input.resolveRound))
  )
    deny(400, '答复编号无效')
  if ('quote' in input || 'handoff' in input) {
    if (
      input.handoff !== true ||
      group.kind !== 'group' ||
      typeof input.target !== 'string' ||
      !input.target ||
      typeof input.quote !== 'string' ||
      !input.quote ||
      input.quote.length > 180 ||
      'relay' in input ||
      'resolveRound' in input
    )
      deny(400, '请在群内选定一条工友回复，并指定另一位工友交接')
  }
  const relay = input.relay
  if (relay == null) return
  const { members, limit } = relay
  if (
    group.kind !== 'group' ||
    input.resolveRound ||
    !input.target ||
    Object.keys(relay).some((k) => k !== 'members' && k !== 'limit') ||
    !Array.isArray(members) ||
    members.length < 2 ||
    members.length > 4 ||
    members[0]?.id !== input.target ||
    !Number.isInteger(limit) ||
    limit < members.length ||
    limit > 8 ||
    members.some(
      (seat) =>
        !seat ||
        Object.keys(seat).some((k) => k !== 'id' && k !== 'key') ||
        !group.members.some((item) => item.id === seat.id && item.key === seat.key)
    )
  )
    deny(400, '请确认接力成员及本轮调用上限')
}

function fail(value: unknown) {
  const error = errorInfo(value)
  if (error.remoteStatus) throw error
  if (error.status === 400) deny(400, '消息或接力配置无效，请重新核对')
  if (error.status === 403) deny(403, '此操作需要在电脑上确认')
  if (error.status === 429) deny(429, '调用受限，请在电脑核对额度')
  deny(409, '消息已处理、工友忙或配置已更新，请查看会话')
}

export function mobileChannels({
  open,
  store,
  runtime,
  directoryForChat,
}: {
  open: () => Promise<unknown>
  store: Pick<
    StoreHandle,
    | 'sharedIndex'
    | 'sharedSeats'
    | 'recycle'
    | 'channelRoom'
    | 'channel'
    | 'pendingDecision'
    | 'channelActivity'
    | 'mobileHandoffs'
    | 'watchChannelIndex'
    | 'channelFeed'
  >
  runtime: { refreshMember: (id: string) => Promise<unknown> }
  directoryForChat: () => ChannelDirectory
}) {
  async function available() {
    await open()
    return store.sharedIndex()
  }
  function valid(link: { channels: string[]; task?: string }) {
    const index = store.sharedIndex()
    return (
      link.channels.every((id: string) => index.some((row) => row.id === id)) &&
      !(link.task && store.recycle().some((row) => row.kind === 'task' && row.id === link.task))
    )
  }
  function list(device: Pick<Device, 'channels'>) {
    if (!device.channels.length) return []
    const { routes, people } = directoryForChat()
    const byChannel = new Map()
    for (const seat of store.sharedSeats(device.channels)) {
      if (!byChannel.has(seat.channelId)) byChannel.set(seat.channelId, [])
      byChannel.get(seat.channelId).push(seat)
    }
    return store
      .sharedIndex()
      .filter((channel) => device.channels.includes(channel.id))
      .map((channel) => ({
        ...channel,
        members: (byChannel.get(channel.id) ?? []).map(
          ({ id, key, lead }: { id: string; key: string; lead: number }) => {
            const option = routes.get(key)?.option
            return {
              id,
              key,
              name: people.find((p: { id: string }) => p.id === id)?.name ?? id,
              ...(lead && { role: '主理人' }),
              avatar: mobileAvatar(option?.avatar ?? id),
              ready: !!option?.ready,
              canRelay: !!option?.canRelay,
            }
          }
        ),
      }))
  }
  function cancel(id: string, key: string) {
    return store.channelRoom(
      id,
      { key, action: 'cancel', incremental: true, message: '' },
      directoryForChat(),
      false
    )
  }
  function cancelAll(device: Device) {
    for (const [key, id] of device.jobs) {
      try {
        void cancel(id, key).catch(() => {})
      } catch {
        /* database closing */
      }
    }
    device.jobs.clear()
  }

  async function perform(device: ApprovedDevice, url: string, bodyInput: PhoneInput, check: () => void) {
    const input = bodyInput as unknown as MessageInput
    const { channelId: id, key, target, resolveRound } = input
    if (!device.rights.chat || !device.channels.includes(id)) deny(403, '未授权在此会话发言')
    if (typeof key !== 'string' || !/^[0-9a-f-]{36}$/i.test(key)) deny(400, '缺少消息编号')
    if (url === '/cancel') {
      if (device.jobs.get(key) !== id) deny(403, '只能停止本设备发起的咨询')
      await cancel(id, key)
      return { accepted: true, key }
    }
    validate(input, store.channel(id))
    if (device.jobs.size >= 4) deny(429, '请等待当前咨询结束')
    if (target) await runtime.refreshMember(target)
    check()
    if (resolveRound && !store.pendingDecision(id, resolveRound)) deny(409, '请答复本群等待拍板的问题')
    if (
      store
        .channelActivity(id)
        .some((job: { key: string; relay?: { root: string } }) => job.key === key || job.relay?.root === key)
    )
      deny(409, '消息正在处理')
    // The same synchronous room reservation as desktop. Keep the HTTP
    // request short, while the owner stays attached for every relay hop.
    const refresh = () => {
      check()
      return directoryForChat()
    }
    const { revision, message, optionKey, relay, quote, handoff } = input
    // Validate again after awaiting the recipient's health check. No async
    // gap between checking live visibility and reserving the shared room.
    if (handoff && (!quote || !target || !device.handoffs?.canForward(id, quote, target)))
      deny(403, '只能交接授权后已收到的本群有效回复，请重新选择')
    const body = {
      key,
      revision,
      message,
      target,
      optionKey,
      resolveRound,
      relay,
      incremental: true,
      ...(handoff && { handoff: true, quote, fresh: true }),
    }
    if (target) device.jobs.set(key, id)
    try {
      const done = store.channelRoom(id, body, refresh(), false, refresh)
      if (target && store.channelActivity(id).some((job: { key: string }) => job.key === key)) {
        void done
          .catch(() => {
            for (const stream of device.streams) stream.sync()
          })
          .finally(() => device.jobs.delete(key))
      } else {
        await done
        device.jobs.delete(key)
      }
      return { accepted: true, key }
    } catch (error) {
      device.jobs.delete(key)
      fail(error)
    }
  }
  return {
    available,
    valid,
    list,
    perform,
    cancelAll,
    handoffs: () => store.mobileHandoffs(),
    events: phoneEvents.bind(null, store),
    watch: (listener: (id?: string) => void) => store.watchChannelIndex(listener),
  }
}
