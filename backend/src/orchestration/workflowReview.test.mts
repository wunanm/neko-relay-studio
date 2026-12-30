import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { checkCandidate } from './projectChecks.mts'
import { taskFixture } from './sparseFixture.mts'

const file = '.github/workflows/build.yml'
const inspect = (on: string, path = file, existing = false) =>
  checkCandidate(
    { writeScope: [path] },
    { status: 'succeeded' },
    { [path]: `name: Verify\n${on}\njobs: {}\n` },
    taskFixture({
      orchestration: {
        planning: { conversationExecution: true },
        project: { files: [path], source: {}, baseline: { [path]: existing ? 'known' : null } },
      },
    })
  )

test('workflow review / show new automatic triggers without exposing workflow values', async () => {
  for (const on of [
    'on: push',
    'on: [workflow_dispatch, pull_request]',
    'on:\n  workflow_dispatch:\n  push:\n    branches: [private_branch]\n  pull_request:',
  ]) {
    const result = await inspect(on)
    assert.equal(result.status, 'succeeded')
    assert(result.targetChecks?.some((c) => c.kind === 'yaml' && c.passed))
    const hint = result.targetChecks?.find((c) => c.kind === 'text' && c.partial)
    assert.equal(hint?.status, 'partial')
    assert.match(hint?.detail ?? '', /自动触发.*(push|pull_request)/)
    assert.doesNotMatch(JSON.stringify(result.targetChecks), /private_branch/)
  }
})

test('workflow review / do not infer events from values, manual runs, or other YAML', async () => {
  for (const check of [
    inspect('on: workflow_dispatch\n# push:'),
    inspect('on: [workflow_dispatch, workflow_call]'),
    inspect('on: workflow_dispatch\nother: { push: true }'),
    inspect('on: push', 'ci.yml'),
    inspect('on: push', file, true),
  ]) {
    const result = await check
    assert.equal(result.status, 'succeeded')
    assert(!result.targetChecks?.some((c) => c.partial))
  }
  assert.equal((await inspect('on: [')).status, 'failed')
})

test('workflow review / check setup-node version against an approved runtime requirement', async () => {
  const yaml = (version: string, action = 'actions/setup-node@v4') =>
    'on: workflow_dispatch\njobs:\n  build:\n    steps:\n      - uses: ' +
    action +
    '\n        with:\n          node-version: ' +
    version +
    '\n'
  const check = async (body: string, source?: string) => {
    const ref = 'tools/package.json'
    const result = await checkCandidate(
      { writeScope: [file] },
      { status: 'succeeded' },
      { [file]: body },
      taskFixture({
        orchestration: {
          planning: { conversationExecution: true },
          project: {
            files: [file],
            references: source ? [ref] : [],
            source: source ? { [ref]: source } : {},
            baseline: {
              [file]: null,
              ...(source ? { [ref]: createHash('sha256').update(source).digest('hex') } : {}),
            },
          },
        },
      })
    )
    return result.targetChecks?.find((c) => c.kind === 'text' && c.partial)
  }
  const pkg = JSON.stringify({ name: 'private-lib', engines: { node: '>=22.18.0' } })
  const warning = await check(yaml('20'), pkg)
  assert.match(warning?.detail ?? '', /Node.*20.*22\.18\.0/)
  assert.doesNotMatch(warning?.detail ?? '', /private-lib|package\.json/)
  assert.match((await check(yaml('20')))?.detail ?? '', /尚未核实项目版本/)
  for (const result of [
    await check(yaml('22'), pkg),
    await check(yaml('20', 'someone/setup@v1'), pkg),
    await check(yaml(`"\${{ matrix.node }}"`), pkg),
  ])
    assert.equal(result, undefined)
})
