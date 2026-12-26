import type { Chat } from './useChat'
import { option, type Option } from './api'
export function spend({ room, attachment, routeChoice, channel: roomChannel, auto, person }: Chat) {
  function recentSpend(routeChoice?: Option) {
    if (!routeChoice) return
    const usage =
      room?.receipts
        .filter(
          (record) =>
            record.phase === 'usage_recorded' &&
            record.agentId === routeChoice?.agentId &&
            record.model === routeChoice?.modelId &&
            (record.effort ?? '') === routeChoice?.effort &&
            (attachment?.image
              ? record.preset === routeChoice.imagePreset
              : (record.preset ?? undefined) === routeChoice.textPreset) &&
            record.input != null &&
            record.output != null
        )
        .slice(0, 5)
        .map((record) => (record.input ?? 0) + (record.output ?? 0)) ?? []
    return usage.length
      ? { n: usage.length, min: Math.min(...usage), max: Math.max(...usage) }
      : attachment
        ? undefined
        : routeChoice?.recent
  }
  const recent = attachment?.text ? undefined : recentSpend(routeChoice)
  const reviewSeat = roomChannel.members.find((member) => member.id === auto?.reviewer)
  const reviewSpend = reviewSeat && recentSpend(option(person(reviewSeat.id), reviewSeat))
  const range = (record: NonNullable<typeof recent>) =>
    record.min + (record.max !== record.min ? `–${record.max}` : '')
  const spendHint = attachment
    ? attachment.image && recent
      ? `同档图片近期每次 ${range(recent)} Token`
      : '附件用量以回执为准'
    : auto
      ? '本轮最多 ' +
        auto.limit +
        ' 次，各自计费' +
        (recent ? ` · 首位同档近期每次 ${range(recent)} Token` : '') +
        (reviewSeat
          ? ` · 核对人${reviewSpend ? `同档近期每次 ${range(reviewSpend)} Token` : '暂无同档记录'}`
          : '')
      : recent
        ? `${(recent.n === 1 ? '上次 ' : `近 ${recent.n} 次每次 `) + range(recent)} Token`
        : '暂无同档记录'

  return spendHint
}
export function status(chat: Chat) {
  const {
    fileError,
    addressError,
    pairError,
    online,
    dirty,
    stale,
    draft,
    people,
    multiple,
    typed,
    name,
    target,
    busy,
    routeChoice,
    direct,
    thread,
    fresh,
    groupHistory,
    auto,
  } = chat
  if (fileError || addressError || pairError) return fileError || addressError || pairError
  if (!online) return '连接断开'
  if (dirty) return '附带任务已变化，请重新勾选'
  if (stale) {
    if (draft.restored) return '已恢复草稿，请确认配置'
    return people.length ? '配置已变，请重新点名或确认设置' : '正在同步工友…'
  }
  if (multiple) return `${typed.recipients.map((seat) => name(seat.id)).join(' + ')} · 各调用一次，分别计费`
  if (!target) return draft.handoff ? '请选择接手成员' : '本机备忘 · 不调用工友'
  if (busy) return '正在回复，请等待或选择其他空闲工友'
  if (!routeChoice?.ready) return '暂不可用，请检查连接或额度'
  if (auto) return `只读接力 · 最多 ${auto.limit} 次，逐次计费`
  const cost =
    routeChoice.price === 'metered'
      ? '按量计费'
      : routeChoice.price === 'quota'
        ? '使用成员额度'
        : '费用未核实'
  const history = !fresh && (direct || thread || groupHistory)
  const scope = draft.taskId
    ? '附任务记录'
    : draft.quote
      ? history
        ? '引用和最近问答'
        : '仅引用'
      : history
        ? '最近 24 条内'
        : '仅本条'
  return [name(target), scope, cost].join(' · ')
}
export function sendLabel({ exploration, multiple, typed, auto, low, draft, target }: Chat) {
  if (typed.recipients.length > 4) return '最多四位'
  if (multiple) return `发送给${['', '', '两', '三', '四'][typed.recipients.length]}位`
  if (exploration) return '只读提问'
  if (auto) return '开始接力'
  if (low) return '低档直答'
  if (draft.handoff) return '确认交接'
  return target ? '发送' : '记下'
}
