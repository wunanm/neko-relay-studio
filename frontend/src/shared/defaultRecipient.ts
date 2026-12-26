type Exchange = {
  id: string
  sender?: string
  thread?: string
  quote?: string
  target?: string
  kind: string
  collapsed?: boolean | number
  batch?: string | boolean
  unconfirmed?: boolean
  roundtable?: boolean
  profile?: { roundtableStage?: string }
}
// Only a completed ordinary exchange should change the next addressee.
// A late reply in another topic, a parallel batch or a reviewer is not a new lead.
export function defaultRecipient<Seat extends { id: string; role?: string }>(
  members: Seat[],
  messages: Exchange[],
  thread: string,
  ready: (member: Seat) => boolean
) {
  const choices = members.filter(ready)
  const byId = new Map(messages.map((row) => [row.id, row]))
  for (let index = messages.length - 1; index >= 0; index--) {
    const row = messages[index]
    if (row.kind !== 'reply' || row.collapsed || !row.quote || (row.thread ?? '') !== thread) continue
    const question = byId.get(row.quote)
    if (
      question?.sender !== 'user' ||
      question.batch ||
      question.collapsed ||
      question.unconfirmed ||
      !['ask', 'handoff'].includes(question.kind) ||
      question.target !== row.sender ||
      row.roundtable ||
      row.profile?.roundtableStage
    )
      continue
    const recipient = choices.find((seat) => seat.id === row.sender)
    if (recipient) return recipient
  }
  return choices.find((seat) => seat.role === '主理人') ?? choices[0] ?? members[0]
}
