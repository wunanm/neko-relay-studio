import { stepFixture, stateFixture, taskFixture } from './sparseFixture.mts'
import { required } from '../required.mts'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { previewSkill } from '../skills.mts'
import assert from 'node:assert/strict'
import { presentationOnly, reuseIntegration, webHints } from './staticWeb.mts'
import { advance } from './graph.mts'
import { nativePrompt } from './native.mts'
import { continuation, contractHash } from './nativeContext.mts'

const page = (rule: string) =>
  '<head><style>/* layout */ .title{width:80px}' +
  rule +
  '</style><script src="main.js"></script></head><p>Demo</p>'
const old = page('.artist{color:#777}')
const fixed = page('#list :is(.artist,small){color:#555}')
test('static / narrow colour recognition leaves structural and script changes for integration', () => {
  assert.equal(presentationOnly('index.html', old, fixed), true)
  assert.equal(
    presentationOnly('index.html', '<head></head>', '<head>\n<style>small{color:#555}</style>\n</head>'),
    true
  )
  assert.equal(presentationOnly('theme.css', 'p{width:5px;color:#aaa}', 'p{width:5px;color:#111}'), true)
  for (const bad of [
    fixed.replace('80px', '90px'),
    fixed.replace('main.js', 'other.js'),
    fixed.replace('Demo', 'changed'),
    page('.artist{display:none;color:#555}'),
    page('.artist{background:url(x)}'),
    old,
  ])
    assert.equal(presentationOnly('index.html', old, bad), false)
  assert.equal(presentationOnly('script.js', 'p{color:#aaa}', 'p{color:#eee}'), false)
})

function scenario() {
  const a = { id: 'a', writeScope: ['index.html'], dependsOn: [], duty: 'frontend' }
  const b = { id: 'b', writeScope: ['main.js'], dependsOn: ['a'], duty: 'integrator' }
  const files = { 'main.js': 'render()' }
  const initial = {
    status: 'running',
    planVersion: 1,
    planning: { native: true },
    plan: { nodes: [a, b], strategy: 'team' },
    policy: { automation: {} },
    project: { test: 'auto', engineering: true, suite: { cases: [{ kind: 'browser' }] } },
    invocations: [],
    assignments: { a: 'cat', b: 'codex' },
    decisions: [],
    repairCheckpoint: {
      round: 1,
      planVersion: 1,
      nodeIds: ['a'],
      attempts: { a: '1', b: '2' },
      reason: 'browser_test',
    },
    repairs: [{ round: 1, nodeIds: ['a', 'b'], feedback: '文字对比度不足' }],
    nodeStates: {
      a: { status: 'succeeded', currentAttemptId: '3' },
      b: { status: 'pending', repairRound: 1 },
    },
    attempts: [
      { id: '1', nodeId: 'a', agentId: 'cat', status: 'succeeded', files: { 'index.html': old } },
      { id: '2', nodeId: 'b', agentId: 'codex', status: 'succeeded', files },
    ],
    outputs: { a: { files: { 'index.html': fixed } }, b: { files: { ...files } } },
  }
  const resultWithOptions: typeof initial & {
    revisionHistory?: { kind: string; checkpointRound: number; rerun: string[]; kept: string[] }[]
    project: { source?: Record<string, string>; references?: string[] }
    nodeStates: { b: { currentAttemptId?: string } }
    repairs: { round: number; nodeIds: string[]; feedback: string; reused?: string[] }[]
    documents?: Record<string, string>
  } = initial
  return resultWithOptions
}

test('static / image sizing needs browser evidence and unchanged geometry-independent JS', () => {
  const rule =
    '.card button.cover{display:block;width:100%;height:auto;min-width:0;aspect-ratio:1;overflow:hidden}'
  const next = page(`.artist{color:#777}${rule}`)
  assert.equal(presentationOnly('index.html', old, next), false)
  for (const bad of ['width:0', 'width:1px', 'display:none', 'width:var(--w)'])
    assert.equal(presentationOnly('index.html', old, next.replace('width:100%', bad), true), false)
  for (const js of ['render()', 'x.getBoundingClientRect()']) {
    const s = scenario()
    s.repairs[0].feedback = '图片被压缩'
    s.outputs.a.files['index.html'] = next
    s.outputs.b.files['main.js'] = js
    Object.assign(s.attempts[1].files, { 'main.js': js })
    s.revisionHistory = [{ kind: 'repair', checkpointRound: 1, rerun: ['a', 'b'], kept: [] }]
    reuseIntegration(stateFixture(s), 'now')
    assert.equal(s.nodeStates.b.status, js === 'render()' ? 'succeeded' : 'pending')
    assert.deepEqual(s.revisionHistory[0].kept, js === 'render()' ? ['b'] : [])
  }
  const hints = webHints(
    {
      references: ['base.css'],
      source: { 'base.css': 'p{color:red}button:has(svg){width:25px}#panel{height:280px;overflow:hidden}' },
    },
    stepFixture(scenario().plan.nodes[0]),
    {}
  )
  assert.deepEqual(required(hints, 'hints').clippedContainers, ['#panel'])
  assert.deepEqual(required(hints, 'hints').fixedSizeSelectors, ['button:has(svg){width:25px}'])
})

test('static / reuse original attempt but force candidate through tests again', () => {
  const s = scenario()
  reuseIntegration(stateFixture(s), 'now')
  assert.equal(s.nodeStates.b.currentAttemptId, '2')
  assert.equal(required(advance(stateFixture(s)), 'advance').status, 'testing')
  assert.equal(required(s.documents, 's.documents')['index.html'], fixed)
  assert.equal(required(s.documents, 's.documents')['main.js'], 'render()')
  assert.deepEqual(s.repairs[0].reused, ['b'])
  for (const change of [
    (s: { outputs: { b: { files: Record<string, string> } } }) => {
      s.outputs.b.files['main.js'] = 'other()'
    },
    (s: ReturnType<typeof scenario>) => {
      s.assignments.b = 'other'
    },
    (s: { project: { test: unknown; live?: boolean } }) => {
      s.project.live = true
    },
    (s: { repairCheckpoint: { nodeIds: unknown[] } }) => s.repairCheckpoint.nodeIds.push('b'),
    (s: ReturnType<typeof scenario>) => s.planVersion++,
    (s: { outputs: { a: { files: Record<string, string> } } }) => {
      s.outputs.a.files['index.html'] = `${fixed}<div></div>`
    },
    (s: { repairs: { round: number; rollbackRound?: number }[] }) => {
      s.repairs[0].rollbackRound = 1
    },
  ]) {
    const altered = scenario()
    change(altered)
    reuseIntegration(stateFixture(altered), 'now')
    assert.equal(altered.nodeStates.b.status, 'pending')
  }
})

test('static / compact data hints and visual rework preserve title mismatches without hardcoded project names', () => {
  const s = scenario()
  const [a, b] = s.plan.nodes
  s.project.source = {
    'labels.js': 'const titles=["First","Second"]',
    'items.js': '[{title:"First"},{title:"Third"}]',
    'base.css': '.artist{color:#888}',
    'index.html': old,
  }
  s.project.references = ['labels.js', 'items.js', 'base.css']
  const task = taskFixture({ command: 'Create a demo', orchestration: s })
  assert.deepEqual(required(webHints(s.project, stepFixture(a), {}), 'webHints').lightText, ['.artist'])
  assert.match(nativePrompt(task, stepFixture(a)), /禁止任何终端/)
  const skill = previewSkill(
    readFileSync(new URL('../../../docs/skills/web-review/SKILL.md', import.meta.url), 'utf8')
  )
  assert.deepEqual(skill.warnings, [])
  for (const node of [a, b]) {
    for (const names of [[], ['unrelated']]) {
      assert.doesNotMatch(
        nativePrompt(task, stepFixture(node), undefined, names),
        /clippedContainers|lightText|titleMismatch|竖排|浅灰/
      )
    }
  }
  const names = [skill.name]
  assert.match(nativePrompt(task, stepFixture(a), undefined, names), /lightText/)
  const prompt = nativePrompt(task, stepFixture(b), undefined, names)
  const delta = continuation(
    nativePrompt(task, stepFixture(b), 'change title', names),
    required(contractHash(prompt), 'contract hash')
  )
  assert.match(delta, /Second/)
  assert.match(delta, /Third/)
  assert.doesNotMatch(delta, /Create a demo/)
  s.project.source['items.js'] = '[{title:"First"},{title:"Second"}]'
  assert.equal(webHints(s.project, stepFixture(b), {})?.titleMismatch, undefined)
})
