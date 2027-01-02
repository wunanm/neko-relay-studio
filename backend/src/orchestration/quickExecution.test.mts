import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import {
  executionPaths,
  executionRequest,
  executionTier,
  historyExcerpts,
  shareableHistory,
  validAttachmentName,
} from '../../../packages/protocol/index.mts'
import type { AgentRun, JobRecord, L1TriageOutput } from '../contracts.mjs'
import { fixture, tasks, waitFor } from './fixture.mts'
import { taskCommitment } from './ledger.mts'
import { buildModules } from './moduleBuild.mts'
import { routineDraft } from './planner.mts'
import { checkCandidate } from './project.mts'
import { recon } from './recon.mts'

test('conversation distinguishes changes, quoted examples, exclusions, manifests and protected paths', () => {
  for (const phrase of ['不要改', '别动', '禁止修改', '勿改', 'do not modify', "don't touch"]) {
    const p = executionPaths(`${phrase} package.json，只修登录按钮`)
    assert.deepEqual(p.modify, [])
    assert.deepEqual(p.forbiddenPaths, ['package.json'])
  }
  const p = executionPaths('请参考 package.json，修改 src/a.ts 和 src/b.ts，但不要改 src/b.ts')
  assert.deepEqual(p.references, ['package.json'])
  assert.deepEqual(p.modify, ['src/a.ts'])
  assert.deepEqual(p.forbiddenPaths, ['src/b.ts'])
  assert.deepEqual(executionPaths('参考package.json并修改src/api.ts里的按钮').modify, ['src/api.ts'])
  assert.deepEqual(executionPaths('不要改src/api.ts，只修src/config.ts').forbiddenPaths, ['src/api.ts'])
  assert.deepEqual(executionPaths('参考 package.json 并修改 src/a.ts').references, ['package.json'])
  assert.deepEqual(executionPaths('在 a.ts 补充函数，并在 b.ts 和 c.ts 的请求校验处复用它').modify, [
    'a.ts',
    'b.ts',
    'c.ts',
  ])
  assert.deepEqual(executionPaths('修改src/a.ts和src/b.ts').modify, ['src/a.ts', 'src/b.ts'])
  assert(!executionPaths('配置在读取 local-paths.json 解析失败时，补充警告').blocked)
  assert(executionPaths('修改 local-paths.json').blocked)
  assert(!executionPaths('给文件名校验增加对 .p12.bak 和 .pem.old 这类后缀的拦截').blocked)
  assert(!validAttachmentName('auth.json'))
  assert(!validAttachmentName('id_ed25519.bak'))
  assert.deepEqual(executionPaths('报错信息来自 src/admin.ts').mentions, ['src/admin.ts'])
  assert.deepEqual(executionPaths('把 src/api.ts 的超时抽到 src/config.ts').modify, [
    'src/api.ts',
    'src/config.ts',
  ])
  for (const name of [
    'package.json',
    'packages/lib/package.json',
    'Cargo.lock',
    'yarn.lock',
    'vite.config.ts',
    '.github/workflows/build.yml',
  ])
    assert.equal(executionTier(name), 2)
  for (const name of [
    '.git/config.ts',
    '.github/.env.yml',
    'src/.ssh/test.ts',
    'auth.json',
    'foo.pem.old',
    'foo.p12.bak',
    'credentials.json',
    'local-paths.json',
    'id_rsa',
  ])
    assert.equal(executionTier(name), 3)
  for (const name of ['file.pem.old', 'file.p12.bak', 'local-paths.json'])
    assert.equal(validAttachmentName(name), false)
  assert(executionPaths('读取项目的 .env 和 id_rsa 私钥').blocked)
})

test('history preserves nested follow-ups, honors binding and caps the most recent text', () => {
  const rows = new Map([
    ['a', { kind: 'ask', text: '问题' }],
    ['b', { kind: 'reply', quote: 'a', text: '建议' }],
    ['c', { kind: 'ask', quote: 'b', text: '继续' }],
  ])
  const answer = { kind: 'reply', quote: 'c', text: '结果', profile: { exploration: { binding: 'one' } } }
  assert(shareableHistory(answer, '', rows, 'one'))
  assert(!shareableHistory(answer, '', rows, 'two'))
  rows.set('a', { kind: 'note', text: '私密' })
  assert(!shareableHistory(answer, '', rows, 'one'))
  const texts = historyExcerpts(Array.from({ length: 10 }, () => ({ text: '长'.repeat(3100) })))
  assert.equal(texts.join('').length, 16000)
  assert.equal(texts.at(-1)?.length, 2500)
})

test('non-final holds and unresolved provider usage consume their full reservation inside the write transaction', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(
      'CREATE TABLE core_ledger(invocation_id TEXT,task_id TEXT,phase TEXT,reserved_micros INTEGER,estimate_micros INTEGER,snapshot TEXT)'
    )
    const task = { id: 'job', orchestration: { invocations: [] } } as unknown as JobRecord
    assert.throws(() => taskCommitment(db, task))
    db.exec('BEGIN IMMEDIATE')
    for (const phase of [
      'pending_usage',
      'pending_bill',
      'unresolved',
      'held',
      'started',
      'usage_recorded',
      'reconciled',
      'released',
    ])
      db.prepare('INSERT INTO core_ledger VALUES(?,?,?,?,?,?)').run(
        phase,
        'job',
        phase,
        400000,
        1000,
        '{"billedMicros":200}'
      )
    assert.equal(taskCommitment(db, task), 2000400)
    db.exec('ROLLBACK')
  } finally {
    db.close()
  }
})

const a = 'src/api.ts',
  b = 'src/config.ts',
  queue = 'src/Queue.ts',
  button = 'src/LoginButton.tsx'
async function run(
  t: TestContext,
  command: string,
  scope: string[],
  opts: {
    native?: 'paid' | 'acp'
    paid?: boolean
    budget?: number
    tests?: boolean
    draftUnit?: boolean
    existing?: boolean
    quote?: boolean
    reviewer?: boolean
    suggestReview?: boolean
    expect?: string
    approve?: boolean
  } = {}
) {
  const calls: AgentRun[] = []
  const change: L1TriageOutput = {
    route: 'routine_code',
    taskType: 'bug_fix',
    difficulty: 'low',
    writeScope: scope,
    needsIndependentReview: opts.suggestReview ?? false,
    acceptance: ['通过定向检查'],
    why: '定位完成',
  }
  const member = {
    agentId: opts.native === 'paid' ? 'dsh' : 'codex',
    ...(opts.native && {
      explicit: true,
      providerId: 'test',
      current: () => true,
      connection: { connectionId: 'sample', accountKey: 'test', configVersion: 0 },
      acpFiles: opts.native === 'acp',
      async runNative(req: AgentRun & { native: { workspacePath: string } }) {
        calls.push(req)
        await writeFile(path.join(req.native.workspacePath, a), 'export const x = 2\n')
        return {
          status: 'succeeded',
          summary: 'saved',
          ...(opts.paid && { usage: { input: 30, output: 12 } }),
        }
      },
    }),
    modelId: 'demo-flash',
    health: { status: 'available' },
    capabilities: { tags: ['text'] },
    ...(opts.paid && {
      priced: true,
      metered: true,
      providerId: 'test',
      current: () => true,
      connection: { connectionId: 'sample', accountKey: 'test', configVersion: 1 },
      billingRates: { input: 2, output: 3, source: 'fixture', currency: 'CNY' },
    }),
    async run(req: AgentRun) {
      if (req.kind === 'consultation') return { status: 'succeeded', summary: '在登录按钮上补齐禁用状态' }
      calls.push(req)
      if (req.kind === 'review') return { status: 'succeeded', summary: 'PASS' }
      const summary = req.prompt.includes('routine_code')
        ? JSON.stringify(change)
        : req.kind === 'planner'
          ? routineDraft(
              {
                command,
                orchestration: { planning: { team: { size: 1 }, engineering: true } },
              } as unknown as JobRecord,
              change
            )
          : scope
              .map(
                (file) =>
                  `<<<FILE: ${file}>>>\n${file.endsWith('.json') ? '{"name":"sample"}' : file.endsWith('.yml') ? 'name: sample' : 'export const x = 2'}\n<<<END_FILE>>>`
              )
              .join('\n')
      return { status: 'succeeded', summary, usage: { input: 30, output: 12 } }
    },
  }
  const { input, request, desktopProject, restart } = await fixture(
    t,
    opts.paid
      ? {
          allowedKinds: ['unknown_quota'],
          verifyGrant(db) {
            assert(db.isTransaction)
            return { authorized: true }
          },
        }
      : null,
    {
      ...(opts.native && {
        memberHub: {
          file: path.resolve('fixture-accounts.json'),
          bind() {},
          consume: (body: { command: string }, bindings: string[]) =>
            body.command === command &&
            (opts.native === 'acp'
              ? bindings.length === 1 && bindings[0].length === 64
              : bindings.length === 0),
        },
      }),
      localAgents: opts.reviewer ? [member, { ...member, agentId: 'dsh' }] : [member],
    }
  )
  const workspacePath = path.join(input.workspacePath, 'example')
  await mkdir(path.join(workspacePath, 'src'), { recursive: true })
  if (scope.includes(queue)) await writeFile(path.join(workspacePath, queue), 'export const x = 1\n')
  for (const f of [a, b, button, 'src/Unrelated.ts', 'src/Box.ts', 'package.json', 'tsconfig.json']) {
    await writeFile(
      path.join(workspacePath, f),
      f.endsWith('.json')
        ? '{}'
        : f === 'src/Box.ts'
          ? 'export const RetryTimer = "重新核对目录"'
          : 'export const x = 1\n'
    )
  }
  if (opts.approve && scope[0].startsWith('.github/')) {
    await mkdir(path.join(workspacePath, '.github/workflows'), { recursive: true })
    await writeFile(path.join(workspacePath, scope[0]), 'name: previous\n')
  }
  if (opts.existing) await writeFile(path.join(workspacePath, 'src/api.test.ts'), '// private existing test')
  if (opts.tests)
    await writeFile(
      path.join(workspacePath, 'src/api.test.ts'),
      "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport {x} from './api.ts'\ntest('value',()=>assert.equal(x,2))\n"
    )
  const index = 'orchestration/channels'
  const { people } = await request(index)
  const { id, defaultKey: key } = people[0]
  const { channel } = await request(index, {
    kind: 'group',
    members: opts.reviewer
      ? people.slice(0, 2).map((m: { id: string; defaultKey: string }) => ({ id: m.id, key: m.defaultKey }))
      : [{ id, key }],
    title: '执行',
    action: 'create',
  })
  const room = `${index}/${channel.id}`
  const binding = (await request(`${room}/preferences`, { action: 'project', path: workspacePath })).channel
    .preferences.project.id
  const quotedMessageId = opts.quote
    ? (
        await request(`${room}/room`, {
          key: randomUUID(),
          revision: 1,
          target: id,
          optionKey: key,
          message: '请分析 src/Unrelated.ts 中登录按钮的禁用状态，房间代号为樱桃。',
        })
      ).messages.at(-1).id
    : undefined
  const body = executionRequest({
    command,
    workspacePath,
    idempotencyKey: randomUUID(),
    channelId: channel.id,
    channelRevision: channel.revision,
    candidates: opts.reviewer ? ['codex', 'dsh'] : [member.agentId],
    native: !!opts.native,
    images: [],
    ...(opts.paid && { budget: opts.budget ?? 2 }),
    conversation: {
      binding,
      history: [],
      attachments: [],
      quotedMessageId,
      runCompanion: opts.tests,
      draftUnit: opts.draftUnit,
      ...(opts.paid && { paidSeats: [{ key, input: 2, output: 3 }] }),
    },
  })
  if (opts.native)
    await assert.rejects(
      desktopProject({ action: 'launch', body: { ...body, channelRevision: channel.revision + 1 } }),
      { code: 'BINDING_CHANGED' }
    )
  if (opts.paid)
    await assert.rejects(
      desktopProject({
        action: 'launch',
        body: { ...body, conversation: { ...body.conversation, paidSeats: [] } },
      }),
      { code: 'REVIEW_PLAN' }
    )
  const { task } = await desktopProject({ action: 'launch', body })
  const url = `${tasks}/${task.id}`
  if (opts.approve || opts.tests) {
    const pending = await waitFor(request, url, 'awaiting_approval', 15000)
    assert(!pending.orchestration.project.source)
    if (opts.tests) {
      assert.equal(pending.orchestration.launch?.reason, 'COMPANION_APPROVAL')
      assert.equal(calls.length, 0)
    } else assert.equal(calls.length, 1)
    await desktopProject({
      action: 'approval',
      id: task.id,
      body: {
        expectedUpdatedAt: pending.updatedAt,
        idempotencyKey: randomUUID(),
        gate: 'plan',
        planHash: pending.orchestration.planHash,
        planVersion: 1,
        decision: 'approve',
      },
    })
  }
  const done = await waitFor(request, url, opts.expect ?? 'awaiting_merge_approval', 20000)
  for (const f of [a, b, button])
    assert.equal(await readFile(path.join(workspacePath, f), 'utf8'), 'export const x = 1\n')
  async function reload() {
    await restart()
    return (await request(url)).task.orchestration
  }
  return { calls, s: done.orchestration, card: await request(`${url}/progress`), body, workspacePath, reload }
}
test('an optional review with one seat requires manual merge without losing scope', async (t) => {
  const { calls, s } = await run(t, '只修一下登录按钮点击没反应的问题', [button], { suggestReview: true })
  assert.equal(s.decisionTier, 'L1')
  assert.equal(s.verificationTier, 'V2')
  assert.deepEqual(s.project.files, [button])
  assert.equal(s.status, 'awaiting_merge_approval')
  assert.equal(s.plan.nodes.length, 1)
  assert(s.plan.assumptions.some((x: string) => x.includes('请人工核对')))
  assert(!s.policy.automation?.autoDeliver)
  assert.deepEqual(
    calls.map((c) => c.kind),
    ['planner', 'execution']
  )
})
test('an unnamed Chinese login button reaches manual merge only; local symbol and literal search also work', async (t) => {
  const { calls, s, card, body } = await run(t, '不要改 package.json，只修一下登录按钮点击没反应的问题', [
    button,
  ])
  assert.equal(s.decisionTier, 'L1')
  assert.equal(calls.length, 2)
  assert.match(calls[0].prompt, /LoginButton/)
  assert.deepEqual(s.project.files, [button])
  assert(!s.project.source['package.json'])
  assert(card.targeted.some((c: { kind: string }) => c.kind === 'type'))
  const scan = await recon({
    workspacePath: body.workspacePath,
    mode: 'smart',
    command: '重新核对目录 RetryTimer',
    planning: { conversationExecution: true, autoScopeLimit: 3, proposeFiles: true },
  })
  assert(
    scan.candidateHints?.some((h) => h.path === 'src/Box.ts' && h.matchedSymbols?.includes('RetryTimer'))
  )
})
test('explicit two-file change has no extra plan gate and respects read-only references', async (t) => {
  const { s } = await run(t, '参考 package.json，把 src/api.ts 的超时抽到 src/config.ts', [a, b])
  assert.equal(s.decisionTier, 'L1')
  assert.deepEqual(s.project.references, ['package.json'])
  assert.deepEqual(s.project.files, [a, b])
})
test('direct quote resolved server side is present for both triage and implementation', async (t) => {
  // The answer names the button, but only its original question identifies the real module.
  const target = 'src/Unrelated.ts'
  const { calls, s, workspacePath } = await run(t, '按刚才的方案修改', [target], { quote: true })
  assert.equal(calls.length, 2)
  assert.equal(s.recon.candidatePaths[0], target)
  assert.deepEqual(s.recon.explicitPaths, [])
  assert.deepEqual(s.project.files, [target])
  for (const call of calls) {
    assert.match(call.prompt, /补齐禁用状态/)
    assert.doesNotMatch(call.prompt, /房间代号|樱桃/)
  }
  assert.equal(await readFile(path.join(workspacePath, target), 'utf8'), 'export const x = 1\n')
})
test('one approved companion runs on a copy and the card exposes its actual outcome', async (t) => {
  const { card } = await run(t, '调整 src/api.ts 的超时', [a], { tests: true })
  assert(
    card.targeted.some(
      (c: { kind: string; tests: number; passed: boolean }) =>
        c.kind === 'companion' && c.passed && c.tests === 1
    )
  )
})
test('controlled manifest requires a plan even when explicitly named', async (t) => {
  const { s, calls } = await run(t, '明确修改 package.json 新增快捷命令', ['package.json'], {
    expect: 'awaiting_approval',
  })
  assert.equal(s.launch.reason, 'REVIEW_PLAN')
  assert.equal(calls.length, 1)
  assert(!s.project.source)
})
test('CI paths use a separate controlled plan and remain unavailable to discovery', async (t) => {
  const file = '.github/workflows/verify.yml'
  const { s, calls } = await run(t, `请明确修改 ${file} 添加诊断信息`, [file], {
    expect: 'awaiting_approval',
  })
  assert.equal(s.launch.reason, 'REVIEW_PLAN')
  assert.equal(calls.length, 1)
})
for (const file of ['package.json', '.github/workflows/verify.yml'])
  test(`authorized plan reaches user merge for ${file}`, async (t) => {
    const { s, workspacePath } = await run(t, `明确修改 ${file} 添加一个字段`, [file], { approve: true })
    assert.deepEqual(s.project.files, [file])
    assert.equal(
      await readFile(path.join(workspacePath, file), 'utf8'),
      file.endsWith('.json') ? '{}' : 'name: previous\n'
    )
  })
test('paid conversation binds the quote and budget before a planner or writer runs', async (t) => {
  const { s, calls } = await run(t, '修复登录按钮', [button], { paid: true })
  assert.equal(calls.length, 2)
  assert.equal(s.grants.length, 1)
  assert.equal(s.policy.budgets.maxCost.amount, 2)
})
test('too little budget prevents even the first remote call', async (t) => {
  const { s, calls } = await run(t, '修复登录按钮', [button], {
    paid: true,
    budget: 0.000001,
    expect: 'blocked',
  })
  assert.equal(s.blockedReason, 'BUDGET_EXCEEDED')
  assert.equal(s.budgetReason, 'COST_LIMIT')
  assert.equal(calls.length, 0)
})
test('partial builds keep existing imports external but reject unresolved new imports', async () => {
  const before = "import {y} from './helper'; export const x=y"
  const files = { [a]: `${before}+1` }
  const previous = { [a]: before }
  const result = await buildModules(files, [a], undefined, { previous })
  assert.equal(result.status, 'passed')
  assert.equal(result.partial, true)
  assert.equal((await buildModules(files, [a])).status, 'failed')
  assert.equal(
    (await buildModules({ [a]: before.replace('helper', 'new') }, [a], undefined, { previous })).status,
    'failed'
  )
})
test('the isolated compiler rejects a type mismatch, not just malformed syntax', async () => {
  const task = {
    orchestration: { planning: { conversationExecution: true }, project: {} },
  } as unknown as JobRecord
  const result = await checkCandidate(
    { writeScope: [a] },
    { status: 'succeeded' },
    { [a]: 'export const x:string=3' },
    task
  )
  assert.equal(result.status, 'failed')
  assert.match(result.targetChecks?.find((c) => c.kind === 'type')?.detail ?? '', /TS2322/)
})

for (const command of [
  '修改 src/Queue.ts，不需要独立复核。',
  '修改 src/Queue.ts，无需其他工友复核。',
  '修改 src/Queue.ts，提示改为“需要独立复核”。',
  '修改 src/Queue.ts，现在动手。',
]) {
  test(`one worker executes directly and waits for manual merge / ${command}`, async (t) => {
    const { calls, s, workspacePath } = await run(t, command, [queue])
    assert.equal(s.status, 'awaiting_merge_approval')
    assert.equal(await readFile(path.join(workspacePath, queue), 'utf8'), 'export const x = 1\n')
    assert.equal(s.documents[queue], 'export const x = 2\n')
    assert.equal(s.planning.independentReview, false)
    assert.equal(s.reviews?.length ?? 0, 0)
    assert.deepEqual(
      calls.map((call) => call.kind),
      ['execution']
    )
    assert.equal(s.decisionTier, 'L0')
  })
}

for (const phrase of [
  '请另一位工友复核',
  '请另一个工友复核',
  '请其他工友复核',
  '另一位工友必须复核',
  '需要独立复核',
]) {
  test(`a distinct worker reviews the change and the requirement survives restart / ${phrase}`, async (t) => {
    const { s, reload } = await run(t, `修改 ${button}，${phrase}。`, [button], { reviewer: true })
    assert.equal(s.decisionTier, 'L2')
    assert.equal(s.planning.independentReview, true)
    assert.equal(s.planning.requestedReviewer, undefined)
    const review = s.reviews.at(-1)
    assert(review?.passed)
    assert.notEqual(review.agentId, s.assignments[s.plan.nodes[0].id])
    const saved = await reload()
    assert.equal(saved.planning.independentReview, true)
    assert.equal(saved.reviews.at(-1)?.agentId, review.agentId)
  })
}
test('named review is performed by the requested second worker when planner omits the reviewer', async (t) => {
  const { s, reload } = await run(t, `修改 ${button}，让 codex 复查`, [button], { reviewer: true })
  assert.equal(s.decisionTier, 'L2')
  assert.equal(s.planning.requestedReviewer, 'codex')
  assert.equal(s.reviews.at(-1)?.agentId, 'codex')
  assert.equal(s.reviews.at(-1)?.passed, true)
  assert.equal(s.assignments[s.plan.nodes[0].id], 'dsh')
  assert.equal((await reload()).planning.requestedReviewer, 'codex')
})

for (const native of ['paid', 'acp'] as const)
  test(`L0 first-plan rechecks channel revision and consumes native ${native} consent before launch`, async (t) => {
    const { calls, s } = await run(t, '修改 src/api.ts 里的 x 为 2', [a], {
      native,
      paid: native === 'paid',
    })
    assert.equal(s.decisionTier, 'L0')
    assert.equal(calls.length, 1)
    assert.equal(s.documents[a], 'export const x = 2\n')
    assert.deepEqual(s.authorizedApis, [native === 'paid' ? 'dsh' : 'codex'])
    if (native === 'acp') assert.equal(s.acpBindings, undefined) // private binding never returned via HTTP
  })

test('paid native L0 retains only its initial cap while waiting for the separate desktop test approval', async (t) => {
  const { s, calls, card } = await run(t, '修改 src/api.ts 里的 x 为 2', [a], {
    native: 'paid',
    paid: true,
    tests: true,
  })
  assert.equal(s.decisionTier, 'L0')
  assert.equal(calls.length, 1)
  assert.equal(card.cost.ceiling, 2)
  assert(
    card.targeted.some(
      (c: { kind: string; passed: boolean; tests: number }) =>
        c.kind === 'companion' && c.passed && c.tests === 1
    )
  )
})

test('explicit new unit draft creates one absent sibling, performs V1 and waits for writeback', async (t) => {
  const testFile = 'src/api.test.ts'
  const { s, calls, card, workspacePath } = await run(
    t,
    '给 src/api.ts 里的导出辅助函数补一条单元测试',
    [testFile],
    { draftUnit: true }
  )
  assert.equal(s.decisionTier, 'L0')
  assert.equal(s.verificationTier, 'V1')
  assert.deepEqual(s.project.files, [testFile])
  assert.match(calls[0].prompt, /测试须调用实际实现.*断言不可相互矛盾/)
  assert.doesNotMatch(calls[0].prompt, /isWellFormed\(/)
  assert.doesNotMatch(calls[0].prompt, /孤立代理|合法代理对|降级分支/)
  assert.match(calls[0].prompt, /node:test.*node:assert\/strict.*第三方/)
  assert.equal(s.project.baseline[testFile], null)
  assert.equal(calls.length, 1)
  assert.ok(card.targeted.some((c: { kind: string }) => c.kind === 'type'))
  assert.ok(!card.targeted.some((c: { kind: string }) => c.kind === 'companion'))
  await assert.rejects(readFile(path.join(workspacePath, testFile)), { code: 'ENOENT' })
})
test('an existing test is not opened as a new draft', async (t) => {
  const { s, workspacePath, calls } = await run(
    t,
    '给 src/api.ts 里的导出辅助函数补一条单元测试',
    ['src/api.test.ts'],
    { draftUnit: true, existing: true, expect: 'awaiting_approval' }
  )
  assert.ok(!s.project.source)
  assert.equal(
    await readFile(path.join(workspacePath, 'src/api.test.ts'), 'utf8'),
    '// private existing test'
  )
  assert.ok(calls.every((req) => req.kind === 'planner' && !req.prompt.includes('private existing test')))
})

test('unlocated existing edits stop before a planner can invent a file', async (t) => {
  for (const command of [
    '帮我把气压报警的铃声改短一点，不要创建新文件',
    '脚踏板踩一下就响两回，让它只响一次吧',
    '请修改“新建文件”那几个字的颜色',
  ]) {
    await assert.rejects(run(t, command, ['chime.js'], { expect: 'awaiting_approval' }), {
      code: 'FILE_LOCATION_REQUIRED',
    })
  }
})

test('a fallback plan cannot invent an implementation outside the matched candidates', async (t) => {
  const { s, calls } = await run(t, '修复登录按钮一直闪烁的问题', ['chime.js'], { expect: 'blocked' })
  assert.equal(s.blockedReason, 'FILE_LOCATION_REQUIRED')
  assert.ok(!s.project)
  assert.ok(calls.every((req) => req.kind === 'planner'))
})

test('an explicit request for a new file still accepts a proposed path for review', async (t) => {
  const { s } = await run(t, '新建一个用于修改车速上限的文件', ['limit.js'], { expect: 'awaiting_approval' })
  assert.deepEqual(s.project.files, ['limit.js'])
  assert.ok(!s.project.source)
})
