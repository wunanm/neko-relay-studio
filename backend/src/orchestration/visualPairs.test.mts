import { taskFixture, stateFixture } from './sparseFixture.mts'

import { required } from '../required.mts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { comparisonSchema, finishComparison, visualPrompt } from './visualComparison.mts'
import { reviewPairs } from './visualPairs.mts'
import { patchScript } from './integration.mts'
import { testOwners } from './repair.mts'

function example() {
  const project = {
    references: ['items.js', 'tiles.js'],
    files: ['home.html', 'bind.js'],
    source: {
      'items.js': '[{title:"Red apple"},{title:"Blue plum"},{title:"Cloud Hill"}]',
      'tiles.js': 'const captions=["Blue plum","Red apple","Quiet Hill"]',
    },
    suite: {
      cases: [{ id: 'one', title: 'Gallery' }] as {
        id: string
        title: string
        kind?: string
        file?: string
      }[],
    },
  }
  const initial = {
    project,
    plan: { nodes: [{ id: 'bind', duty: 'integrator', writeScope: ['bind.js'] }] },
    nodeStates: { bind: { status: 'succeeded' } },
    testResult: {
      status: 'passed',
      visual: { caseId: 'one', status: 'pending' },
      screenshots: [{ name: '桌面', caseId: 'one', issues: [] }],
      cases: [{ id: 'one' }],
    },
  }
  const resultWithOptions: typeof initial & {
    planning?: { visual: boolean; visualAgent: string }
    localCheckAt?: string
    testResult: { failure?: { paths: string[]; summary: string }; detail?: string }
  } = initial
  return resultWithOptions
}
const report = (observations: unknown) =>
  JSON.stringify({ target: 'gallery', desktop: 'grid', mobile: 'list', issues: [], observations })
const rows = ['Red apple', 'Blue plum'].map((title) => ({
  title,
  viewport: '桌面',
  seen: 'red or blue fruit in the grid',
  verdict: 'match',
}))
test('visual / detect reordered references, ignore incidental overlap and unchanged order', () => {
  const s = example()
  assert.deepEqual(
    reviewPairs(stateFixture(s)).map((p) => p.index),
    [1, 0]
  )
  assert.match(visualPrompt(taskFixture({ orchestration: s })), /Red apple/)
  assert.ok(comparisonSchema(stateFixture(s)).required.includes('observations'))
  s.project.source['tiles.js'] = 'const captions=["Red apple","Blue plum","Other Hill"]'
  assert.deepEqual(reviewPairs(stateFixture(s)), [])
  assert.ok(!comparisonSchema(stateFixture(s)).required.includes('observations'))
})
test('visual / incomplete image observations cannot auto-deliver', () => {
  for (const obs of [undefined, [], [rows[0], rows[0]], [{ ...rows[0], verdict: 'unverified' }, rows[1]]]) {
    const s = example()
    finishComparison(stateFixture(s), { id: 'c' }, report(obs))
    assert.equal(s.testResult.visual.status, 'not_run')
    assert.equal(s.testResult.status, 'failed')
  }
})
test('visual / wrong image goes to binding owner even when reviewer issues are empty', () => {
  const s = example()
  finishComparison(
    stateFixture(s),
    { id: 'c' },
    report([{ ...rows[0], seen: 'blue plum in first card', verdict: 'mismatch' }, rows[1]])
  )
  assert.deepEqual(
    testOwners(stateFixture(s), required(s.testResult.failure, 's.testResult.failure').paths),
    ['bind']
  )
  assert.match(required(s.testResult.detail, 's.testResult.detail'), /blue plum in first card/)
  const next = example()
  finishComparison(stateFixture(next), { id: 'c2' }, report(rows))
  assert.equal(next.testResult.visual.status, 'passed')
})
test('integration / atomic edits reject ambiguous, overlapping and stale segments', () => {
  assert.equal(
    patchScript('alpha beta', [
      { before: 'alpha', after: 'beta' },
      { before: 'beta', after: '$&' },
    ]),
    'beta $&'
  )
  assert.equal(patchScript('alpha', []), 'alpha')
  for (const edits of [
    [{ before: 'a', after: 'x' }],
    [{ before: 'missing', after: 'x' }],
    [
      { before: 'alp', after: 'y' },
      { before: 'lph', after: 'z' },
    ],
    [{ before: '', after: 'x' }],
  ])
    assert.equal(patchScript('alpha', edits), undefined)
})

test('visual / supplemental image is scoped, authenticated and does not replace either viewport', async () => {
  const { browserResult } = await import('./browserCases.mts')
  const { prepareComparison, compareImages } = await import('./visualComparison.mts')
  const { readFile } = await import('node:fs/promises')
  const s = example()
  s.planning = { visual: true, visualAgent: 'demo' }
  s.project.suite.cases[0].kind = 'browser'
  const capture = async ({
    viewport,
    detailTitles,
  }: {
    viewport: { name: string }
    detailTitles?: string[]
  }) => ({
    jpeg: Buffer.from(viewport.name),
    issues: [],
    detail: detailTitles?.length ? Buffer.from(detailTitles.join(',')) : undefined,
  })
  const run = () => browserResult(stateFixture(s), AbortSignal.timeout(1000), capture)
  const { images, result } = await run()
  assert.equal(result.screenshots.length, 2)
  assert.equal(images.size, 3)
  Object.assign(s, { testResult: result })
  prepareComparison(stateFixture(s))
  const task = taskFixture({ id: 'demo', orchestration: s })
  const verify = () =>
    compareImages(
      task,
      ['target'],
      (_: unknown, id: string) => images.get(id),
      async (paths: string[]) => Promise.all(paths.slice(1).map((f) => readFile(f, 'utf8')))
    )
  assert.deepEqual(await verify(), ['桌面', '手机', 'Red apple,Blue plum'])
  assert(
    'visual' in result && result.visual && typeof result.visual === 'object' && 'detailId' in result.visual
  )
  assert(typeof result.visual.detailId === 'string')
  images.set(result.visual.detailId, Buffer.from('changed'))
  const failure = await verify()
  assert(failure && 'reason' in failure)
  assert.equal(failure.reason, 'VISUAL_INPUT_MISSING')
  s.localCheckAt = 'now'
  assert.equal((await run()).images.size, 2)
  delete s.localCheckAt
  s.planning.visual = false
  assert.equal((await run()).images.size, 2)
})

test('blocked input keeps failing assertions but routes the first repair to presentation', async () => {
  const { browserResult } = await import('./browserCases.mts')
  const s = example()
  s.project.suite.cases[0].kind = 'browser'
  s.project.suite.cases[0].file = 'home.html'
  const run = async (blockedByLayout: boolean) =>
    (
      await browserResult(stateFixture(s), AbortSignal.timeout(1000), async () => ({
        jpeg: Buffer.from('frame'),
        issues: ['click failed', 'value unchanged'],
        resources: s.project.files,
        blockedByLayout,
      }))
    ).result
  const blocked = await run(true)
  assert.equal(blocked.status, 'failed')
  assert.equal(blocked.layoutOnly, false)
  assert.equal(blocked.presentationFailure, true)
  assert(blocked.failure)
  assert.deepEqual(blocked.failure.paths, ['home.html'])
  assert.match(blocked.failure.summary, /value unchanged/)
  const functional = await run(false)
  assert(functional.failure)
  assert.deepEqual(functional.failure.paths, s.project.files)
  assert.ok(!functional.presentationFailure)
})

test('tool budgets never buy a one-token turn or exceed sibling and global limits', async () => {
  const { toolQuote, quote } = await import('./ledger.mts')
  const budget = { maxCost: { amount: 0.08, currency: 'CNY' } }
  const command = 'x'.repeat(9740)
  assert.equal(
    required(quote(command, { maxCost: { ...budget.maxCost, amount: 0.02 } }), 'quote').outputLimit,
    1
  )
  assert.equal(required(toolQuote(command, budget, 4), 'toolQuote').outputLimit, 512)
  assert.equal(toolQuote(command, budget, 4, false, 4), undefined)
  assert.equal(toolQuote(command, Object.assign({}, budget, { maxTokens: 10000 }), 4), undefined)
  assert.equal(required(toolQuote(command, budget, 1, true), 'toolQuote').outputLimit, 4096)
})

test('a long repeated diagnostic cannot truncate the next mobile finding', async () => {
  const { feedbackLines } = await import('./browserCases.mts')
  assert.equal(feedbackLines(['one', 'one', 'x'.repeat(90), 'mobile'], 14), 'one\nmobile')
})
