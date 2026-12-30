import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  effectiveHistory,
  executionIntent,
  executionPaths,
  executionScope,
  resolveReviewer,
} from '../../../packages/protocol/index.mts'
import type { JobRecord, PlanningSettings, ReconSnapshot } from '../contracts.mjs'
import { supportedReceipt } from './acceptance.mts'
import { invalidateCodeIndex, locateCode } from './codeIndex.mts'
import { parseTriage, routeDecision } from './decisionRouter.mts'
import { costSummary } from './executionProgress.mts'
import { allowedConversationWrites } from './executionScope.mts'
import { checkCandidate } from './project.mts'

const file = 'src/LoginButton.tsx'
const snapshot = {
  explicitPaths: [file],
  candidatePaths: [file],
  lineCounts: { [file]: 10 },
} as unknown as ReconSnapshot
const request = (command: string) => ({
  command,
  mode: 'smart',
  workspacePath: process.cwd(),
  planning: { ...executionScope(command), engineering: true, conversationExecution: true },
})
test('P0.9 general denials take precedence over positive clauses and references', () => {
  for (const s of [
    `先不要修改任何文件，只解释怎么修改 ${file}`,
    `不要改 ${file}`,
    `do not modify ${file}`,
    `改 ${file}，先别动代码，等我确认`,
    `我只是想知道怎么修改 ${file}`,
    `先给我方案，修改 ${file}`,
    `how do I change ${file}?`,
  ]) {
    const input = request(s)
    assert.equal(input.planning.autoScopeLimit, 0, s)
    assert.deepEqual(input.planning.files, [], s)
    assert.equal(routeDecision(input, snapshot).textOnly, true, s)
  }
  assert(executionIntent('不要读 src/，修改 a.ts').readRestricted)
  assert.equal(executionScope('禁止外发源码，修改 a.ts').autoScopeLimit, 0)
  assert.deepEqual(executionPaths('不需要修改 src/foo.ts，只改 src/a.ts').forbiddenPaths, ['src/foo.ts'])
  assert.deepEqual(executionScope(`只改 ${file}，其它文件不要动`).files, [file])
})
test('P0.9 directory exclusion survives L1, host snapshots, mixed casing and directory lookalikes', async () => {
  for (const phrase of [
    '禁止修改 src/ 目录下的任何文件，修复登录按钮',
    '不要动 SRC 目录，修复登录按钮',
    '别碰 src/**，修复登录按钮',
  ]) {
    const input = request(phrase)
    const p = input.planning as PlanningSettings
    assert.equal(allowedConversationWrites(p, [file]), false, phrase)
    assert.equal(allowedConversationWrites(p, ['src-old/LoginButton.tsx']), true)
    const raw = {
      route: 'routine_code',
      taskType: 'bug_fix',
      difficulty: 'low',
      writeScope: [file],
      needsIndependentReview: false,
      acceptance: ['ok'],
      why: 'test',
    }
    assert.equal(parseTriage(JSON.stringify(raw), snapshot, input), null)
    assert.equal(
      (
        await checkCandidate(
          { writeScope: [file] },
          { status: 'succeeded' },
          { [file]: 'export default 1' },
          { orchestration: { planning: p } } as JobRecord
        )
      ).reason,
      'WRITE_OUT_OF_SCOPE'
    )
  }
  assert(executionPaths(`禁止修改 src/，修改 ${file}`).conflict)
})
test('P0.10 spoken collaboration remains mandatory and ambiguous names stop', () => {
  for (const suffix of ['请独立复核', '让另一个人检查一下', '再让猫猫复查一遍', '交给猫猫看看']) {
    const command = `修复 ${file}，${suffix}`
    assert.equal(routeDecision(request(command), snapshot).decisionTier, 'L2', command)
    assert(executionIntent(command).requireIndependentReview)
  }
  const intent = executionIntent(`修改 ${file}，让猫猫复查`)
  const pool = [
    { id: 'a', name: '小龙' },
    { id: 'b', name: '猫猫' },
  ]
  assert.equal(resolveReviewer(intent, pool).reviewerId, 'b')
  assert(resolveReviewer(intent, [pool[0]]).problem)
  assert(resolveReviewer(intent, [...pool, { id: 'c', name: '猫猫' }]).problem)
})
test('P0.11 real syntax checks and receipts cannot be replaced by stale text proof', async () => {
  const task = {
    orchestration: { planning: { conversationExecution: true }, project: {} },
  } as unknown as JobRecord
  const check = (file: string, body: string) =>
    checkCandidate({ writeScope: [file] }, { status: 'succeeded' }, { [file]: body }, task)
  for (const [file, body] of [
    ['x.vue', '<template><div></template>'],
    ['x.vue', '<script>const =</script>'],
    ['x.yaml', 'jobs: [broken'],
    ['x.ts', 'export const s:string=null'],
    ['x.py', 'def broken(:'],
  ]) {
    const result = await check(file, body)
    assert.equal(result.status, 'failed', file)
    assert.equal(result.targetChecks?.at(-1)?.status, file.endsWith('.py') ? 'unavailable' : 'failed')
  }
  for (const [file, body] of [
    [
      'x.vue',
      '<template><div>{{msg}}</div></template><script setup lang="ts">const msg:string="hello"</script>',
    ],
    ['workflow.yml', 'name: sample'],
  ]) {
    const result = await check(file, body)
    assert.equal(result.status, 'succeeded', file)
    const checks = result.targetChecks ?? []
    assert(supportedReceipt(file, body, checks))
    assert(!supportedReceipt(file, `${body} `, checks))
    assert(
      !supportedReceipt(
        file,
        body,
        checks.filter((c) => c.kind === 'text')
      )
    )
  }
  const partial = await check('x.ts', "import {m} from './missing'; export const n=m()")
  assert.equal(partial.targetChecks?.at(-1)?.status, 'partial')
  assert.equal(partial.targetChecks?.at(-1)?.passed, false)
})
test('P0.12 a late content hit invalidates the warm result without punctuation changes', async () => {
  const key = 'late'
  let release = () => {}
  const latch = new Promise<void>((r) => {
    release = r
  })
  const search = (phrase: string) =>
    locateCode(
      key,
      ['src/Box.ts'],
      phrase,
      [],
      async () => {
        await latch
        return 'export const title="重新核对目录"'
      },
      performance.now() + 500
    )
  assert.deepEqual(await search('重新核对目录'), [])
  release()
  await delay(10)
  const hit = await search('重新核对目录')
  assert.equal(hit[0].path, 'src/Box.ts')
  assert.deepEqual(hit, await search('重新核对目录！'))
  invalidateCodeIndex(key)
  assert.deepEqual(
    await locateCode(
      key,
      ['src/Box.ts'],
      '重新核对目录',
      [],
      async () => 'export const title="已更改"',
      performance.now() + 150
    ),
    []
  )
})
test('P0.12 preview contains exactly the rows that will be sent', () => {
  const rows = Array.from({ length: 10 }, (_, id) => ({ id, text: '字'.repeat(3000) }))
  const result = effectiveHistory(rows)
  assert.deepEqual(
    result.map((r) => r.row.id),
    [3, 4, 5, 6, 7, 8, 9]
  )
  assert(result.every((r) => r.truncated))
  assert.equal(result.map((r) => r.excerpt).join('').length, 16000)
  assert.deepEqual(effectiveHistory(result.map((r) => r.row)), result)
})
test('P0.14 pending holds remain separate from actual charges and unknown charges', () => {
  const row = { phase: 'pending_usage', reservedCny: 0.5, estimatedCny: 0.1, billedCny: null }
  assert.deepEqual(
    costSummary(2, [
      row,
      { ...row, phase: 'usage_recorded' },
      { ...row, phase: 'released' },
      { ...row, phase: 'reconciled', billedCny: 0.23 },
      { ...row, reservedCny: null, estimatedCny: null },
    ]),
    { ceiling: 2, held: 0.5, estimated: 0.1, billed: 0.23, pending: 1, unknown: 1 }
  )
})

test('mixed membership counts monetary settlement separately from local call quotas', () => {
  const local = {
    invocationId: 'local',
    phase: 'usage_recorded',
    reservedCny: null,
    estimatedCny: null,
    billedCny: null,
  }
  const money = { ...local, invocationId: 'paid', reservedCny: 0.5, estimatedCny: 0.05 }
  for (const phase of ['pending_usage', 'pending_bill', 'unresolved']) {
    assert.deepEqual(
      costSummary(
        2,
        [
          local,
          { ...money, phase },
          { ...money, invocationId: 'settled', phase: 'reconciled', billedCny: 0.23 },
        ],
        [{ invocationId: 'local', unit: 'calls' }]
      ),
      { ceiling: 2, billed: 0.23, held: 0.5, estimated: 0, pending: 1, unknown: 0 }
    )
  }
  assert.equal(
    costSummary(
      2,
      [local],
      [
        { invocationId: 'local', unit: 'calls' },
        { invocationId: 'local', unit: 'CNY' },
      ]
    ).unknown,
    1
  )
})

test('P0.11 partial snapshots distinguish existing diagnostics from new or edited type failures', async () => {
  const name = 'src/partial.ts'
  const before = "import type { T } from './outside'\nexport const a: string = 1\nexport const title = 'old'"
  const baseline = { [name]: createHash('sha256').update(before).digest('hex') }
  const task = {
    orchestration: {
      planning: { conversationExecution: true },
      project: { source: { [name]: before }, baseline },
    },
  } as unknown as JobRecord
  const check = (source: string) =>
    checkCandidate({ writeScope: [name] }, { status: 'succeeded' }, { [name]: source }, task)
  const updated = before.replace('old', 'new')
  const result = await check(updated)
  assert.equal(result.status, 'succeeded')
  const report = result.targetChecks?.find((c) => c.kind === 'type')
  assert.equal(report?.status, 'partial')
  assert.equal(report?.passed, false)
  assert.match(report?.detail ?? '', /原始快照/)
  const comment = await check(`// Run locally\n// or preview\n${before}`)
  assert.equal(comment.status, 'succeeded')
  assert.equal(comment.targetChecks?.find((c) => c.kind === 'type')?.status, 'partial')
  const middle = await check(before.replace('export const a', '// Usage example\nexport const a'))
  assert.equal(middle.targetChecks?.find((c) => c.kind === 'type')?.status, 'partial')
  const shifted = await check(
    before.replace('export const a', 'export const label = "unchanged"\nexport const a')
  )
  assert.equal(shifted.targetChecks?.find((c) => c.kind === 'type')?.status, 'partial')
  for (const changed of [
    before.replace('export const a', '// changed\nexport const a').replace('= 1', '= 2'),
    before.replace('export const a', '/// <reference no-default-lib="true"/>\nexport const a'),
    updated.replace('= 1', '= 2'),
    `${updated}\nexport const b: number = null`,
    `// @ts-check\n${before}`,
  ]) {
    assert.equal((await check(changed)).reason, 'TYPE_CHECK_FAILED')
  }
  baseline[name] = 'incorrect snapshot'
  assert.equal((await check(updated)).reason, 'TYPE_CHECK_FAILED')
})

test('targeted / rejects newly orphaned local helpers and does not leak their names', async () => {
  const file = 'src/entry.mts'
  const source = 'function privateHelper() { return 4 }\nexport function use() { return privateHelper() }'
  const task = {
    orchestration: {
      planning: { conversationExecution: true },
      project: {
        source: { [file]: source },
        baseline: { [file]: createHash('sha256').update(source).digest('hex') },
      },
    },
  } as unknown as JobRecord
  const reply = await checkCandidate(
    { writeScope: [file] },
    { status: 'succeeded' },
    { [file]: source.replace('return privateHelper()', 'return 5') },
    task
  )
  assert.equal(reply.reason, 'TYPE_CHECK_FAILED')
  const issue = reply.targetChecks?.find((c) => c.kind === 'type')
  assert.match(issue?.detail ?? '', /TS6133 .*未被使用/)
  assert.doesNotMatch(issue?.detail ?? '', /privateHelper/)
})

test('P0.12 matching modules can surface symbols outside the first thousand files on a cold lookup', async () => {
  const key = 'cold-module'
  const target = 'modules/auth/Rules.ts'
  const names = [
    ...Array.from({ length: 1100 }, (_, i) => `lib/misc${i}.ts`),
    ...Array.from({ length: 18 }, (_, i) => `test/validateLogin${i}.test.ts`),
    'modules/auth/Keys.ts',
    target,
    'modules/auth/Forbidden.ts',
  ]
  const reads: string[] = []
  try {
    const hints = await locateCode(
      key,
      names,
      '补充 auth 模块 validateLoginToken 单测',
      ['modules/auth/Forbidden.ts'],
      async (file) => {
        reads.push(file)
        return file === target ? 'export function validateLoginToken() {}' : ''
      },
      performance.now() + 500
    )
    assert(reads.indexOf(target) >= 0 && reads.indexOf(target) < 32)
    assert(hints.some((h) => h.path === target && h.matchedSymbols?.includes('validateLoginToken')))
    assert(!reads.includes('modules/auth/Forbidden.ts'))
    assert(hints.length <= 12)
  } finally {
    invalidateCodeIndex(key)
  }
})

test('targeted / TS18046 suggests an explicit terminating guard and accepts the correction', async () => {
  const file = 'src/check.mts'
  const source =
    "export function clean(value: unknown) { if(typeof value !== 'string') throw Error(); return value.trim() }"
  const task = {
    orchestration: {
      planning: { conversationExecution: true },
      project: {
        source: { [file]: source },
        baseline: { [file]: createHash('sha256').update(source).digest('hex') },
      },
    },
  } as unknown as JobRecord
  const check = (guard: string) =>
    checkCandidate(
      { writeScope: [file] },
      { status: 'succeeded' },
      {
        [file]: source
          .replace('if(typeof', 'const stop=():never=>{throw Error()}; if(typeof')
          .replace('throw Error(); return', `${guard}; return`),
      },
      task
    )
  const bad = await check('stop()')
  assert.equal(bad.reason, 'TYPE_CHECK_FAILED')
  assert.match(bad.targetChecks?.find((c) => c.kind === 'type')?.detail ?? '', /TS18046 .*return/)
  const good = await check('return stop()')
  assert(good.targetChecks?.some((c) => c.kind === 'type' && c.passed))
})

test('targeted / explain TS2550 and TS2367 without hiding incompatible test code', async () => {
  const file = 'src/example.mts'
  const source = 'export const valid = (x:string) => x.length > 0'
  const task = {
    orchestration: {
      planning: { conversationExecution: true },
      project: {
        source: { [file]: source },
        baseline: { [file]: createHash('sha256').update(source).digest('hex') },
      },
    },
  } as unknown as JobRecord
  const check = (body: string) =>
    checkCandidate(
      { writeScope: [file] },
      { status: 'succeeded' },
      { [file]: `export const valid = (x:string) => ${body}` },
      task
    )
  const bad = await check('x.isWellFormed()')
  assert.equal(bad.reason, 'TYPE_CHECK_FAILED')
  assert.match(bad.targetChecks?.find((c) => c.kind === 'type')?.detail ?? '', /TS2550 .*ES2022/)
  const mismatch = await check('x === 12')
  assert.equal(mismatch.reason, 'TYPE_CHECK_FAILED')
  assert.match(mismatch.targetChecks?.find((c) => c.kind === 'type')?.detail ?? '', /TS2367 .*类型/)
  const unpaired = /[\uD800-\uDFFF]/u
  assert(!unpaired.test('a🚀😀b'))
  assert(unpaired.test('ok\uD800'))
  assert(unpaired.test('\uDC00ok'))
  const ok = await check(`!${unpaired}.test(x)`)
  assert(ok.targetChecks?.some((c) => c.kind === 'type' && c.passed))
})
