import type { channels } from '../channels/api'

// One visible, metered consultation. Never reuse a personal thread, change
// an existing roster, or use the chat's default relay and history.
export async function smokeDriver(
  { id, label, model }: { id: string; label: string; model: string },
  api: Pick<typeof channels, 'local' | 'room' | 'save'>
) {
  const { people, channels: rooms } = await api.local()
  const person = people.find((member) =>
    member.options.some((option) => option.agentId === id && option.modelId === model)
  )
  const route = person?.options.find(
    (option) => option.agentId === id && option.modelId === model && option.ready
  )
  if (!person || !route) throw Error('连接尚未就绪，请先检测登录状态并核对型号。')
  const title = `接入自检 · ${label}`
  const room =
    rooms.find(
      (entry) =>
        entry.kind === 'group' &&
        entry.title === title &&
        entry.members.length === 1 &&
        entry.members[0].id === person.id &&
        entry.members[0].key === route.key &&
        !entry.tasks.length &&
        !entry.preferences?.project
    ) ??
    (
      await api.save({
        action: 'create',
        kind: 'group',
        title,
        groupHistory: false,
        members: [{ id: person.id, key: route.key }],
      })
    ).channel
  const key = crypto.randomUUID()
  const result = await api.room(room.id, {
    key,
    target: person.id,
    optionKey: route.key,
    revision: room.revision,
    message: '这是一次连接自检。请只回复 OK。',
    fresh: true,
    cards: false,
    groupHistory: false,
  })
  const reply = result.messages.find(
    (message) => message.quote === key && message.kind === 'reply' && message.sender === person.id
  )
  const receipt = result.receipts.find((item) => item.messageId === key && item.agentId === id)
  if (!reply || !receipt) throw Error(`未确认完整回复，请先查看「${title}」的消息和账本。没有自动重发。`)
  return `收到 ${label} 的回复。用量见「${title}」的咨询账本。`
}
