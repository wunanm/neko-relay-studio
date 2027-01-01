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
import {
  missingEditTarget,
  needsUnitReview,
  newUnitTarget,
  reviewedScope,
  scopeGuidance,
} from './scopeHints.mts'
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

test('creation words in a feature name or existing defect never opt in to invented paths', () => {
  const valid = ['src/Valid.ts']
  for (const command of [
    '修复拆分页面里创建按钮的颜色',
    '拆分以后两个模块的说明文字太小，调大字号',
    '拆分运费和计价两个模块，禁止新增文件',
    '修复现有页面点击创建按钮时闪退的错误',
    'Fix the build error in the existing project.',
    '修复现有项目点击新建文件时的崩溃',
    '新建文件按钮点了没反应，修一下',
    '新建文件时，弹窗需要居中',
    '在旧界面点击创建文件，修复应用崩溃',
    '创建订单页面的字太小，请放大',
    '把创建脚本的错误文案改成红色',
    '弹框里添加一个红色提示',
    '修改提示为“新建一个文件”',
    'Update the Create new file button.',
    'Build failed. Fix the existing script.',
    '修复导出逻辑，请不要新建文件',
  ]) {
    assert.ok(missingEditTarget(request(command, [])), command)
    const found = request(command, valid)
    assert.equal(missingEditTarget(found, valid), false, command)
    assert.ok(missingEditTarget(found, ['fake.js']), command)
    assert.ok(missingEditTarget(found, [...valid, 'fake.js']), command)
  }
})

test('explicit creation preserves reviewed proposals without granting automatic reads', () => {
  for (const command of [
    '拆分运费计算与发货明细两个模块，汇总明细需复用计价规则。请规划并行开发。',
    '请把结账流程拆成两个独立组件。',
    '帮我新建一个用于修改车速上限的文件',
    '在这个项目里新增一个处理时间的模块',
    '创建一个导出脚本，方便以后备份',
    '写一份项目说明文档',
    '给这个项目添加一张新的图标资源',
    '新建记录按钮点击事件的脚本',
    '新增一个文件用于记录错误和闪退',
    '修改现有入口，并新建一个配置文件',
    '从零搭建一个小工具',
    'Please create a new utility module.',
    'Write a standalone script to rename text files.',
    'Add a new file for the sample settings.',
    'Create a new file in the existing project.',
    'Add a separate module for button click errors.',
    'Build a small app to track my books.',
  ]) {
    const task = request(command, [])
    assert.equal(missingEditTarget(task), false, command)
    assert.equal(missingEditTarget(task, ['sample.js']), false, command)
    assert.equal(canAutoRead(task.orchestration, ['sample.js']), false, command)
  }
})

test('partial evidence cannot choose the opposite status even if the model picks its sole candidate', () => {
  const wrong = 'dawn/Engine.ts'
  const job = request('请修复“风机已停止”这条消息偶尔重复的问题。', [wrong])
  const s = job.orchestration
  s.decisionTier = 'L1'
  assert.ok(s.recon)
  s.recon.partial = true
  assert.ok(missingEditTarget(job))
  assert.ok(missingEditTarget(job, [wrong]))
  assert.equal(canAutoRead(s, [wrong]), false)
  assert.deepEqual(s.recon.candidatePaths, [wrong])
  s.planning.files = [wrong]
  assert.equal(missingEditTarget(job, [wrong]), false)
  const fresh = request('新建一个辅助模块', [wrong])
  assert.ok(fresh.orchestration.recon)
  fresh.orchestration.recon.partial = true
  assert.equal(missingEditTarget(fresh, ['fresh.ts']), false)
})

test('test preferences and script exceptions never grant arbitrary proposed implementation names', () => {
  for (const preference of ['runCompanion', 'draftUnit'] as const) {
    const noMatch = request('修复打印时的卡顿', [])
    noMatch.orchestration.planning[preference] = true
    assert.ok(missingEditTarget(noMatch))
    const suite = request('给 decimal 补单测', ['lib/decimal.ts'])
    suite.orchestration.planning[preference] = true
    assert.equal(missingEditTarget(suite, ['lib/decimal.test.ts']), false)
    assert.ok(missingEditTarget(suite, ['fake.js']))
  }
  const script = request('帮我加一个维护 npm 脚本', [])
  assert.equal(missingEditTarget(script, ['package.json']), false)
  assert.ok(missingEditTarget(script, ['fake.js']))
})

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
