import type { Exploration, Message, Option, Receipt, Round, Seat } from './api'

export type TableOrder = {
  background?: import('../../../packages/protocol/tableBackground.mts').TableBackground
  mode: 'roundtable'
  members: Pick<Seat, 'id' | 'key'>[]
  rounds: 1 | 2
  summarize: boolean
  limit: number
}
export type TableSubmission = { message: string; relay: TableOrder }

export function tableOrder(members: Seat[], challenge: boolean, summarize: boolean): TableOrder {
  const rounds = challenge ? 2 : 1
  return {
    mode: 'roundtable',
    members: members.map(({ id, key }) => ({ id, key })),
    rounds,
    summarize,
    limit: members.length * rounds + Number(summarize),
  }
}

// Recent per-seat usage is indicative only. In a new room fall back to a rough
// text range, counting the topic each time and allowing for shared summaries.
export function tableEstimate(plan: TableOrder, topic: string, routes: (Option | undefined)[]) {
  let min = 0,
    max = 0,
    fallback = false
  const length = topic.trim().length
  const typicalMin = Math.ceil(length / 4) + 200
  const typicalMax = length * 2 + 3000
  for (const [index, route] of routes.entries()) {
    const calls = plan.rounds + Number(index === 0 && plan.summarize)
    const recent = route?.recent
    const sparse = !recent || recent.n < 3 || recent.min === recent.max
    if (sparse) fallback = true
    min += calls * (sparse ? typicalMin : Math.max(typicalMin, recent.min))
    max += calls * Math.max(typicalMax, recent?.max ?? 0)
  }
  // Challenge speakers see one set of excerpts, the minute taker sees all waves.
  const speakers = routes.length
  max += 600 * speakers * ((plan.rounds - 1) * speakers + Number(plan.summarize) * plan.rounds)
  return { min, max, fallback }
}

export function tableStage(stage?: string) {
  if (stage === 'challenge') return '交叉质询'
  if (stage === 'minutes') return '整理纪要'
  return '独立作答'
}

export function readingList(records: Exploration['records']) {
  return [
    ...new Set(
      records.map(
        (row) =>
          `${row.path} · 第 ${row.startLine}${row.endLine === row.startLine ? '' : `–${row.endLine}`} 行`
      )
    ),
  ]
}

export function minuteSections(notes: NonNullable<Round['minutes']>) {
  return [
    { heading: '共识', points: notes.consensus },
    { heading: '核心分歧', points: notes.differences },
    { heading: '待拍板选项', points: notes.options },
  ]
}

export function minuteText(notes: NonNullable<Round['minutes']>) {
  return minuteSections(notes)
    .map(({ heading, points }) =>
      [heading, ...(points.length ? points : ['暂无']).map((point) => `• ${point}`)].join('\n')
    )
    .join('\n\n')
}

export function sessionDisplay(messages: Message[], receipts: Receipt[]) {
  const phases = new Map(
    receipts.flatMap((receipt) =>
      receipt.mode === 'roundtable' && receipt.stage ? [[receipt.messageId, receipt.stage] as const] : []
    )
  )
  const skip = new Set<string>()
  const auditsOnReply = new Set<string>()
  for (const message of messages) {
    const stage = message.profile?.roundtableStage
    if (stage) phases.set(message.kind === 'reply' && message.quote ? message.quote : message.id, stage)
  }
  for (const message of messages) {
    if (message.kind === 'relay' && phases.has(message.id)) skip.add(message.id)
    const result = message.relay
    if (result?.mode === 'roundtable' && result.kind === 'discussed' && result.minutes && result.candidate)
      skip.add(result.candidate)
    if (message.kind === 'reply' && message.quote && !message.collapsed && message.profile?.exploration)
      auditsOnReply.add(message.quote)
  }
  return { phases, skip, auditsOnReply }
}
