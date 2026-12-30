import assert from 'node:assert/strict'
import { test } from 'node:test'
import { executionRequest, parseRequest } from '../../packages/protocol/index.mts'

const start = executionRequest({
  idempotencyKey: 'fixture',
  channelId: 'channel',
  channelRevision: 1,
  workspacePath: 'fixture',
  command: '修复 src/app.ts',
  candidates: ['member'],
  native: true,
  images: [],
  conversation: { binding: 'project', history: [], attachments: [] },
})
const create = (settings: object) =>
  parseRequest('create', { ...start, conversation: { ...start.conversation, ...settings } })
const path = 'tests/目录 B/integration.spec.mts'
const approval = { idempotencyKey: 'approval', decision: 'approve', gate: 'plan', planHash: 'p' }

test('consent / standalone type and test grants reach creation independently', () => {
  assert.deepEqual(create({}).conversation, start.conversation)
  assert.deepEqual(create({ runCompanion: true }).conversation, { ...start.conversation, runCompanion: true })
  for (const grant of [
    { projectTypes: true },
    { runCompanion: true, companionTest: path },
    { projectTypes: true, runCompanion: true, companionTest: 'tests/ok.test.cjs' },
  ])
    assert.deepEqual(create(grant).conversation, { ...start.conversation, ...grant })
  assert.throws(() => create({ projectTypes: 'true' }))
  assert.throws(() => create({ companionTest: path }))
  assert.throws(() => create({ runCompanion: false, companionTest: path }))
  assert.throws(() => create({ runCompanion: true, companionTest: path, draftUnit: true }))
})

test('consent / test paths cannot grant directories, patterns, secret or non-test files', () => {
  for (const bad of [
    '',
    'abc.ts',
    'tests/f.test.tsx',
    'tests/app.test.js ',
    '/app.test.ts',
    'C:/app.spec.mts',
    'tests\\app.test.ts',
    '../outside.test.ts',
    'nested/../app.spec.mts',
    './app.test.ts',
    'tests//app.spec.ts',
    'tests/nul.spec.mts',
    'node_modules/app.test.ts',
    'dist/app.spec.mts',
    '.git/test.test.ts',
    'id_rsa.spec.ts',
    'secrets/f.test.js',
    'tests/.env.test.js',
    'foo.pem.test.mts',
    'tests/**/*.test.ts',
    'tests/[a].test.ts',
    'tests/%2e%2e/app.spec.ts',
    'f\u202eg.test.ts',
    `${'a'.repeat(500)}.test.js`,
  ])
    assert.throws(() => create({ runCompanion: true, companionTest: bad }), bad)
})

test('consent / desktop approval carries explicit checks and the exact test digest', () => {
  const reviewedCompanion = { path, hash: 'a'.repeat(64) }
  const request = { ...approval, reviewedCompanion, reviewedProjectTypes: true }
  assert.deepEqual(parseRequest('approval', request), request)
  assert.throws(() => parseRequest('approval', { ...request, reviewedProjectTypes: 1 }))
  assert.throws(() => parseRequest('approval', { ...request, reviewedCompanion: { path, hash: 'bad' } }))
  assert.throws(() =>
    parseRequest('approval', { ...request, reviewedCompanion: { ...reviewedCompanion, more: true } })
  )
})

test('consent / import review is opt-in for one existing test and pinned ordinary modules only', () => {
  const grant = { runCompanion: true, companionTest: path, reviewCompanionImports: true }
  assert.deepEqual(create(grant).conversation, { ...start.conversation, ...grant })
  assert.throws(() => create({ runCompanion: true, reviewCompanionImports: true }))
  const stamp = { path: 'src/format.ts', hash: '4'.repeat(64) }
  const request = (modules: unknown[]) => ({
    ...approval,
    reviewedCompanion: { path, hash: '8'.repeat(64), modules },
  })
  assert.deepEqual(parseRequest('approval', request([stamp])), request([stamp]))
  for (const bad of [
    'src/main.ts',
    'server/worker.ts',
    'src/secret.pem',
    '../helper.ts',
    'src/x.test.ts',
    'node_modules/x.ts',
  ])
    assert.throws(() => parseRequest('approval', request([{ ...stamp, path: bad }])), bad)
  assert.throws(() => parseRequest('approval', request([stamp, { ...stamp, path: 'SRC/format.ts' }])))
  assert.throws(() =>
    parseRequest(
      'approval',
      request(Array.from({ length: 9 }, (_, i) => ({ ...stamp, path: `lib/v${i}.ts` })))
    )
  )
})
