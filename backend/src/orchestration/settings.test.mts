import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, readFile, writeFile, link } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { hostSettings, settingsPaths } from '../settings.mjs'
import { projects } from '../projects.mjs'
import { createRelayServer } from '../server.mjs'
import { createExtensions } from '../extensions.mjs'
import { profileStore } from '../../../desktop/profileStore.mjs'

async function sandbox(t: import('node:test').TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'neko-config-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))
  const file = path.join(root, 'tasks.json')
  return { root, file }
}
const grant = { schema: 1, entries: { 'task-overview': { enabled: true, grants: ['tasks.count'] } } }
const disabled = { schema: 1, entries: {} }
const asDoc = (doc: unknown) => doc

test('settings / migrate each validated domain once, retire sidecars and protect every local file', async (t) => {
  const { root, file } = await sandbox(t)
  const sources = {
    extensions: grant,
    ecosystem: { schema: 1, items: [] },
    mcp: { schema: 1, servers: [], history: [] },
    skills: {
      schema: 1,
      items: [
        { id: 'writing', source: '# Write\nWrite simply.', models: ['gpt'], project: null, enabled: false },
      ],
    },
  }
  const protections = settingsPaths(file, `${file}.projects.json`)
  for (const [name, doc] of Object.entries(sources)) {
    const { file: legacy } = hostSettings(file, name)
    await writeFile(legacy, JSON.stringify(doc))
    assert(protections.includes(legacy))
    assert(protections.includes(`${legacy}.pre-sqlite`))
  }
  const server = await createRelayServer({
    port: 0,
    dataFile: file,
    projectRoot: root,
    env: {},
    orchestration: { pickAcp: async () => '' },
  })
  await server.shutdown()
  for (const [name, doc] of Object.entries(sources)) {
    const settings = hostSettings(file, name)
    assert.deepEqual(settings.read(asDoc), doc)
    await assert.rejects(readFile(settings.file), { code: 'ENOENT' })
    assert.deepEqual(JSON.parse(await readFile(`${settings.file}.pre-sqlite`, 'utf8')), doc)
  }
  for (const suffix of ['', '-journal', '-wal', '-shm'])
    assert(protections.includes(path.join(root, `local-settings.sqlite${suffix}`)))
})

test('settings / reject stale writers, replayed grants, malformed input and linked files', async (t) => {
  const { file, root } = await sandbox(t)
  const one = hostSettings(file, 'extensions')
  const two = hostSettings(file, 'extensions')
  await writeFile(one.file, JSON.stringify(grant))
  assert.deepEqual(one.read(asDoc), grant)
  assert.deepEqual(two.read(asDoc), grant)
  one.save(disabled)
  assert.throws(() => two.save(grant), { status: 409 })
  assert.throws(() => two.assertCurrent(), { status: 409 })
  assert.deepEqual(hostSettings(file, 'extensions').read(asDoc), disabled)
  await writeFile(one.file, JSON.stringify(grant))
  assert.throws(() => one.read(asDoc), { status: 409 })
  const other = createExtensions({ dataFile: path.join(root, 'other.json'), stageCounts: () => ({}) })
  await writeFile(
    other.file,
    JSON.stringify({ schema: 1, entries: { unknown: { enabled: true, grants: [] } } })
  )
  await assert.rejects(other.list(), { status: 503 })
  await assert.rejects(readFile(`${other.file}.pre-sqlite`), { code: 'ENOENT' })
  const linked = hostSettings(file, 'mcp')
  await link(other.file, linked.file)
  assert.throws(() => linked.read(asDoc), /链接/)
})

test('settings / portable memory restores note order and versions, keeps machine permissions local', async (t) => {
  const { root } = await sandbox(t)
  const source = path.join(root, 'source')
  const profile = profileStore(path.join(root, 'app'), '7.0')
  const workspace = process.platform === 'win32' ? root.toLowerCase() : root
  await mkdir(source)
  await mkdir(profile.live, { recursive: true })
  const sourceFile = path.join(source, 'tasks.json')
  const liveFile = path.join(profile.live, 'tasks.json')
  const sourceBook = projects({ dataFile: sourceFile, list: () => [] })
  const old = [
    {
      root: workspace,
      notes: [{ id: 'old', text: 'old' }],
      reports: [{ taskId: 'task', entries: [{ model: 'model', usage: 1 }] }],
      version: 3,
    },
  ]
  await writeFile(sourceBook.file, JSON.stringify(old))
  await sourceBook.memory(workspace, { action: 'save', text: 'new', version: 3 })
  const origin = hostSettings(sourceFile, 'extensions')
  origin.save(grant)
  const local = hostSettings(liveFile, 'extensions')
  local.save(disabled)
  const imported = await profile.importData(source)
  assert.equal(imported.memory, 2)
  for (const name of ['local-settings.sqlite', 'tasks.json.extensions.json']) {
    await assert.rejects(readFile(path.join(profile.root, 'backups', imported.id, 'data', name)), {
      code: 'ENOENT',
    })
  }
  await profile.swap(imported.id)
  assert.equal(await profile.recover(), true)
  await profile.finish()
  assert.deepEqual(hostSettings(liveFile, 'extensions').read(asDoc), disabled)
  const book = projects({ dataFile: liveFile, list: () => [] })
  assert.deepEqual(await book.lessons(workspace), ['new', 'old'])
  assert.deepEqual(await book.usage({ workspacePath: workspace, id: 'task' }), [{ model: 'model', usage: 1 }])
  await assert.rejects(book.memory(workspace, { action: 'forget', id: 'old', version: 3 }), { status: 409 })
  await book.memory(workspace, { action: 'forget', id: 'old', version: 4 })
  const saved = await profile.save()
  assert.equal(saved.memory, 1)
  assert.deepEqual(await projects({ dataFile: liveFile, list: () => [] }).lessons(workspace), ['new'])
})
