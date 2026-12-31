import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type TestContext, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { hasWatchedIndex, invalidateCodeIndex, locateCode } from './codeIndex.mts'
import { capture, lookup, makeIndex, publish, queryTerms } from './codeRanking.mts'
import { recon } from './recon.mts'

function fixture(t: TestContext) {
  const key = t.name
  t.after(() => invalidateCodeIndex(key))
  return key
}
const deadline = () => performance.now() + 1000
const moduleName = 'src/current.ts'
const query = 'displayGreeting'
const body = 'export function displayGreeting() {}'

test('a Chinese literal in either same-named module is found on the first pass in either order', async (t) => {
  const key = fixture(t)
  const source = ['client', 'server'].flatMap((dir) =>
    Array.from({ length: 8 }, (_, i) => `${dir}/view${i}.ts`)
  )
  const ignored = Array.from({ length: 20 }, (_, i) => `docs/page${i}.md`)
  for (const target of ['server/view7.ts', 'client/view7.ts', 'client/view0.ts', 'server/view0.ts']) {
    for (const files of [source, source.toReversed()]) {
      invalidateCodeIndex(key)
      const reads: string[] = []
      const scan = () =>
        locateCode(
          key,
          [...ignored, 'private/debug.ts', '.env', ...files],
          '修复座位信息已锁定的提示',
          ['private/'],
          async (file) => {
            reads.push(file)
            const label = file === target ? '座位信息已锁定' : '座位信息已更新'
            return `export const label = '${label}'`
          },
          deadline()
        )
      assert.equal((await scan())[0]?.path, target)
      assert.equal((await scan())[0]?.path, target)
      assert.deepEqual(reads.sort(), source.toSorted())
    }
  }
})

test('recon reports partial content coverage even if directory enumeration completed', async (t) => {
  const workspacePath = await mkdtemp(join(tmpdir(), 'neko-index-partial-'))
  t.after(() => rm(workspacePath, { recursive: true, force: true }))
  const files = Array.from({ length: 40 }, (_, i) => `field${i}.ts`)
  await Promise.all(files.map((name) => writeFile(join(workspacePath, name), 'export const size = 1')))
  const result = await recon({
    workspacePath,
    command: '修复预约已满的提示',
    mode: 'smart',
    planning: { conversationExecution: true, autoScopeLimit: 3, proposeFiles: true },
  })
  assert.equal(result.totalTrackedFiles, files.length)
  assert.equal(result.partial, true)
})

test('the same query continues a bounded scan instead of caching a miss after one full batch', async (t) => {
  const key = fixture(t)
  const files = Array.from({ length: 47 }, (_, i) => `src/widget${i}.ts`)
  const target = files.at(-1)
  const reads: string[] = []
  const scan = () =>
    locateCode(
      key,
      files,
      '修复座位号已重新分配的提示',
      [],
      async (file) => {
        reads.push(file)
        return file === target ? "export const label = '座位号已重新分配'" : ''
      },
      deadline()
    )
  assert.deepEqual(await scan(), [])
  assert(reads.length > 0 && reads.length <= 26)
  for (let i = 0; i < 5 && reads.length < files.length; i++) {
    const before = reads.length
    const hints = await scan()
    assert(reads.length > before && reads.length <= before + 26)
    if (reads.length === files.length) assert.equal(hints[0]?.path, target)
  }
  assert.equal((await scan())[0]?.path, target)
  assert.deepEqual(reads.toSorted(), files.toSorted())
})

test('slow source batches can resume after a tight deadline without extending the caller budget', async (t) => {
  const key = fixture(t)
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const files = Array.from({ length: 30 }, (_, i) => `lib/part${i}.ts`)
  const target = files.at(-1)
  const scan = (budget: number) => {
    const started = now
    return locateCode(
      key,
      files,
      query,
      [],
      async (file) => {
        now = started + 24
        return file === target ? body : ''
      },
      started + budget
    )
  }
  assert.deepEqual(await scan(20), [])
  assert.deepEqual(await scan(100), [])
  assert.deepEqual(await scan(100), [])
  assert.equal((await scan(100))[0]?.path, target)
})

test('a slow third wave in a small project can finish within the original recon deadline', async (t) => {
  const key = fixture(t)
  const files = Array.from({ length: 16 }, (_, i) => `lib/part${i}.ts`)
  let now = 36
  t.mock.method(performance, 'now', () => now)
  const found = await locateCode(
    key,
    files,
    query,
    [],
    async (file, _signal, end) => {
      assert(end < 150)
      now = 36 + (Math.floor(files.indexOf(file) / 6) + 1) * 30
      return file === files.at(-1) ? body : ''
    },
    150
  )
  assert.equal(found[0]?.path, files.at(-1))
})

test('a stalled last read keeps completed hints before the caller deadline and can be retried', async (t) => {
  const key = fixture(t)
  const files = Array.from({ length: 16 }, (_, i) => `lib/part${i}.ts`)
  let now = 0
  t.mock.method(performance, 'now', () => now)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const started = Promise.withResolvers<void>()
  const stalled = Promise.withResolvers<string>()
  const search = locateCode(
    key,
    files,
    query,
    [],
    async (file) => {
      if (file !== files.at(-1)) return file === files[0] ? body : ''
      started.resolve()
      return stalled.promise
    },
    48
  )
  await started.promise
  now = 45
  t.mock.timers.tick(now)
  const hints = await search
  stalled.resolve(body)
  assert.equal(hints[0]?.path, files[0])
  const reads: string[] = []
  await locateCode(
    key,
    files,
    query,
    [],
    async (file) => {
      reads.push(file)
      return ''
    },
    150
  )
  assert.deepEqual(reads, [files.at(-1)])
})

test('a named module can finish a slow symbol read within the remaining lookup budget', async (t) => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const key = fixture(t)
  const source = 'packages/checkout/rules.ts'
  const suite = 'tests/checkout.test.ts'
  const names = [source, suite, 'packages/checkout/blocked.ts']
  const scan = (end: number) =>
    locateCode(
      key,
      names,
      'checkout calculateDiscount tests',
      ['packages/checkout/blocked.ts'],
      async (file) => {
        if (file !== source) return ''
        now = 24
        return 'export function calculateDiscount() {}'
      },
      end
    )
  const slow = await scan(100)
  assert(slow.some((hint) => hint.path === source && hint.matchedSymbols?.includes('calculateDiscount')))
  assert(slow.some((hint) => hint.path === suite))
  assert(!slow.some((hint) => hint.path.includes('blocked')))
  invalidateCodeIndex(key)
  now = 0
  const tight = await scan(20)
  assert(!tight.some((hint) => hint.matchedSymbols?.length))
})

test('a late cold read preserves the permitted path ranking only while the caller and scope are live', async (t) => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const key = fixture(t)
  const names = [moduleName, 'private/current.ts', '.env']
  for (const mode of ['timeout', 'abort', 'invalidate']) {
    now = 0
    const caller = new AbortController()
    const reads: string[] = []
    const hints = await locateCode(
      key,
      names,
      moduleName,
      ['private/'],
      async (file) => {
        reads.push(file)
        now = 101
        if (mode === 'abort') caller.abort()
        if (mode === 'invalidate') invalidateCodeIndex(key)
        return body
      },
      100,
      undefined,
      caller.signal
    )
    assert.deepEqual(reads, [moduleName])
    assert.deepEqual(
      hints.map((hint) => hint.path),
      mode === 'timeout' ? [moduleName] : []
    )
    assert.deepEqual(await locateCode(key, names, moduleName, ['private/'], async () => body, 100), [])
    now = 0
    assert.deepEqual(await locateCode(key, names, query, ['private/'], async () => '', 100), [])
    invalidateCodeIndex(key)
  }
})

test('one builder per scope, isolated cancellation and defensive hint copies', async (t) => {
  const key = fixture(t)
  const controller = new AbortController()
  const start = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  let reads = 0
  let child: AbortSignal | undefined
  const find = (signal?: AbortSignal) =>
    locateCode(
      key,
      [moduleName],
      query,
      [],
      async (_file, scope) => {
        reads++
        child = scope
        start.resolve()
        await finish.promise
        return body
      },
      deadline(),
      undefined,
      signal
    )
  const [a, b, c] = [find(controller.signal), find(), find()]
  await start.promise
  controller.abort()
  assert.deepEqual(await a, [])
  assert.equal(child?.aborted, false)
  finish.resolve()
  const [second, third] = await Promise.all([b, c])
  assert.equal(second[0]?.path, moduleName)
  second[0].path = 'changed.ts'
  assert.equal(third[0]?.path, moduleName)
  assert.equal((await find())[0]?.path, moduleName)
  assert.equal(reads, 1)
})
test('invalidation and abort do not publish a late read or enqueue new work', async (t) => {
  const key = fixture(t)
  for (const mode of ['abort', 'invalidate', 'warm timeout']) {
    const controller = new AbortController()
    const start = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const reads: AbortSignal[] = []
    const names = Array.from({ length: 25 }, (_, i) => `src/query${i}.ts`)
    const request = locateCode(
      key,
      names,
      query,
      [],
      async (_, signal) => {
        reads.push(signal)
        start.resolve()
        await finish.promise
        return body
      },
      deadline(),
      undefined,
      controller.signal
    )
    await start.promise
    if (mode === 'abort') controller.abort()
    if (mode === 'invalidate') invalidateCodeIndex(key)
    assert.deepEqual(await request, [])
    assert(reads.length > 0 && reads.length <= 6)
    assert(reads.every((signal) => signal.aborted))
    finish.resolve()
    await delay(1)
    assert(reads.length <= 6)
    assert.deepEqual(await locateCode(key, names, query, [], async () => '', deadline()), [])
    invalidateCodeIndex(key)
  }
})
test('file count does not grant scope, directories and protected files never become hints', async (t) => {
  const key = fixture(t)
  const other = 'src/after.ts'
  const reads = new Set<string>()
  const find = (file: string, excluded: string[]) =>
    locateCode(
      key,
      [file, '.env', '../hidden.ts', 'private/tokens.ts'],
      query,
      [...excluded, 'private/'],
      async (file) => {
        reads.add(file)
        return body
      },
      deadline()
    )
  const [allowed, blocked, replaced] = await Promise.all([
    find(moduleName, []),
    find(moduleName, ['src/']),
    find(other, []),
  ])
  assert.equal(allowed[0]?.path, moduleName)
  assert.deepEqual(blocked, [])
  assert.equal(replaced[0]?.path, other)
  assert.deepEqual(reads, new Set([moduleName, other]))
})
test('readers keep a consistent view across publication', () => {
  const before = makeIndex([moduleName])
  const changes = makeIndex([])
  capture(changes, moduleName, body)
  const after = publish(before, changes)
  const search = (index: typeof before) => lookup(index, queryTerms(query), new Set([moduleName]), query)
  assert.deepEqual(search(before), [])
  assert.equal(search(after)[0]?.path, moduleName)
  assert.deepEqual(search(before), [])
})
test('a matching module test outranks a similarly named utility and unrelated test runners', async (t) => {
  const key = fixture(t)
  const target = 'server/checks/cart.test.mts'
  const files = ['server/cartTest.mts', 'scripts/check-budgets.test.mts', target, 'packages/cart/logic.mts']
  const found = await locateCode(key, files, '给 cart 的校验函数补充单测', [], async () => '', deadline())
  assert.equal(found[0].path, target)
})
test('same-length edits and directory changes invalidate watched results', async (t) => {
  const key = fixture(t)
  const root = await mkdtemp(join(tmpdir(), 'neko-hints-'))
  const file = join(root, 'box.ts')
  t.after(async () => {
    invalidateCodeIndex(key)
    await rm(root, { recursive: true, force: true })
  })
  await writeFile(file, 'AAA')
  const find = (value: string) => locateCode(key, ['box.ts'], query, [], async () => value, deadline(), root)
  assert.equal((await find(body))[0]?.path, 'box.ts')
  async function changed() {
    for (let i = 0; hasWatchedIndex(key) && i < 80; i++) await delay(10)
    assert.equal(hasWatchedIndex(key), false)
  }
  await writeFile(file, 'BBB')
  await changed()
  assert.deepEqual(await find(''), [])
  await writeFile(join(root, 'extra.ts'), 'CCC')
  await changed()
  assert.equal((await find(body))[0]?.path, 'box.ts')
})

test('a concurrent git status lock does not discard candidates during the first lookup', async (t) => {
  const key = fixture(t)
  const root = await mkdtemp(join(tmpdir(), 'neko-index-git-'))
  t.after(async () => {
    invalidateCodeIndex(key)
    await rm(root, { recursive: true, force: true })
  })
  await mkdir(join(root, '.git'))
  const lock = join(root, '.git', 'index.lock')
  const hints = await locateCode(
    key,
    ['scripts/clean-project.mts'],
    '清理项目脚本',
    [],
    async () => {
      await writeFile(lock, '')
      await unlink(lock)
      await delay(4)
      return 'export function cleanProject(){}'
    },
    deadline(),
    root
  )
  assert.equal(hints[0]?.path, 'scripts/clean-project.mts')
})

const terms = 'orchard peach price season 采收 产量 产地'
const modulePath = 'lib/orchard/peach.ts'
const generalPath = 'lib/orchard/aggregate.ts'
const broad = `export const currentPrice = 0\nexport const lastSeason = 0\n${'// 采收 产量 产地\n'.repeat(100)}`
const narrow = 'export const peachVarieties = []'
const files = [modulePath, generalPath]

function records(query = terms, allowed = files, body = narrow) {
  const index = makeIndex(files)
  capture(index, modulePath, body)
  capture(index, generalPath, broad)
  return lookup(index, queryTerms(query), new Set(allowed), query)
}
test('a matching directory, filename and exported symbol outweigh unrelated prose in a broad module', () => {
  const hints = records()
  assert.deepEqual(
    hints.map((h) => h.path),
    files
  )
  assert.deepEqual(hints[0].matchedSymbols, ['peachVarieties'])
})
test('a missing symbol, unrelated query, or explicit reference does not promote a sibling', () => {
  assert.equal(records(terms, files, 'export const pollen = 2')[0].path, generalPath)
  assert.equal(records(terms.replace('orchard', ''))[0].path, generalPath)
  assert.equal(records(`${terms} ${generalPath}`)[0].path, generalPath)
})
test('a path outside the permitted set is not a hint even when mentioned verbatim', () => {
  const hits = records(`${terms} ${modulePath}`, [generalPath])
  assert.deepEqual(
    hits.map((h) => h.path),
    [generalPath]
  )
})
