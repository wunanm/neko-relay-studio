import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { required } from '../required.mts'
import { changeLimits, consultationPlanIssue, installBudgets } from './dailyBudget.mts'
import { fixture } from './fixture.mts'
import { installLedger } from './ledger.mts'
import { readMinutes } from './roundtable.mts'

const index = 'orchestration/channels'
const usage = { input: 12, output: 5 }
const minutes = { consensus: ['可分批上线'], differences: ['回滚时机'], options: ['暂缓', '缩小范围'] }
const answer = (text: string) => ({
  status: 'succeeded',
  summary: JSON.stringify({ action: 'done', text, to: '', question: '', options: [] }),
  usage,
})
async function setup(
  t: import('node:test').TestContext,
  run: (arg1: import('../contracts.mjs').AgentRun, arg2: string, arg3: number) => unknown,
  n = 3
) {
  const calls: (import('../contracts.mjs').AgentRun & { id: string })[] = []
  const localAgents = ['codex', 'dsh', 'claude', 'neko:gemini-4-carbon-medium']
    .slice(0, n)
    .map((agentId) => ({
      agentId,
      modelId: agentId.replace('neko:', ''),
      async run(req: import('../contracts.mjs').AgentRun) {
        calls.push({ id: agentId, ...req })
        return run(req, agentId, calls.length)
      },
    }))
  const client = await fixture(t, undefined, { localAgents })
  const { request } = client
  const members = (await request(index)).people.map((p: { id: string; defaultKey: unknown }) => ({
    id: p.id,
    key: p.defaultKey,
  }))
  assert.equal(members.length, n)
  const { channel } = await request(index, { action: 'create', title: '圆桌', kind: 'group', members })
  const url = `${index}/${channel.id}/room`
  const ask = (rounds = 2, summarize = true) => ({
    revision: 1,
    key: randomUUID(),
    message: '分批发布还是全量上线？',
    target: members[0].id,
    optionKey: members[0].key,
    relay: { mode: 'roundtable', members, rounds, summarize, limit: n * rounds + Number(summarize) },
  })
  return { ...client, ask, channel, url, calls }
}

test('roundtable runs blind concurrent waves, isolates prior messages and records a single metered summary', async (t) => {
  let active = 0,
    peak = 0
  const { request, url, ask, calls, restart } = await setup(
    t,
    async ({ prompt }: { prompt: string }, id: string) => {
      peak = Math.max(peak, ++active)
      await new Promise((resolve) => setTimeout(resolve, id === 'codex' ? 35 : 8))
      active--
      if (prompt.includes('圆桌第一轮')) return answer(`独立观点-${id}喵~`)
      if (prompt.includes('圆桌第二轮')) return answer(`质询发言-${id}`)
      const args = answer(`整理好啦喵~\n\`\`\`json\n${JSON.stringify(minutes)}\n\`\`\``).summary
      return {
        status: 'succeeded',
        summary: '准备好了。喵！',
        toolCalls: [{ type: 'function', function: { name: 'submit_relay', arguments: args } }],
        usage,
      }
    }
  )
  await request(url, { revision: 1, key: randomUUID(), message: '旧的本地内容' })
  const form = ask()
  const { messages, receipts, channel } = await request(url, form)
  assert.equal(peak, 3)
  assert.equal(calls.length, 7)
  for (const call of calls) {
    assert.match(call.prompt, /分批发布还是全量上线/)
    assert.doesNotMatch(call.prompt, /旧的本地内容/)
    assert(call.effectivePermissions && 'toolClasses' in call.effectivePermissions)
    assert.deepEqual(call.effectivePermissions.toolClasses, [])
    const tool = call.tools?.[0]
    assert(
      tool &&
        'function' in tool &&
        tool.function &&
        typeof tool.function === 'object' &&
        'name' in tool.function
    )
    assert.equal(tool.function.name, 'submit_relay')
  }
  for (const call of calls.slice(0, 3)) assert.doesNotMatch(call.prompt, /独立观点-|质询发言-/)
  for (const call of calls.slice(3, 6)) {
    assert.doesNotMatch(call.prompt, /质询发言-/)
    for (const { id } of calls.slice(0, 3)) assert(call.prompt.includes(`独立观点-${id}`))
  }
  for (const { id } of calls.slice(3, 6)) assert(calls[6].prompt.includes(`质询发言-${id}`))
  assert.deepEqual(receipts.map((r: { stage: unknown }) => r.stage).reverse(), [
    'blind',
    'blind',
    'blind',
    'challenge',
    'challenge',
    'challenge',
    'minutes',
  ])
  assert(
    receipts.every(
      (r: { phase: string; relay: string; mode: string }) =>
        r.phase === 'usage_recorded' && r.relay === form.key && r.mode === 'roundtable'
    )
  )
  const end = messages.at(-1).relay
  assert.equal(messages.filter((m: { relay: unknown }) => m.relay).length, 1)
  assert.equal(messages.filter((m: { kind: string }) => m.kind === 'ask').length, 1)
  assert.equal(end.kind, 'discussed')
  assert.deepEqual(end.minutes, minutes)
  assert.equal(end.calls, 7)
  assert.equal(end.tokens, 119)
  assert.equal(end.tokens, channel.usage.tokens)
  assert.match(messages.find((m: { id: string }) => m.id === end.candidate).text, /整理好啦喵/)
  assert.equal(end.author, form.target)
  await restart()
  assert.deepEqual((await request(url)).messages.at(-1).relay, end)
  await request(url, form, 409)
  assert.equal(calls.length, 7)
})
test('challenge and minutes receive late evidence beyond the former 600-character cutoff', async (t) => {
  const { request, url, ask, calls } = await setup(
    t,
    ({ prompt }, id) => {
      if (prompt.includes('圆桌第一轮')) return answer(`${'甲'.repeat(690)}已做故障测试-${id}`)
      if (prompt.includes('圆桌第二轮')) return answer(`${'乙'.repeat(690)}已做回滚演练-${id}`)
      return answer(JSON.stringify(minutes))
    },
    4
  )
  await request(url, ask())
  assert.equal(calls.length, 9)
  for (const call of calls.slice(0, 8)) assert.match(call.prompt, /议题未指定篇幅时/)
  for (const call of calls.slice(4)) {
    for (const { id } of calls.slice(0, 4)) assert(call.prompt.includes(`已做故障测试-${id}`))
    if (call === calls[8]) {
      for (const { id } of calls.slice(4, 8)) assert(call.prompt.includes(`已做回滚演练-${id}`))
    } else assert.doesNotMatch(call.prompt, /已做回滚演练/)
  }
})
test('very long speeches have labelled head and tail excerpts and no unsupported omission claims', async (t) => {
  const { request, url, ask, calls } = await setup(
    t,
    ({ prompt }, id) => {
      if (prompt.includes('圆桌第一轮')) return answer(`开始-${id}${'😀'.repeat(13000)}结尾-${id}`)
      if (prompt.includes('圆桌第二轮')) return answer(`质询-${id}`)
      return answer(JSON.stringify(minutes))
    },
    4
  )
  await request(url, ask())
  assert.equal(calls.length, 9)
  for (const { prompt } of calls.slice(4)) {
    assert(prompt.length < 30000)
    assert.match(prompt, /省略/)
    assert.match(prompt, /不得.*遗漏/)
    assert.doesNotMatch(prompt, /�|\\ud[89ab][0-9a-f]{2}/i)
    for (const { id } of calls.slice(0, 4)) {
      assert(prompt.includes(`开始-${id}`))
      assert(prompt.includes(`结尾-${id}`))
    }
  }
})
test('a repeated long submission is detected using its full text', async (t) => {
  const { request, url, ask, calls } = await setup(t, (_, id) => answer(`${'甲'.repeat(900)}${id}`))
  const { messages } = await request(url, ask())
  assert.equal(calls.length, 6)
  assert.equal(messages.at(-1).relay.kind, 'invalid')
})
test('a single four-seat wave has no artificial decision and cannot exceed its authorization', async (t) => {
  const { request, url, ask, calls } = await setup(t, (_: unknown, id: string) => answer(`我建议${id}`), 4)
  const form = ask(1, false)
  for (const patch of [
    { limit: 9 },
    { members: [form.relay.members[0]] },
    { rounds: 3 },
    { mode: 'unexpected' },
    { summarize: 1 },
    { reviewer: 'claude' },
  ])
    await request(url, { ...form, relay: { ...form.relay, ...patch } }, 400)
  for (const patch of [{ groupHistory: true }, { batch: randomUUID() }, { attachments: [] }, { quote: 'x' }])
    await request(url, { ...form, ...patch }, 400)
  assert.equal(calls.length, 0)
  const done = (await request(url, form)).messages.at(-1).relay
  assert.equal(done.kind, 'discussed')
  assert.equal(done.author, null)
  assert.equal(done.candidate, null)
  assert.equal(done.minutes, undefined)
  assert.equal(done.calls, 4)
  assert.equal(calls.length, 4)
})
test('budget rejection before the first wave spends nothing and creates no live round', async (t) => {
  const { request, url, ask, calls } = await setup(t, () => answer('观点'))
  await request('orchestration/budgets', { day: { calls: 6 }, members: {}, version: 0 })
  await request(url, ask(), 409)
  await request('orchestration/budgets', { day: { calls: 7 }, members: { codex: { calls: 2 } }, version: 1 })
  await request(url, ask(), 409)
  await request('orchestration/budgets', { day: {}, members: { dsh: { cny: 1 } }, version: 2 })
  await request(url, ask(), 409)
  assert.equal(calls.length, 0)
  assert.deepEqual((await request(url)).messages, [])
  assert.equal((await request('orchestration/budgets')).usage.day.calls, 0)
})
test('the budget wall groups effort variants, including the lead’s extra minutes turn', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  installLedger(db)
  installBudgets(db)
  const seat = 'neko:gemini-4-carbon'
  changeLimits(db, { version: 0, day: {}, members: { [seat]: { calls: 2 } } }, [seat])
  const plan = [`${seat}-low`, 'codex', `${seat}-medium`, 'codex']
  assert.equal(consultationPlanIssue(db, plan), undefined)
  assert.equal(consultationPlanIssue(db, [...plan, `${seat}-high`]), 'DAILY_CALL_LIMIT')
})
test('a tighter budget while the first wave is pending stops before any challenge', async (t) => {
  const ready = Promise.withResolvers()
  const release = Promise.withResolvers()
  const { request, url, ask, calls } = await setup(t, async (_: unknown, id: string, count: number) => {
    if (count === 3) ready.resolve(undefined)
    await release.promise
    return answer(`发言-${id}`)
  })
  const sending = request(url, ask())
  try {
    await Promise.race([ready.promise, sending])
    await request('orchestration/budgets', { day: { calls: 6 }, members: {}, version: 0 })
  } finally {
    release.resolve(undefined)
  }
  const { messages, receipts } = await sending
  assert.equal(calls.length, 3)
  assert.equal(receipts.length, 3)
  assert.equal(messages.at(-1).relay.kind, 'failed')
  assert.match(messages.at(-1).text, /预算不足/)
})
test('cancel a round by root while three blind answers are running, without replaying late replies', async (t) => {
  const ready = Promise.withResolvers()
  const { request, url, ask, calls, channel } = await setup(
    t,
    async ({ signal }: { signal: AbortSignal }, id: string, count: number) => {
      if (count === 3) ready.resolve(undefined)
      await new Promise((resolve) =>
        signal.addEventListener('abort', () => resolve(undefined), { once: true })
      )
      return answer(`late-${id}`)
    }
  )
  const form = ask()
  const sending = request(url, form)
  await Promise.race([ready.promise, sending])
  try {
    const active = (await request(`${index}/${channel.id}/activity`)).activity
    assert.equal(active.length, 3)
    assert(
      active.every(
        (job: { relay: { root: string; mode: string; stage: string } }) =>
          job.relay.root === form.key && job.relay.mode === 'roundtable' && job.relay.stage === 'blind'
      )
    )
    await request(url, { ...form, key: randomUUID() }, 409)
  } finally {
    await request(url, { action: 'cancel', key: form.key })
  }
  const { messages, receipts } = await sending
  assert.equal(calls.length, 3)
  assert(calls.every((call) => call.signal.aborted))
  assert.equal(messages.at(-1).relay.kind, 'cancelled')
  assert(messages.every((m: { text: string }) => !m.text.includes('late-')))
  assert(receipts.every((r: { phase: string }) => r.phase === 'usage_recorded'))
  assert.deepEqual((await request(`${index}/running`)).relays, [])
})
test('an unmetered reply halts concurrent workers and blocks both subsequent waves', async (t) => {
  const { request, url, ask, calls, restart } = await setup(
    t,
    async ({ signal }: { signal: AbortSignal }, id: string) => {
      if (id === 'codex') return { ...answer('观点'), usage: null }
      await new Promise((resolve) =>
        signal.addEventListener('abort', () => resolve(undefined), { once: true })
      )
      return { status: 'unknown' }
    }
  )
  const form = ask()
  const { messages, receipts } = await request(url, form)
  assert.equal(messages.at(-1).relay.kind, 'unknown')
  assert.equal(receipts.length, 3)
  assert(receipts.every((r: { phase: string }) => r.phase === 'pending_usage'))
  await restart()
  await request(url, form, 409)
  assert.equal(calls.length, 3)
})
test('stopping during cross-examination keeps blind receipts and never orders minutes', async (t) => {
  const ready = Promise.withResolvers()
  const { request, url, ask, calls } = await setup(
    t,
    async ({ signal }: { signal: AbortSignal }, id: string, count: number) => {
      if (count <= 2) return answer(`主张-${id}`)
      if (count === 4) ready.resolve(undefined)
      await new Promise((resolve) =>
        signal.addEventListener('abort', () => resolve(undefined), { once: true })
      )
      return { status: 'unknown' }
    },
    2
  )
  const form = ask()
  const sending = request(url, { ...form, incremental: true })
  await Promise.race([ready.promise, sending])
  await request(url, { action: 'cancel', key: form.key })
  assert.deepEqual(await sending, { accepted: true })
  const { messages, receipts } = await request(url)
  assert.equal(calls.length, 4)
  assert.equal(messages.at(-1).relay.kind, 'cancelled')
  assert.equal(messages.at(-1).relay.missing, 2)
  assert.equal(
    receipts.filter(
      (r: { phase: string; stage: string }) => r.phase === 'pending_usage' && r.stage === 'challenge'
    ).length,
    2
  )
  assert.equal(
    receipts.filter(
      (r: { phase: string; stage: string }) => r.phase === 'usage_recorded' && r.stage === 'blind'
    ).length,
    2
  )
})
test('an unavailable member releases only its own call while pending peer usage remains unresolved', async (t) => {
  const { request, url, ask, calls } = await setup(
    t,
    async ({ signal }: { signal: AbortSignal }, id: string) => {
      if (id === 'codex') return { status: 'not_started', reason: 'MODEL_CATALOG_UNAVAILABLE' }
      await new Promise((resolve) =>
        signal.addEventListener('abort', () => resolve(undefined), { once: true })
      )
      return { status: 'unknown' }
    },
    2
  )
  const { messages, receipts } = await request(url, ask())
  assert.equal(calls.length, 2)
  assert.equal(messages.at(-1).relay.kind, 'failed')
  assert.equal(messages.at(-1).relay.calls, 1)
  assert.equal(receipts.filter((r: { phase: string }) => r.phase === 'released').length, 1)
  assert.equal(receipts.filter((r: { phase: string }) => r.phase === 'pending_usage').length, 1)
})
test('the second wave may not repeat the first opinion verbatim', async (t) => {
  const { request, url, ask, calls } = await setup(
    t,
    ({ prompt }: { prompt: string }) => answer(prompt.includes('圆桌第二轮') ? '缩小范围！' : '缩小范围。'),
    2
  )
  const { messages } = await request(url, ask())
  assert.equal(calls.length, 4)
  assert.equal(messages.at(-1).relay.kind, 'invalid')
  assert.match(messages.at(-1).text, /重复/)
})
test('the coordinator rejects a tool-directed handoff and unstructured minutes', async (t) => {
  const { request, url, ask, calls } = await setup(t, ({ prompt }: { prompt: string }, id: string) => {
    if (prompt.includes('圆桌第二轮'))
      return {
        ...answer('bad'),
        summary: JSON.stringify({ action: 'next', text: '转发', to: 'dsh', question: '请继续' }),
      }
    if (prompt.includes('圆桌纪要')) return answer('存在共识')
    return answer(`观点-${id}`)
  })
  const challenge = (await request(url, ask())).messages.at(-1).relay
  assert.equal(challenge.kind, 'invalid')
  assert.equal(calls.length, 6)
  const summary = (await request(url, ask(1, true))).messages.at(-1).relay
  assert.equal(summary.kind, 'invalid')
  assert.equal(summary.candidate, null)
  assert.equal(calls.length, 10)
})
test('interrupted round recovery emits one notice, never schedules missing turns', async (t) => {
  const { request, url, ask, calls, channel, restart, input } = await setup(t, () => answer('观点'))
  const form = ask()
  const db = new DatabaseSync(path.join(input.workspacePath, 'orchestration.sqlite'))
  try {
    db.prepare('INSERT INTO channel_rounds VALUES(?,?,?,?,?,?)').run(
      form.key,
      channel.id,
      -1,
      null,
      7,
      JSON.stringify({ kind: 'incomplete', mode: 'roundtable', rounds: 2, summarize: true, candidate: null })
    )
  } finally {
    db.close()
  }
  await restart()
  const { messages } = await request(url)
  assert.equal(messages.filter((m: { id: string }) => m.id === `${form.key}-end`).length, 1)
  assert.match(messages.at(-1).text, /圆桌意外中断/)
  await restart()
  assert.equal((await request(url)).messages.length, 1)
  assert.equal(calls.length, 0)
})
test('minutes reject duplicate or excessive fields, ambiguous objects and empty categories', () => {
  const data = JSON.stringify(minutes)
  for (const invalid of [
    `${data}${data}`,
    `[${data}]`,
    `{"consensus":[],${data.slice(1)}`,
    JSON.stringify({ ...minutes, other: true }),
    JSON.stringify({ ...minutes, options: ['a'.repeat(401)] }),
    JSON.stringify({ consensus: [], differences: [], options: [] }),
  ])
    assert.equal(readMinutes(invalid), undefined)
  assert.deepEqual(required(readMinutes(`喵！\n${data}\n以上是会议纪要。`), 'readMinutes').minutes, minutes)
})

test('roundtable / bounded excerpts stay out of transcripts and cannot follow another recipient', async (t) => {
  const { request, url, ask, calls } = await setup(t, () => answer('独立结论'), 2)
  const form = ask(1, false)
  const recipients = form.relay.members
  const items = [{ name: '发言 1', text: '背景示例-仅本轮' }]
  const background = { kind: 'history', recipients, items }
  for (const patch of [
    { recipients: recipients.slice().reverse() },
    { recipients: [recipients[0]] },
    { items: [...items, ...items] },
    { items: [{ ...items[0], text: 'x'.repeat(601) }] },
    { kind: 'files', binding: 'wrong' },
    { path: '.env' },
    { items: [{ ...items[0], path: '.env' }] },
    { items: Array.from({ length: 5 }, (_, i) => ({ name: String(i), text: 'x' })) },
  ])
    await request(url, { ...form, relay: { ...form.relay, background: { ...background, ...patch } } }, 400)
  assert.equal(calls.length, 0)
  const result = await request(url, { ...form, relay: { ...form.relay, background } })
  assert.equal(calls.length, 2)
  for (const call of calls) assert.match(call.prompt, /背景示例-仅本轮/)
  assert.doesNotMatch(JSON.stringify(result.messages), /背景示例-仅本轮/)
  await request(url, ask(1, false))
  for (const call of calls.slice(2)) assert.doesNotMatch(call.prompt, /背景示例-仅本轮/)
})
