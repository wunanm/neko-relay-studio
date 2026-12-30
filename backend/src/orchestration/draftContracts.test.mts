import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import type { JobRecord, JobState, StepSpec } from '../contracts.mjs'
import { authoringHints } from './authoringHints.mts'
import { draftReview } from './draftReview.mts'
import { formatCheck } from './formatChecks.mts'

function inspect(body: string, before?: string, command = '', acceptance: string[] = []) {
  const file = before === undefined ? 'parser.test.mts' : 'actions.mts'
  const task = {
    command,
    orchestration: {
      planning: { draftUnit: before === undefined, acceptance },
      project: {
        baseline: { [file]: before === undefined ? null : createHash('sha256').update(before).digest('hex') },
        source: { [file]: before },
      },
    },
  } as unknown as JobRecord
  return draftReview(task, file, body)
}

test('message-only edit / do not invent machine codes for an existing error contract', async () => {
  const before = `function reject(){throw Object.assign(new Error('denied'),{code:'PRIVATE'})}
    function check(n:number){if(n > 4) reject()}`
  const after = before.replace(') reject()', ") throw Object.assign(Error('big'),{code:'PRIVATE_TWO'})")
  const narrow = '仅修改导入时的报错文案'
  const issue = await inspect(after, before, narrow)
  assert.equal(issue?.status, 'failed')
  assert.match(issue?.detail ?? '', /错误码/)
  assert.doesNotMatch(issue?.detail ?? '', /PRIVATE|denied/)
  assert.equal(await inspect(after.replace('PRIVATE_TWO', 'PRIVATE'), before, narrow), undefined)
  assert.equal(await inspect(after, before, '修改报错文案和错误码'), undefined)
  assert.equal(await inspect(after, before, '变更接口'), undefined)
})

test('errors / flag eager field reads only for an explicit getter safety requirement', async () => {
  const before = 'function wrap(x:unknown) { if (x instanceof Error) return x; return new Error() }'
  const bad = before.replace(
    'return new Error()',
    "if (x && typeof x === 'object') return Object.assign(new Error(), x); return new Error()"
  )
  const expectation = ['读取 message 失败时不抛异常']
  const issue = await inspect(bad, before, '格式化错误', expectation)
  assert.equal(issue?.status, 'failed')
  assert.match(issue?.detail ?? '', /getter/)
  assert.equal(await inspect(bad, before, '格式化错误'), undefined)
  assert.equal(
    await inspect(bad.replace(', x)', ', {code: 123})'), before, '格式化错误', expectation),
    undefined
  )
  assert.equal(
    await inspect(
      bad.replace(
        'return Object.assign(new Error(), x)',
        '{try {return Object.assign(new Error(), x)} catch {}}'
      ),
      before,
      '格式化错误',
      expectation
    ),
    undefined
  )
})

const check = (lines: string) => `import test from 'node:test'
import assert from 'node:assert/strict'
import { format } from './parser.mts'
const bound = 8 * 16
test('text', () => {
  const input = 'x'.repeat(500)
  ${lines}
})`

test('unit draft / mutually exclusive bounds on the same const measurement are impossible', async () => {
  const lines = `const size = Buffer.byteLength(format(input))
  assert.ok(size >= bound)
  assert.ok(size < bound)`
  const issue = await inspect(check(lines))
  assert.equal(issue?.status, 'failed')
  assert.match(issue?.detail ?? '', /矛盾.*未执行/)
  for (const sample of [
    lines.replace('< bound', '<= bound'),
    lines.replace('const size', 'let size'),
    lines.replace('size <', 'other <'),
    lines.replace('size <', 'size >'),
    lines.replace('assert.ok(size <', 'if (alternate) assert.ok(size <'),
    lines.replace('size <', 'size.value <'),
    lines.replace('Buffer.byteLength(format(input))', 'getObject()'),
  ])
    assert.notEqual((await inspect(check(sample)))?.status, 'failed')
  assert.equal(await inspect(check(lines).replace('node:assert/strict', 'untrusted')), undefined)
})

test('unit draft / repeated calls may differ and are flagged for review only', async () => {
  const lines = `assert.ok(Buffer.byteLength(format(input)) >= bound)
  const out = format(input)
  assert.equal(typeof out, 'string')
  assert.ok(Buffer.byteLength(out) < bound)`
  const issue = await inspect(check(lines))
  assert.equal(issue?.status, 'partial')
  assert.match(issue?.detail ?? '', /重复调用/)
  assert.equal(
    await inspect(check(lines.replace('const out = format(input)', 'const out = format(other)'))),
    undefined
  )
  assert.equal(await inspect(check(lines.replace('>= bound', '<= bound'))), undefined)
})

test('workflow / diagnostics before setup-node describe the runner, not the configured runtime', async () => {
  const path = '.github/workflows/check.yml'
  const setup = '      - uses: actions/setup-node@v4\n        with:\n          node-version: 24'
  const print = '      - run: node --version'
  const build = async (steps: string[]) => {
    const reports: NonNullable<Parameters<typeof formatCheck>[2]> = []
    const body = ['on: workflow_dispatch', 'jobs:', '  ci:', '    steps:', ...steps].join('\n')
    const result = await formatCheck(path, body, reports, '22.10.0')
    assert.equal(result.status, 'passed')
    return reports[0]
  }
  assert.match((await build([print, setup]))?.detail ?? '', /运行器/)
  assert.equal(await build([setup, print]), undefined)
  assert.equal(await build([print]), undefined)
})

test('unit draft / only a pinned, universally bounded implementation can disprove repeated call expectations', async () => {
  const file = 'dir/parser.test.mts'
  const ref = 'dir/parser.mts'
  const source = `const limit = 8 * 16
  export function format(text: string) {
    const first = JSON.stringify({text})
    if (Buffer.byteLength(first) < limit) return first
    const tail = JSON.stringify({flag:true})
    if (Buffer.byteLength(tail) >= limit) throw Error('hidden')
    return tail
  }`
  const sample = check(`assert.ok(Buffer.byteLength(wrap(input)) >= bound)
    const result = wrap(input)
    assert.ok(Buffer.byteLength(result) < bound)`).replace(
    'const bound',
    'function wrap(x:string) { return format(x) }\nconst bound'
  )
  const run = (text: string, code = sample, approved = true, pinned = text) => {
    const project = {
      source: { [ref]: text },
      references: approved ? [ref] : [],
      baseline: { [file]: null, [ref]: createHash('sha256').update(pinned).digest('hex') },
    }
    return draftReview(
      { orchestration: { planning: { draftUnit: true }, project } } as unknown as JobRecord,
      file,
      code
    )
  }
  const issue = await run(source)
  assert.equal(issue?.status, 'failed')
  assert.match(issue?.detail ?? '', /返回值.*输入.*未执行/)
  assert.doesNotMatch(issue?.detail ?? '', /format|hidden|tail|flag/)
  for (const result of [
    await run(source, sample, false),
    await run(source, sample, true, `${source} `),
    await run(source.replace('>= limit', '> limit')),
    await run(source.replace('return tail', 'return first')),
    await run(source.replace('const first', 'if (text) return text;const first')),
    await run(source.replace('8 * 16', '8 * 20')),
    await run(source, sample.replace('return format(x)', "return format(x) + 'extra'")),
    await run(source, sample.replace('./parser.mts', '../parser.mts')),
    await run(source, sample.replace('const input', 'const wrap = fallback; const input')),
  ])
    assert.notEqual(result?.status, 'failed')
})

test('authoring / use only relevant checks and avoid guessed workflow environment', () => {
  function hints(file: string, goal: string, fresh = true) {
    const state = {
      planning: {},
      project: { baseline: { [file]: fresh ? null : 'hash' } },
    } as unknown as JobState
    return authoringHints(state, { goal, writeScope: [file] } as unknown as StepSpec)
  }
  assert.doesNotMatch(hints('sample.test.ts', 'verify addition'), /代理对|UTF-8|JSON\.parse/)
  assert.match(hints('sample.test.ts', '截断超长输入'), /边界.*可选字段/)
  assert.equal(hints('sample.test.ts', '截断超长输入'), hints('sample.test.ts', 'verify addition'))
  assert.match(hints('.github/workflows/check.yml', '创建诊断工作流'), /workflow_dispatch/)
  assert.doesNotMatch(hints('.github/workflows/check.yml', '更新工作流', false), /workflow_dispatch/)
})

test('a shared limit split in only one branch still has an indistinguishable rejection', async () => {
  const command = '只修改错误提示，区分超限和无权限'
  const source = `function deny(){throw Object.assign(Error('refused'),{code:'DENIED'})}
 function load(size:number){if (!access || size>quota) deny()}
 function store(bytes:number){if(bytes>quota || stopped) deny()}`
  const partial = source.replace(
    'if (!access || size>quota) deny()',
    "if (size>quota) throw Error('large'); if(!access) deny()"
  )
  const done = partial.replace(
    'if(bytes>quota || stopped) deny()',
    "if(bytes>quota) throw Error('large'); if(stopped) deny()"
  )
  assert.equal((await inspect(partial, source, command))?.status, 'partial')
  assert.equal(await inspect(done, source, command), undefined)
  assert.equal(await inspect(partial, source, '只修改读取时的错误提示'), undefined)
  const scoped = (s: string) =>
    s
      .replace('load(size:number)', 'load(size:number,quota:number)')
      .replace('store(bytes:number)', 'store(bytes:number,quota:number)')
  assert.notEqual((await inspect(scoped(partial), scoped(source), command))?.status, 'failed')
  const splitScope = (s: string) => s.replace('bytes>quota', 'bytes>other')
  assert.equal(await inspect(splitScope(partial), splitScope(source), command), undefined)
})
