import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { checkCandidate } from './projectChecks.mts'
import { taskFixture } from './sparseFixture.mts'

const file = 'src/format.test.mts'
const original = "import { test } from 'node:test'\ntest('test',()=>{})"
const check = (body: string, source = original) =>
  checkCandidate(
    { writeScope: [file] },
    { status: 'succeeded' },
    { [file]: body },
    taskFixture({
      orchestration: {
        planning: { conversationExecution: true },
        project: {
          files: [file],
          source: { [file]: source },
          baseline: { [file]: createHash('sha256').update(source).digest('hex') },
        },
      },
    })
  )

test('targeted types / built-in Node tests receive real local definitions without executing a draft', async () => {
  const reply = await check(
    "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\n" +
      "test('UTF-8',()=>assert.equal(Buffer.byteLength('🍵'), 4))\nthrow Error('never execute')"
  )
  assert.equal(reply.status, 'succeeded')
  const report = reply.targetChecks?.find((c) => c.kind === 'type')
  assert.equal(report?.status, 'passed')
  assert.match(report?.detail ?? '', /Node/)
  assert(!reply.targetChecks?.some((c) => c.kind === 'companion'))
})

test('targeted types / a real Node signature error stops delivery and cannot expose local content', async () => {
  const reply = await check(
    "import { readFileSync } from 'node:fs'\nreadFileSync({private_marker: 'never_return_this'})"
  )
  assert.equal(reply.reason, 'TYPE_CHECK_FAILED')
  const report = reply.targetChecks?.find((c) => c.kind === 'type')
  assert.equal(report?.status, 'failed')
  assert.match(report?.detail ?? '', /^TS\d+ \(2,/)
  assert.doesNotMatch(JSON.stringify(reply.targetChecks), /private_marker|never_return_this|node_modules/i)
})

test('targeted types / an unknown dependency still prevents a full pass', async () => {
  const reply = await check(`${original}\nexport { missing } from 'unknown-vendor-local-package'`)
  assert.equal(reply.status, 'succeeded')
  assert.equal(reply.targetChecks?.find((c) => c.kind === 'type')?.status, 'partial')
})

test('targeted types / no Node globals enter a browser-only check', async () => {
  const reply = await check('export const result = Buffer.byteLength("ok")', 'export const result = 1')
  assert.equal(reply.targetChecks?.find((c) => c.kind === 'type')?.status, 'partial')
})

test('targeted types / type-only references to the bundled compiler use its actual API', async () => {
  const source = "export type Diagnostic = import('esbuild').Message"
  const next = (field: string) => `${source}\nexport function print(entry: Diagnostic){return entry.${field}}`
  const good = await check(next('text'), source)
  assert.equal(good.targetChecks?.find((c) => c.kind === 'type')?.status, 'passed')
  assert.match(good.targetChecks?.find((c) => c.kind === 'type')?.detail ?? '', /esbuild/)
  const bad = await check(next('noSuchProperty'), source)
  assert.equal(bad.reason, 'TYPE_CHECK_FAILED')
  assert.match(bad.targetChecks?.find((c) => c.kind === 'type')?.detail ?? '', /^TS2339/)
})

test('targeted types / compiler typings do not satisfy new or runtime dependencies', async () => {
  const source = "import type { Message } from 'esbuild'\nexport type Diagnostic = Message"
  const runtime = `${source}\nexport { transform } from 'esbuild'`
  for (const [before, after] of [
    [original, source],
    [source, runtime],
    [runtime, runtime],
  ]) {
    const result = await check(after, before)
    assert.equal(result.targetChecks?.find((c) => c.kind === 'type')?.status, 'partial')
  }
})
