import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import type { JobRecord } from '../contracts.mjs'
import { draftReview } from './draftReview.mts'
import { checkCandidate } from './project.mts'

async function inspect(
  body: string,
  options: {
    command?: string
    before?: string
    runner?: string
    file?: string
  } = {}
) {
  const file = options.file ?? (options.before === undefined ? 'lib/sample.test.mts' : 'lib/sample.mts')
  const task = {
    command: options.command ?? '为 sample 写一条单测',
    orchestration: {
      recon: { detectedRunners: [options.runner ?? 'node_test', 'tsc'] },
      planning: { conversationExecution: true, draftUnit: options.before === undefined },
      project: {
        files: [file],
        baseline: {
          [file]:
            options.before === undefined ? null : createHash('sha256').update(options.before).digest('hex'),
        },
        source: options.before === undefined ? {} : { [file]: options.before },
      },
    },
  } as unknown as JobRecord
  return checkCandidate({ writeScope: [file] }, { status: 'succeeded' }, { [file]: body }, task)
}

test('draft / the default Node test cannot silently acquire an unresolved runner', async () => {
  const body = "import {test} from 'vitest'\ntest('sample',()=>{})"
  const draft = await inspect(body)
  assert.equal(draft.reason, 'TYPE_CHECK_FAILED')
  const issue = draft.targetChecks?.find((c) => c.status === 'failed')
  assert.match(issue?.detail ?? '', /node:test/)
  assert.equal(issue?.file, 'lib/sample.test.mts')
  for (const options of [{ command: '给 sample 写 Vitest 单测' }, { runner: 'vitest' }, { before: body }]) {
    const known = await inspect(body, options)
    assert.equal(known.status, 'succeeded')
    assert(known.targetChecks?.some((c) => c.kind === 'type' && c.status === 'partial'))
  }
  const native = await inspect(
    "import {test} from 'node:test'\nimport {x} from './sample.mts'\ntest('vitest',()=>x())"
  )
  assert.equal(native.status, 'succeeded')
  assert(!native.targetChecks?.some((c) => c.kind === 'companion'))
})

test('draft / asserted JSON shape is a review warning, not evidence of execution', async () => {
  const body = "const data=JSON.parse('{}') as {privateField:string};export const result = data.privateField"
  const r = await inspect(body)
  assert.equal(r.status, 'succeeded')
  const warning = r.targetChecks?.find((c) => c.kind === 'text')
  assert.equal(warning?.status, 'partial')
  assert.equal(warning?.passed, false)
  assert.match(warning?.detail ?? '', /断言/)
  assert.doesNotMatch(warning?.detail ?? '', /privateField/)
  assert(!r.targetChecks?.some((c) => c.kind === 'companion'))
  const ok = await inspect("export const sample = 'JSON.parse(data) as {x:string}'")
  assert(!ok.targetChecks?.some((c) => c.status === 'partial'))
})

test('message edit / changes to original regular expressions require visible review', async () => {
  const before = "export function check(s:string){if(/privateRule/.test(s)) throw Error('before')}"
  const command = '优化校验函数的错误提示信息'
  const edited = before.replace('before', 'after')
  const changed = edited.replace('privateRule', 'privateRule|extra')
  const r = await inspect(changed, { before, command })
  assert.equal(r.status, 'succeeded')
  const warning = r.targetChecks?.find((c) => c.kind === 'text')
  assert.equal(warning?.status, 'partial')
  assert.match(warning?.detail ?? '', /正则/)
  assert.doesNotMatch(warning?.detail ?? '', /privateRule|extra/)
  for (const ok of [
    await inspect(edited, { before, command }),
    await inspect(changed, { before, command: '修改校验规则' }),
  ]) {
    assert(!ok.targetChecks?.some((c) => c.kind === 'text'))
  }
})

const fixture = `import assert from 'node:assert/strict'
import { test } from 'node:test'
test('payload limit', () => {
  const text = '🎈'.repeat(1000)
  const encoded = JSON.stringify({ text, detail: { owner: 'privateValue' } })
  assert.ok(Buffer.byteLength(encoded) >= 8 * 1024)
})`

function review(body: string, before?: string, command = '为 sample 写一条单测') {
  const file = before === undefined ? 'lib/sample.test.mts' : 'lib/sample.mts'
  const task = {
    command,
    orchestration: {
      planning: { draftUnit: before === undefined },
      project: {
        baseline: { [file]: before === undefined ? null : createHash('sha256').update(before).digest('hex') },
        source: { [file]: before },
      },
    },
  } as unknown as JobRecord
  return draftReview(task, file, body)
}

test('draft / statically contradictory UTF-8 setup blocks delivery without a test receipt', async () => {
  const issue = await review(fixture)
  assert.equal(issue?.status, 'failed')
  assert.equal(issue?.kind, 'text')
  assert.match(issue?.detail ?? '', /第 6 行.*字节.*未执行/)
  assert.doesNotMatch(issue?.detail ?? '', /privateValue|🎈/)
  const result = await inspect(fixture)
  assert.equal(result.status, 'failed')
  assert.equal(result.reason, 'DRAFT_CHECK_FAILED')
  assert(result.targetChecks?.some((c) => c.kind === 'text' && c.detail === issue?.detail))
  assert(!result.targetChecks?.some((c) => c.kind === 'companion'))
})

test('draft / escaped JSON, strict comparisons and nonliteral input cannot create a false failure', async () => {
  const encoded = JSON.stringify({ text: '🎈'.repeat(1000), detail: { owner: 'privateValue' } })
  const bytes = Buffer.byteLength(encoded)
  assert.equal(await review(fixture.replace('8 * 1024', String(bytes))), undefined)
  assert.equal((await review(fixture.replace('>= 8 * 1024', `> ${bytes}`)))?.status, 'failed')
  for (const body of [
    fixture.replace('1000', '2500'),
    fixture.replace('1000', '1000000000'),
    fixture.replace('1000', 'capacity()'),
    fixture.replace('text, detail', '...data, text, detail'),
    fixture.replace('encoded)', "encoded, 'utf16le')"),
    fixture.replace('node:assert/strict', 'custom-assert'),
    fixture.replace('import assert', 'import type assert'),
    fixture.replace('node:test', 'other-test'),
    fixture.replace('{ test }', '{ type test }'),
    `import Buffer from './custom.mts'\n${fixture}`,
    `import JSON from './custom.mts'\n${fixture}`,
    `${fixture}\nBuffer.byteLength = custom`,
    `${fixture}\nString.prototype.repeat = custom`,
    fixture.replace('() =>', '(Buffer) =>'),
    fixture.replace('const text', 'const Buffer = local; const text'),
    fixture.replace('const text', 'const assert = local; const text'),
    fixture.replace('const text', 'const JSON = custom; const text'),
    fixture
      .replace('const text', 'let text')
      .replace('const encoded', "text = 'larger'.repeat(2000); const encoded"),
    fixture
      .replace('const encoded', 'let encoded')
      .replace('assert.ok', "encoded += 'x'.repeat(8192); assert.ok"),
    fixture.replace('assert.ok', 'Buffer.byteLength = custom; assert.ok'),
    fixture.replace('assert.ok', 'globalThis.Buffer = other; assert.ok'),
    fixture.replace('1024)', '1024); var Buffer'),
    fixture.replace('1024)', '1024); function assert() {}'),
    fixture.replace('assert.ok', 'if (false) assert.ok'),
    fixture.replace('assert.ok', 'return; assert.ok'),
    fixture.replace('assert.ok', 'assert.throws(() => assert.ok').replace('1024)', '1024))'),
    fixture.replace('🎈', String.raw`\n"\t`).replace('8 * 1024', '6000'),
    fixture.replace("const text = '🎈'.repeat(1000)", 'const text = opaque()'),
  ])
    assert.equal(await review(body), undefined)
})

test('message edit / a newly clipped text excerpt deserves a Unicode boundary warning', async () => {
  const before = "export function warn(part:string){throw Error('invalid')}"
  const command = '优化错误提示，附带片段摘要'
  const after = before.replace("'invalid'", 'part.length > 19 ? part.slice(0, 19) + "…" : part')
  const issue = await review(after, before, command)
  assert.equal(issue?.status, 'partial')
  assert.match(issue?.detail ?? '', /代理对/)
  assert.equal(await review(after, after, command), undefined)
  assert.equal(
    await review(after.replace('part.slice', 'Array.from(part).slice'), before, command),
    undefined
  )
  assert.equal(await review(after, before, '调整数据页大小'), undefined)
})

test('draft / changing an unconditional Error identity guard warrants a compatibility review', async () => {
  const before =
    'export function wrap(e:unknown){if (e instanceof Error) return e as Error; return new Error()}'
  const after = before.replace('instanceof Error)', 'instanceof Error && e.message)')
  const issue = await review(after, before, '修改错误对象格式化')
  assert.equal(issue?.status, 'partial')
  assert.match(issue?.detail ?? '', /Error.*原对象/)
  assert.equal(await review(before.replace('return e as Error;', '{ return e }'), before), undefined)
  assert.equal(await review(after, after), undefined)
})

test('message edit / replacing a shared failure on a compound guard may conflate separate causes', async () => {
  const before = 'function send(x, y, z) { if (x || y) stop(); if (z) stop() }'
  const command = 'clarify the error messages'
  const message = 'throw Object.assign(Error("private detail"), {code: "hidden"})'
  const after = before.replace('stop()', message)
  const issue = await review(after, before, command)
  assert.equal(issue?.status, 'partial')
  assert.match(issue?.detail ?? '', /多种原因/)
  assert.doesNotMatch(issue?.detail ?? '', /private detail|hidden|stop/)
  assert.equal(await review(after, before, 'replace module'), undefined)
  assert.equal(await review(after, after, command), undefined)
  assert.equal(
    await review(after.replace('if (x || y)', 'if (x) stop(); if (y)'), before, command),
    undefined
  )
  assert.equal(await review(after.replace(message, 'throw Error(x ? "a" : "b")'), before, command), undefined)
  assert.equal(await review(after.replace('stop()', 'other()'), before, command), undefined)
})

test('draft / new literal JSX substitutions are surfaced without copying user text', async () => {
  const before = 'export const x = <button title="Limit 10" />'
  const title = `Limit \${PRIVATE_COUNT}`
  const body = before.replace('Limit 10', title)
  const run = (original: string, updated: string) =>
    inspect(updated, { before: original, file: 'button.tsx', command: 'use shared limit' })
  const result = await run(before, body)
  const warning = result.targetChecks?.find((check) => check.kind === 'text' && check.partial)
  assert.equal(warning?.status, 'partial')
  assert.match(warning?.detail ?? '', /第 1 行.*JSX.*原样/)
  assert.doesNotMatch(warning?.detail ?? '', /PRIVATE_COUNT|Limit/)
  for (const safe of [
    await run(body, `${body}\n`),
    await run(before, before.replace('"Limit 10"', `{\`Limit \${10}\`}`)),
    await run(before, `${before}\n// ${title}`),
  ])
    assert(!safe.targetChecks?.some((c) => c.kind === 'text' && c.partial))
})

test('draft / input errors must not be mutated through the original value or its selected alias', async () => {
  const before = 'function wrap(x) { if (x instanceof Error) return x; return new Error() }'
  const code =
    "const err = x instanceof Error ? (x as Error) : new Error(); err.message = 'private'; return err"
  for (const changed of ["if (x instanceof Error) { x.message = 'private'; return x }", code]) {
    const body = `function wrap(x) { ${changed} }`
    const warning = await review(body, before)
    assert.equal(warning?.status, 'partial')
    assert.match(warning?.detail ?? '', /原对象.*冻结.*只读/)
    assert.doesNotMatch(warning?.detail ?? '', /private/)
  }
})

test('draft / range assertions use the literal flag semantics without evaluating user expressions', async () => {
  const check = (pattern: string, want = true, setup = "'🍐'.repeat(128)") =>
    review(
      "import assert from 'node:assert/strict'\nimport test from 'node:test'\ntest('range', () => {\n" +
        'const s = ' +
        setup +
        "\nassert.ok(Buffer.byteLength(JSON.stringify(s)) > 1, 'size')\n" +
        'assert.equal(' +
        pattern +
        '.test(s), ' +
        want +
        ", 'hidden text')\n})"
    )
  for (const result of [
    await check('/[\\uD800-\\uDFFF]/u'),
    await check('/[a-z]/', false, "'ab'"),
    await check('/[0-9]/', true, "'5'.repeat(0)"),
  ]) {
    assert.equal(result?.status, 'failed')
    assert.match(result?.detail ?? '', /第 6 行.*断言.*未执行/)
    assert.doesNotMatch(result?.detail ?? '', /hidden text|🍐/)
  }
  for (const result of [
    await check('/[\\uD800-\\uDFFF]/'),
    await check('/[a-z]/u', true, "'ab'"),
    await check('/[a-z]/u', false, "'4'"),
    await check('/[a-z]/i', true, "'AB'"),
    await check('/(a+)+$/', true, "'b'.repeat(800000)"),
    await check('/[a-z]/', true, 'getValue()'),
    await check('/[0-9]/u', true, "'a'; mutateGlobals()"),
  ])
    assert.equal(result, undefined)
})

test('message edit / an unused default with no changed calls cannot distinguish failures', async () => {
  const command = '请区分不同的错误提示'
  const before =
    "function stop(): never { throw Error('hidden message') }\nexport function run(x: number) { if (!x) stop(); if (x < 0) stop() }"
  const after = before
    .replace('stop()', "stop(reason = 'hidden message')")
    .replace("Error('hidden message')", 'Error(reason)')
  const failure = await review(after, before, command)
  assert.equal(failure?.status, 'failed')
  assert.match(failure?.detail ?? '', /调用.*原提示/)
  assert.doesNotMatch(failure?.detail ?? '', /hidden message|stop|reason/)
  for (const [old, next] of [
    [before, after.replace('if (!x) stop()', "if (!x) stop('empty')")],
    [before, after.replace('hidden message', 'new fallback')],
    [`export ${before}`, `export ${after}`],
    [`${before}\nuse(stop)`, `${after}\nuse(stop)`],
  ])
    assert.equal(await review(next, old, command), undefined)
  assert.equal(await review(after, before, '给助手加一个可选参数'), undefined)
})
