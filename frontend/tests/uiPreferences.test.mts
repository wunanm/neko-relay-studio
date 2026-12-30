import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/services/uiPreferences.ts', import.meta.url))],
  write: false,
  format: 'esm',
  bundle: true,
})
const { createPreferences, readPaneWidth } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
)
function mock(persisted: Record<string, string>, list: Record<string, string>) {
  const storage = new Map(Object.entries(list))
  const calls: Array<object> = []
  const prefs = createPreferences(() => ({
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  }))
  const request = async (path: string, init?: { body?: string }) => {
    assert.equal(path, '/api/orchestration/preferences')
    if (!init?.body) return { values: { ...persisted } }
    const payload = JSON.parse(init.body)
    calls.push(payload)
    if (payload.ifMissing && Object.hasOwn(persisted, payload.key)) return { saved: false }
    if (payload.value === null) delete persisted[payload.key]
    else persisted[payload.key] = payload.value
    return { saved: true }
  }
  return { storage, calls, request, prefs }
}
test('SQLite wins, migration is insert-only and excludes credentials, phone proofs, and legacy groups', async () => {
  const persisted = { 'neko:last-channel': 'newer' }
  const { storage, calls, request, prefs } = mock(persisted, {
    'neko:last-channel': 'old',
    'neko.scene.character': 'fish',
    nekoProof: 'TEST',
    'neko:history:other-channel': 'recent',
  })
  await prefs.preload(request)
  await prefs.flush()
  assert.equal(prefs.getItem('neko:last-channel'), 'newer')
  assert.deepEqual(calls, [{ key: 'neko.scene.character', value: 'fish', ifMissing: true }])
  assert.deepEqual([...storage.keys()], ['nekoProof', 'neko:history:other-channel'])
  prefs.setItem('neko:last-channel', 'one')
  prefs.setItem('neko:last-channel', 'two')
  prefs.removeItem('neko.scene.character')
  await prefs.flush()
  assert.deepEqual(persisted, { 'neko:last-channel': 'two' })
})
test('a newer window wins an import race and failed inserts keep the old value', async () => {
  const persisted: Record<string, string> = {}
  const { prefs, storage, request } = mock(persisted, { 'neko:last-task': 'old', 'neko:split': '60' })
  await prefs.preload((path: string, init?: { body?: string }) => {
    if (init?.body) {
      const { key } = JSON.parse(init.body)
      if (key === 'neko:split') throw Error('offline')
      persisted['neko:last-task'] = 'raced'
    }
    return request(path, init)
  })
  await prefs.flush()
  assert.equal(prefs.getItem('neko:last-task'), 'raced')
  assert.equal(storage.get('neko:split'), '60')
  assert.equal(storage.has('neko:last-task'), false)
})
test('only a SQLite confirmation can skip the deferred history scan', async () => {
  const persisted: Record<string, string> = {}
  const { prefs, request, calls } = mock(persisted, { history_migrated_v63: '1' })
  await prefs.preload(request)
  assert.equal(prefs.historyMigrated(), false)
  persisted.history_migrated_v63 = '1'
  await prefs.preload(request)
  assert.equal(prefs.historyMigrated(), true)
  assert.deepEqual(calls, [])
})

test('desktop and SQLite reads overlap, but the desktop bookmark is applied last', async () => {
  for (const desktopFirst of [true, false]) {
    const persisted = { 'neko:last-terminal': 'older', 'neko:history:restored': 'old-call' }
    const { prefs, request, calls } = mock(persisted, {})
    const sqlite = Promise.withResolvers<void>()
    const desktop = Promise.withResolvers<void>()
    const started: string[] = []
    const loaded = prefs.preload(
      async (path: string, init?: { body?: string }) => {
        if (!init?.body) {
          started.push('sqlite')
          await sqlite.promise
        }
        return request(path, init)
      },
      async () => {
        started.push('desktop')
        await desktop.promise
        return { task: 'restored', call: 'new-call' }
      }
    )
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.deepEqual(started.sort(), ['desktop', 'sqlite'])
    const [first, last] = desktopFirst ? [desktop, sqlite] : [sqlite, desktop]
    first.resolve()
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.deepEqual(calls, [])
    assert.notEqual(prefs.getItem('neko:last-terminal'), 'restored')
    last.resolve()
    await loaded
    await prefs.flush()
    assert.equal(prefs.getItem('neko:last-terminal'), 'restored')
    assert.deepEqual(persisted, { 'neko:last-terminal': 'restored', 'neko:history:restored': 'new-call' })
  }
})

test('an unavailable desktop preserves the workspace bookmark, an explicit clear removes it', async () => {
  for (const value of [undefined, Error('IPC disconnected'), null]) {
    const { prefs, request } = mock({ 'neko:last-terminal': 'workspace' }, {})
    await prefs.preload(request, async () => {
      if (value instanceof Error) throw value
      return value
    })
    await prefs.flush()
    assert.equal(prefs.getItem('neko:last-terminal'), value === null ? null : 'workspace')
  }
})

test('shared workbench width takes precedence over the old left split', () => {
  const width = (values: Record<string, string>) =>
    readPaneWidth({ getItem: (key: string) => values[key] ?? null })
  assert.equal(width({}), 50)
  assert.equal(width({ 'neko:split': '60' }), 40)
  assert.equal(width({ 'neko:split': '60', 'neko:pane-percent': '55' }), 55)
  assert.equal(width({ 'neko:pane-percent': 'n/a' }), 50)
  assert.equal(width({ 'neko:pane-percent': '95' }), 65)
})
