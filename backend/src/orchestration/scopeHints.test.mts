import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { JobRecord, JobState, StepSpec } from '../contracts.mjs'
import { invalidateCodeIndex, locateCode } from './codeIndex.mts'
import { canAutoRead } from './executionScope.mts'
import { nativePrompt } from './native.mts'
import { planningPrompt } from './planner.mts'
import { newUnitTarget, reviewedScope, scopeGuidance } from './scopeHints.mts'
import { triagePrompt } from './tieredPlan.mts'
import { toolExchange } from './toolExchange.mts'

function task(command: string, candidatePaths: string[], references: string[] = []) {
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
        runCompanion: true,
        team: { size: 1, roles: {}, members: ['test'] },
      },
      recon: { candidatePaths, candidateHints: candidatePaths.map((path) => ({ path, score: 10 })) },
      policy: { budgets: { maxCalls: 8 }, approval: { merge: 'required' } },
      invocations: [],
      launch: { autoStart: true, binding: 'test' },
      decisionTier: 'L2',
    },
  } as unknown as JobRecord
}
test('complete identifiers and quoted file paths improve ranking but never override exclusions', async (t) => {
  const key = 'isolated-editor-test'
  t.after(() => invalidateCodeIndex(key))
  const files = [
    'src/controls/Entry.tsx',
    'src/display/File.tsx',
    'src/Other.ts',
    'src/hidden/Save.ts',
    'src/.env',
  ]
  const read = async (path: string) => {
    assert(!path.includes('hidden') && !path.includes('.env'))
    return path === files[0]
      ? 'const view = <button disabled={ui.sendingAttachment} onClick={onClick} />'
      : 'const onClick = 1'
  }
  const find = (query: string, excludes: string[] = ['src/hidden/']) =>
    locateCode(key, files, query, excludes, read, performance.now() + 500)
  const found = await find('修改附件按钮，sendingAttachment 时禁用。onClick')
  assert.equal(found[0].path, files[0])
  assert(found[0].matchedLiterals?.includes('sendingAttachment'))
  const exact = await find('修复 src/Other.ts 的上传按钮，忽略 src/hidden/Save.ts')
  assert.equal(exact[0].path, files[2])
  assert(!exact.some((h) => h.path.includes('hidden')))
  const excluded = await find('修复 src/Other.ts 的上传按钮', ['src/hidden/', files[2]])
  assert(!excluded.some((h) => h.path === files[2]))
})
test('unambiguous test-only hints derive a sibling without expanding read or write consent', () => {
  const source = 'src/helper.mts',
    testFile = 'src/helper.test.mts'
  for (const t of [task('给 helper 补单元测试', [source]), task('给 src/helper.mts 补单测', [], [source])]) {
    assert.deepEqual(reviewedScope(t), { kind: 'test', file: testFile })
    assert(planningPrompt(t).includes(testFile))
    assert.equal(canAutoRead(t.orchestration, [testFile]), false)
    assert.deepEqual(t.orchestration.planning.files, [])
    assert(!triagePrompt(t).includes(testFile))
    t.orchestration.planning.forbiddenPaths = ['src/']
    assert.equal(reviewedScope(t), undefined)
  }
  assert.equal(reviewedScope(task('给 helper 补单测', [source, 'other/helper.ts'])), undefined)
  assert.equal(reviewedScope(task('修复 helper 并补单元测试', [source])), undefined)
  assert.equal(
    reviewedScope(task('给 helper 补单测', [source, 'src/helper.spec.mts']))?.file,
    'src/helper.spec.mts'
  )
})
test('implicit package scripts stay in the controlled plan and cannot receive automatic scope', () => {
  const request = task('新增 npm 脚本命令来检查依赖', ['src/script.ts'])
  assert.equal(reviewedScope(request)?.kind, 'manifest')
  assert(scopeGuidance(request)[0].includes('package.json'))
  assert.equal(canAutoRead(request.orchestration, ['package.json']), false)
  request.orchestration.planning.forbiddenPaths = ['package.json']
  assert.equal(reviewedScope(request), undefined)
})
function lastTurn(action: string, receipt: object, remaining = 1) {
  const messages = [
    { role: 'user', content: 'edit' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'c', function: { name: action, arguments: '{"path":"mod.ts"}' } }],
    },
    { role: 'tool', tool_call_id: 'c', content: JSON.stringify(receipt) },
  ]
  const state = {
    planning: { native: true, conversationExecution: true, runCompanion: true },
    project: { files: ['mod.ts'], baseline: { 'mod.ts': 'prev' } },
    functionHistory: { w: { key: 'abc', messages } },
    invocations: [{ id: 'one' }, { id: 'current' }],
    policy: { budgets: { maxCalls: remaining + 1 } },
  } as unknown as JobState
  return toolExchange(state, { id: 'w', writeScope: ['mod.ts'] } as StepSpec, 'edit', 'abc', 'current')
}
test('a final summary requires matching save receipts for all assigned files', () => {
  const complete = lastTurn('replace', { saved: 'mod.ts', bytes: 4 })
  assert.equal(complete.tools.length, 0)
  assert.match(complete.messages[0].content, /本轮仅总结/)
  for (const ex of [
    lastTurn('read_file', { saved: 'mod.ts' }),
    lastTurn('replace', { saved: 'other.ts' }),
    lastTurn('replace', { error: 'no' }),
  ]) {
    assert.deepEqual(
      ex.tools.map((t) => t.function.name),
      ['submit_replace']
    )
  }
  const pending = lastTurn('search', {}, 3)
  assert(!pending.tools.some((t) => t.function.name === 'list_files'))
  assert(pending.tools.some((t) => t.function.name === 'read_file'))
})

test('cold queries give matching directories a read before generic files fill the queue', async (t) => {
  const key = 'cold-matching-directory'
  t.after(() => invalidateCodeIndex(key))
  const source = 'packages/protocol/rules.mts'
  const files = Array.from({ length: 36 }, (_, i) => `src/test${i}/attachment.test.ts`)
  const calls: string[] = []
  const result = await locateCode(
    key,
    [...files, source],
    'protocol attachment validation',
    [],
    async (name) => {
      calls.push(name)
      return name === source ? 'export function validateAttachment() {}' : ''
    },
    performance.now() + 500
  )
  assert(calls.indexOf(source) >= 0 && calls.indexOf(source) < 6)
  assert(result.some((h) => h.path === source && h.matchedSymbols?.includes('validateAttachment')))
})

test('direct tasks receive bounded approved snapshots and consistent validation instructions', () => {
  const t = task('只补单测', [])
  const s = t.orchestration
  const names = ['a.ts', 'b.ts', 'c.ts']
  const node = {
    id: 'edit',
    writeScope: names,
    dependsOn: [],
    goal: 'code',
    duty: 'developer',
  } as unknown as StepSpec
  s.project = {
    files: names,
    references: ['ref.ts'],
    baseline: {},
    source: {
      'a.ts': 'A'.repeat(9000),
      'b.ts': 'B'.repeat(10000),
      'c.ts': 'C'.repeat(1200),
      'ref.ts': 'readOnlySymbol',
      'private.ts': 'secretValue',
    },
  } as unknown as JobState['project']
  const prompt = nativePrompt(t, node)
  assert(!prompt.includes('运行项目已有的相关测试'))
  assert.match(prompt, /宿主负责/)
  const original = toolExchange(s, node, prompt, 'test').messages[0].content
  assert(original.includes('AAAA') && original.includes('CCCC') && original.includes('readOnlySymbol'))
  assert(!original.includes('BBBB') && !original.includes('secretValue'))
  assert.equal(lastTurn('replace', { saved: 'mod.ts', bytes: 4 }, 2).tools.length, 0)
})

test('history-based unit names are plan suggestions only, require a unique user reference and honor exclusions', () => {
  const src = 'src/format.mts',
    file = 'src/format.test.mts'
  const item = task('按最近问答补齐分支并加个单测', [src, 'src/alt.mts', 'src/helperTest.mts'])
  const history = [
    { sender: 'user', text: '看看 src/format.mts 的格式化逻辑' },
    { sender: 'someone', text: '改 src/alt.mts' },
  ]
  item.orchestration.context = { conversation: { history } } as JobState['context']
  assert(scopeGuidance(item)[0].includes(JSON.stringify([src, file])))
  assert(!triagePrompt(item).includes(file))
  assert(!canAutoRead(item.orchestration, [file]))
  history.push({ sender: 'user', text: '也看看 src/alt.mts' })
  assert.deepEqual(scopeGuidance(item), [])
  history.pop()
  item.orchestration.planning.forbiddenPaths = [file]
  assert.deepEqual(scopeGuidance(item), [])
})

test('test creation needs explicit opt-in, a single eligible subject and final review', () => {
  const t = task('给 helper 辅助函数补充泛型空值报错的单元测试', ['lib/helper.mts'])
  const p = t.orchestration.planning
  p.runCompanion = false
  assert.equal(newUnitTarget(t), undefined)
  p.draftUnit = true
  assert.equal(newUnitTarget(t), 'lib/helper.test.mts')
  p.runCompanion = true
  assert.equal(newUnitTarget(t), undefined)
  p.runCompanion = false
  p.forbiddenPaths = ['lib/']
  assert.equal(newUnitTarget(t), undefined)
  p.forbiddenPaths = []
  t.command = '不要给 helper 补充单元测试'
  assert.equal(newUnitTarget(t), undefined)
  t.command = '给 helper 补充单元测试'
  t.orchestration.recon?.candidatePaths.push('other/helper.mts')
  assert.equal(newUnitTarget(t), undefined)
})

test('type repair pinpoints a long assigned output and excludes stale sources and sibling data', () => {
  const t = task('改按钮显示状态', ['src/Button.tsx'])
  const s = t.orchestration
  const file = 'src/Button.tsx'
  const previous = `${'// page\n'.repeat(510)}const pending=<UnboundComponent />\n`
  Object.assign(s, {
    project: { files: [file], source: { [file]: 'STALE_INPUT' }, baseline: { [file]: 'abc' } },
    functionHistory: { w: { key: 'test', messages: [{ role: 'assistant', content: '上次已提交' }] } },
    repairs: [{ feedback: `${file} TS2304 (511,16)` }],
    outputs: { w: { files: { [file]: previous, 'other.ts': 'PRIVATE_SIBLING' } } },
    nodeStates: { w: { repairRound: 1 } },
    invocations: [],
  })
  const node = { id: 'w', writeScope: [file] } as StepSpec
  const response = toolExchange(s, node, '修复类型错误', 'test')
  const text = JSON.stringify(response.messages)
  assert.match(text, /UnboundComponent/)
  assert.doesNotMatch(text, /STALE_INPUT|PRIVATE_SIBLING/)
})

test('unknown narrowing includes the throw helper declaration and excludes stale sources and sibling data', () => {
  const t = task('改按钮显示状态', ['src/Button.tsx'])
  const s = t.orchestration
  const file = 'src/Button.tsx'
  const previous = `${'// page\n'.repeat(510)}const stop = (): never => {\n throw Error()\n}\nif(typeof value !== 'string') stop()\nvalue.trim()\n`
  Object.assign(s, {
    project: { files: [file], source: { [file]: 'STALE_INPUT' }, baseline: { [file]: 'abc' } },
    functionHistory: { w: { key: 'test', messages: [{ role: 'assistant', content: '上次已提交' }] } },
    repairs: [{ feedback: `${file} TS18046 (515,1)` }],
    outputs: { w: { files: { [file]: previous, 'other.ts': 'PRIVATE_SIBLING' } } },
    nodeStates: { w: { repairRound: 1 } },
    invocations: [],
  })
  const node = { id: 'w', writeScope: [file] } as StepSpec
  const response = toolExchange(s, node, '修复类型错误', 'test')
  const text = JSON.stringify(response.messages)
  assert.match(text, /const stop =/)
  assert.doesNotMatch(text, /STALE_INPUT|PRIVATE_SIBLING/)
})

test('repair round replaces stale tool replies with the checked owner files and diagnostic', () => {
  const state = task('更新模块', ['a.ts', 'b.ts']).orchestration
  const messages = [
    { role: 'user', content: 'STALE_INPUT' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        { id: 'one', type: 'function', function: { name: 'replace', arguments: '{"path":"a.ts"}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'one', content: '{"saved":"a.ts"}' },
  ]
  const owner = `${'// test\n'.repeat(420)}export const marker=42`
  const node = { id: 'w', writeScope: ['a.ts', 'b.ts'] } as StepSpec
  for (const round of [1, 2, 3]) {
    const feedback = 'b.ts TS2367 (1,8)'
    Object.assign(state, {
      project: {
        files: node.writeScope,
        source: { 'a.ts': 'STALE_ORIGINAL' },
        baseline: { 'a.ts': 'hash', 'b.ts': 'hash' },
      },
      functionHistory: { w: { key: 'bound', messages } },
      planVersion: 1,
      invocations: [
        {
          id: 'prev',
          kind: 'execution',
          nodeId: 'w',
          planVersion: 1,
          repairRound: round - 1,
          status: 'failed',
          attemptId: 'attempt',
          reason: round === 3 ? 'DRAFT_CHECK_FAILED' : 'TYPE_CHECK_FAILED',
          native: { key: 'bound' },
        },
      ],
      attempts: [
        {
          id: 'attempt',
          status: 'failed',
          nodeId: 'w',
          files: { 'a.ts': owner, 'b.ts': 'assert(reader.value === 42)' },
        },
      ],
      outputs: {
        w: { files: { 'a.ts': owner, 'b.ts': 'assert(reader.value === 42)', 'other.ts': 'PRIVATE_SIBLING' } },
      },
      repairs: [{ feedback }],
      nodeStates: { w: { repairRound: round } },
    })
    const fixed = toolExchange(state, node, `修复 ${feedback}`, 'bound')
    assert.equal(fixed.messages.length, 1)
    const text = fixed.messages[0].content
    assert.match(text, /TS2367/)
    assert.match(text, /marker=42/)
    assert.match(text, /reader.value/)
    assert.doesNotMatch(text, /STALE_|PRIVATE_SIBLING|仍无成功保存回执的文件/)
    assert(!JSON.stringify(toolExchange(state, node, '授权已改变', 'other').messages).includes('marker=42'))
    assert.equal(messages[0].content, 'STALE_INPUT')
    const active = {
      ...state.invocations[0],
      id: 'active',
      repairRound: round,
      status: 'running',
    } as JobState['invocations'][number]
    state.invocations.push(active)
    assert.deepEqual(toolExchange(state, node, `修复 ${feedback}`, 'bound', 'active'), fixed)
    assert.deepEqual(
      toolExchange(state, node, `修复 ${feedback}`, 'bound').messages.slice(1),
      messages.slice(1)
    )
    state.invocations.pop()
    delete state.functionHistory
    assert.match(toolExchange(state, node, `修复 ${feedback}`, 'bound').messages[0].content, /marker=42/)
    assert(!toolExchange(state, node, '任务', 'other').messages[0].content.includes('marker=42'))
    state.planVersion = 2
    assert(!toolExchange(state, node, '任务', 'bound').messages[0].content.includes('marker=42'))
  }
})

test('repair round keeps a pending tool exchange within the same round and on legacy records', () => {
  const node = { id: 'w', writeScope: ['a.ts'] } as StepSpec
  const messages = [
    { role: 'user', content: 'active' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        { id: 'recent', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'recent', content: '{"text":"last read"}' },
  ]
  for (const invocations of [[{ id: 'now', nodeId: 'w', status: 'succeeded', repairRound: 2 }], []]) {
    const state = task('改动', ['a.ts']).orchestration
    Object.assign(state, {
      project: { files: node.writeScope, source: {}, baseline: { 'a.ts': 'hash' } },
      functionHistory: { w: { key: 'current', messages } },
      invocations,
      nodeStates: { w: { repairRound: 2 } },
      outputs: { w: { files: { 'a.ts': 'old revision' } } },
    })
    const current = toolExchange(state, node, '不应重发', 'current')
    assert.deepEqual(current.messages.slice(1), messages.slice(1))
    assert(!JSON.stringify(current.messages).includes('old revision'))
  }
})

test('test authoring distinguishes fixtures from outputs without prescribing a benchmark solution', () => {
  const file = 'src/encoding.test.mts'
  const goal = '补充超长字符串截断与代理对单测'
  const state = task(goal, [file]).orchestration
  Object.assign(state, { project: { source: {}, baseline: { [file]: null } }, invocations: [] })
  const text = toolExchange(state, { id: 'w', goal, writeScope: [file] } as StepSpec, goal, 'k').messages[0]
    .content
  assert.match(text, /输入.*输出.*单位/)
  assert.doesNotMatch(text, /孤立代理|合法代理对|isWellFormed\(|代理区间正则/)
})

test('repair highlights an unused declaration inside the full owner snapshot without exposing siblings', () => {
  const s = task('修正条件分支', ['a.ts']).orchestration
  const file = 'a.ts'
  const previous = `${'// context\n'.repeat(90)}function rejectItem() { throw Error() }\n`
  Object.assign(s, {
    project: { files: [file], source: { [file]: 'STALE' }, baseline: { [file]: 'abc' } },
    functionHistory: { w: { key: 'test', messages: [{ role: 'assistant', content: '上次已提交' }] } },
    repairs: [{ feedback: 'a.ts TS6133 (91,10)' }],
    outputs: { w: { files: { [file]: previous, 'other.ts': 'PRIVATE_SIBLING' } } },
    nodeStates: { w: { repairRound: 1 } },
    invocations: [],
  })
  const node = { id: 'w', writeScope: [file] } as StepSpec
  const text = toolExchange(s, node, '修复类型错误', 'test').messages[0].content
  assert.match(text, /"firstLine":91,"lines":\["function rejectItem/)
  assert.match(text, /完整文件/)
  assert.doesNotMatch(text, /STALE|PRIVATE_SIBLING/)
})
