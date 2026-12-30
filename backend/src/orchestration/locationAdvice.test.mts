import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { DraftInput, JobRecord } from '../contracts.mjs'
import { canAutoRead } from './executionScope.mts'
import { locationAdvice } from './locationAdvice.mts'
import { planningPrompt } from './planner.mts'
import { recon } from './recon.mts'
import { needsUnitReview, newUnitTarget, reviewedScope, scopeGuidance } from './scopeHints.mts'
import { triagePrompt } from './tieredPlan.mts'

function request(command: string, candidates: string[], references: string[] = []) {
  return {
    command,
    orchestration: {
      planning: {
        files: [],
        references,
        forbiddenPaths: [],
        native: true,
        engineering: true,
        proposeFiles: true,
        autoScopeLimit: 3,
        conversationExecution: true,
        team: { size: 1, roles: {}, members: ['test'] },
      },
      recon: { candidatePaths: candidates, candidateHints: candidates.map((path) => ({ path, score: 10 })) },
      policy: { budgets: { maxCalls: 8 }, approval: { merge: 'required' } },
      invocations: [],
      launch: { autoStart: true, binding: 'test' },
      decisionTier: 'L2',
    },
  } as unknown as JobRecord
}

test('both planning prompts identify an existing module suite across directories, not an invented sibling', () => {
  const source = 'packages/cart/discount.ts'
  const suite = 'server/checks/cart.spec.ts'
  const candidates = [source, 'bin/discountTest.ts', 'bin/build.test.ts', suite]
  const job = request('改进 cart 折扣逻辑，并在对应单测里补两个断言', candidates)
  const baseline = structuredClone(job)
  const advice = locationAdvice(job.command, candidates).join('\n')
  assert(advice.includes(suite))
  assert(!advice.includes('discountTest.ts') && !advice.includes('build.test.ts'))
  const plan = planningPrompt(job)
  assert(plan.includes(advice))
  assert.equal(JSON.parse(triagePrompt(job)).locationAdvice.join('\n'), advice)
  assert(!plan.includes('discount.test.ts') && !plan.includes('utils.test.mts'))
  assert.deepEqual(job, baseline)
  assert.equal(canAutoRead(job.orchestration, [source, suite]), false)
})

test('cross-directory test candidates suppress creation while preserving explicit review and ambiguity', () => {
  const source = 'lib/decimal.ts',
    suite = 'qa/decimal.spec.ts'
  const job = request('给 decimal 补单测', [source, suite])
  const p = job.orchestration.planning
  p.draftUnit = true
  assert.equal(newUnitTarget(job), undefined)
  assert.equal(reviewedScope(job)?.file, suite)
  p.forbiddenPaths = ['qa/']
  assert.equal(reviewedScope(job), undefined)
  assert(!planningPrompt(job).includes(suite))
  assert.equal(needsUnitReview(job), true)
  p.forbiddenPaths = []
  p.references = [suite]
  assert.equal(reviewedScope(job), undefined)
  p.references = []
  p.test = suite
  assert.equal(reviewedScope(job), undefined)
  assert(!JSON.parse(triagePrompt(job)).locationAdvice.join('\n').includes(suite))
  p.test = null
  job.orchestration.recon?.candidatePaths.push('other/decimal.test.ts')
  assert.equal(reviewedScope(job), undefined)
  assert.equal(newUnitTarget(job), undefined)
  assert.equal(needsUnitReview(job), true)
  assert(
    !locationAdvice(job.command, job.orchestration.recon?.candidatePaths ?? [])
      .join('\n')
      .includes(suite)
  )
})

test('a known forbidden suite omitted from recon does not authorize a new sibling', () => {
  const job = request('给 ratio 补单测', ['lib/ratio.ts'])
  const p = job.orchestration.planning
  p.draftUnit = true
  p.forbiddenPaths = ['checks/ratio.spec.ts']
  assert.equal(newUnitTarget(job), undefined)
  assert.equal(reviewedScope(job), undefined)
  assert.equal(needsUnitReview(job), true)
  assert(!planningPrompt(job).includes('lib/ratio.test.ts'))
})

test('a prior user mention and an existing cross-directory suite remain proposals and require approval', () => {
  const source = 'ui/components/toolbar.ts',
    suite = 'ui/tests/toolbar.spec.ts'
  const job = request('按前面说的修改并加单元测试', [source, suite])
  const state = job.orchestration
  state.planning.runCompanion = true
  state.context = {
    conversation: { history: [{ sender: 'user', text: `看看 ${source} 的行为` }] },
  } as unknown as typeof state.context
  assert(scopeGuidance(job)[0]?.includes(JSON.stringify([source, suite])))
  assert.equal(canAutoRead(state, [source, suite]), false)
  state.planning.forbiddenPaths = ['ui/tests/']
  assert.deepEqual(scopeGuidance(job), [])
})

test('comment examples belong to an existing script; the manifest is a reference only', () => {
  const source = 'scripts/prune-cache.ts'
  const job = request(
    '参考 package.json 的命令格式，给清理缓存脚本顶部的用法注释补一段命令行参数示例，不要改动任何配置文件',
    [source, 'package.json', 'scripts/prune-cache.test.ts'],
    ['package.json']
  )
  const s = job.orchestration
  const advice = locationAdvice(job.command, s.recon?.candidatePaths ?? [], s.planning.references).join('\n')
  assert(advice.includes(source))
  assert.match(advice, /只读/)
  assert(!advice.includes('package.json') && !advice.includes('.test.ts'))
  assert(planningPrompt(job).includes(advice))
  assert.equal(JSON.parse(triagePrompt(job)).locationAdvice.join('\n'), advice)
  assert.deepEqual(s.planning.files, [])
  assert.deepEqual(s.planning.references, ['package.json'])
})

test('a bounded discussion hint can identify an existing component without authorizing it or displacing an explicit request', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'neko-location-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'ui'))
  const target = 'ui/Picker.tsx',
    other = 'ui/MessageActions.tsx'
  const readonly = 'ui/Label.tsx'
  for (const file of [target, other, readonly, 'ui/Secret.tsx', 'ui/Excluded.tsx', 'ui/check.test.ts']) {
    await writeFile(
      join(dir, file),
      file === other ? 'export const MessageActions="附件正在读取"' : 'export const Entry = 1'
    )
  }
  const args = {
    workspacePath: dir,
    mode: 'smart',
    command: '按刚才的最小改动方案改',
    planning: {
      conversationExecution: true,
      autoScopeLimit: 3,
      files: [],
      references: [readonly],
      forbiddenPaths: ['ui/Excluded.tsx'],
      test: 'ui/check.test.ts',
    },
  } as Partial<DraftInput>
  const hint = `${'附件正在读取时禁用按钮。'.repeat(160)} 看看 ${target} 的处理。${'旧讨论'.repeat(240)}`
  const result = await recon(args, { conversationHint: hint })
  assert.equal(result.candidatePaths[0], target)
  assert.deepEqual(result.explicitPaths, [])
  assert.equal(result.requestedPaths, 0)
  const denied = await recon(args, {
    conversationHint: [
      readonly,
      'ui/Secret.tsx',
      'ui/Excluded.tsx',
      'ui/check.test.ts',
      'ui/Absent.tsx',
    ].join(' '),
  })
  assert(
    !denied.candidatePaths.some((f) =>
      [readonly, 'ui/Secret.tsx', 'ui/Excluded.tsx', 'ui/check.test.ts', 'ui/Absent.tsx'].includes(f)
    )
  )
  const direct = await recon(
    { ...args, command: `修改 ${target} 的按钮` },
    { conversationHint: `${other} 附件正在读取时禁用按钮` }
  )
  assert.equal(direct.candidatePaths[0], target)
})
