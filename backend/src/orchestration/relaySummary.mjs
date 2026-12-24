// Derived only from this room's ledger. Old notices also gain cost breakdowns.
export function relaySummaries(db, id) {
  const totals = new Map()
  const rows = db
    .prepare(`SELECT substr(invocation_id,6) key,phase,input_tokens i,output_tokens o,
    coalesce(json_extract(snapshot,'$.context.relay'),msg.quote) root,msg.kind='resume' resumed,json_extract(snapshot,'$.context.generation') generation,
    json_extract(snapshot,'$.context.route') route,json_extract(snapshot,'$.context.reviewing') reviewing,
    json_extract(snapshot,'$.profile.memberId') member,json_extract(snapshot,'$.billedMicros') billed,
    json_extract(snapshot,'$.relayResult') result, json_extract(snapshot,'$.reservedAt') started, updated_at ended
    FROM core_ledger LEFT JOIN core_room msg ON msg.id=substr(invocation_id,6) AND msg.kind='resume' AND msg.channel_id=json_extract(snapshot,'$.channelId')
    WHERE json_extract(snapshot,'$.channelId')=? AND (json_extract(snapshot,'$.context.relay') IS NOT NULL OR msg.id IS NOT NULL) ORDER BY core_ledger.rowid`)
    .iterate(id)
  for (const row of rows) {
    const id = row.root + '-end'
    const sum = totals.get(id) ?? {
      root: row.root,
      generation: row.generation,
      route: row.route,
      tokens: 0,
      missing: 0,
      unknown: 0,
      micros: 0,
      calls: 0,
      started: row.started,
    }
    if (row.phase !== 'released') {
      sum.calls++
      if (row.i == null || row.o == null) sum.missing++
      else sum.tokens += row.i + row.o
      if (row.billed == null) sum.unknown++
      else sum.micros += row.billed
    }
    if (row.resumed) {
      // Human waiting time isn't model execution time. Preserve the original
      // candidate, outcome, reviewer and grant when adding follow-up spend.
      sum.continuation = row.key
      sum.continuationTokens = row.i == null || row.o == null ? null : row.i + row.o
      sum.seconds =
        Math.round((sum.seconds + Math.max(0, Date.parse(row.ended) - Date.parse(row.started)) / 1000) * 10) /
        10
      continue
    }
    if (!row.reviewing) {
      sum.author = row.member
      sum.feedback = null
    } else sum.feedback = row.key + '-reply'
    sum.last = row.key + '-reply'
    sum.seconds = Math.max(0, Math.round((Date.parse(row.ended) - Date.parse(sum.started)) / 100) / 10)
    if (row.result) {
      const result = JSON.parse(row.result)
      Object.assign(sum, result, { author: result.author ?? sum.author })
    }
    totals.set(id, sum)
  }
  return totals
}

// No new training table or quality labels. Use only completed comparable
// short rounds from this channel and learning generation, never raw content.
export function relayAdvice(summaries, messages, group) {
  const byId = new Map(messages.map((m) => [m.id, m]))
  const local = new Map()
  const normalize = (s) => s.replace(/[\s\p{P}]/gu, '')
  for (const row of summaries.values()) {
    if (
      row.continuation ||
      row.generation !== group.learning ||
      row.missing ||
      row.calls < 2 ||
      row.reworks ||
      row.kind !== 'candidate' ||
      row.reviewer ||
      !row.route
    )
      continue
    const first = byId.get(row.root + '-reply'),
      last = byId.get(row.candidate)
    if (!first || !last || first === last || last.text.length > 160 || !normalize(last.text)) continue
    const samples = local.get(row.route) ?? []
    samples.push({ same: normalize(first.text) === normalize(last.text), tokens: row.tokens })
    local.set(row.route, samples.slice(-10))
  }
  return group.members.flatMap(({ key }) => {
    const samples = local.get(key) ?? [],
      same = samples.filter((x) => x.same).length
    if (samples.length < 3 || same * 3 < samples.length * 2) return []
    return [
      {
        key,
        same,
        rounds: samples.length,
        mean: Math.round(samples.reduce((n, x) => n + x.tokens, 0) / samples.length),
      },
    ]
  })
}
