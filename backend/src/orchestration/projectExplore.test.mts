import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import os from 'node:os'
import { link, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { createProjectReader } from './projectExplore.mts'

async function project(t: import('node:test').TestContext) {
  const temp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'neko-chat-source-')))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const root = path.join(temp, 'project')
  const file = (name: string) => path.join(root, name)

  const put = async (name: string, contents: string | Buffer = 'hidden-marker') => {
    await mkdir(path.dirname(file(name)), { recursive: true })
    await writeFile(file(name), contents)
  }
  const reader = (options = {}) => createProjectReader({ root, options })
  await put('src/main.ts', 'one\r\nexport const name = "猫猫"\r\nthree\r\nfour\r\nfive')
  return { root, put, reader, file, temp }
}
const denied = { code: 'PROJECT_READ_REJECTED' }
const read = (
  reader: Pick<ReturnType<typeof createProjectReader>, 'run'>,
  path: string,
  startLine = 1,
  endLine = 20
) => reader.run('project_read', { path, startLine, endLine })

test('project tools return only bounded snippets, use literal case-insensitive search and record exact line ranges', async (t) => {
  const { reader, put, file } = await project(t)
  await put('src/docs.md', 'name')
  await put('src/sub/extra.ts', 'const answer = "a.*b"')
  const { tools, run, records } = reader()
  assert.deepEqual(
    tools.map((tool) => tool.function.name),
    ['project_list', 'project_search', 'project_read']
  )
  const paths = await run('project_list', { subpath: 'src', pattern: '**/*.ts' })
  assert.deepEqual(paths.split('\n').sort(), ['src/main.ts', 'src/sub/extra.ts'])
  assert.deepEqual(records, [])
  const match = await run('project_search', { query: 'NAME', glob: 'src/ma?n.ts' })
  assert.equal(match, 'src/main.ts:1-3\n1 | one\n2 | export const name = "猫猫"\n3 | three')
  assert.equal(
    await run('project_search', { query: 'a.*b' }),
    'src/sub/extra.ts:1-1\n1 | const answer = "a.*b"'
  )
  assert.equal(await read({ run }, 'src/main.ts', 4), 'src/main.ts:4-5\n4 | four\n5 | five')
  assert.deepEqual(records, [
    { path: 'src/main.ts', startLine: 1, endLine: 3 },
    { path: 'src/sub/extra.ts', startLine: 1, endLine: 1 },
    { path: 'src/main.ts', startLine: 4, endLine: 5 },
  ])
  assert.equal(await readFile(file('src/sub/extra.ts'), 'utf8'), 'const answer = "a.*b"')
})

test('blocked paths never appear in listings or searches and cannot be supplied directly', async (t) => {
  const { reader, put, file } = await project(t)
  const deniedFiles = [
    '.env',
    '.git/hidden.ts',
    'src/.env.test',
    'node_modules/dep/a.js',
    'vendor/a.ts',
    'dist/app.js',
    'build/out.js',
    'auth.json',
    'token.json',
    'private/key.ts',
    'id_rsa',
    'credentials.txt',
    'client_secret.json',
    'src/server.pem',
    'src/secret.json',
    'service-account.json',
    'data/protected.json',
  ]
  await Promise.all(deniedFiles.map((name) => put(name)))
  const options = {
    protectedPaths: [file('private'), file('data/protected.json')],
    includeOutputs: ['build', 'dist'],
  }
  const tools = reader(options)
  assert.equal(await tools.run('project_list', {}), 'src/main.ts')
  assert.equal(await tools.run('project_search', { query: 'hidden-marker' }), '')
  for (const name of [
    ...deniedFiles,
    '../outside.ts',
    'src/../src/main.ts',
    './src/main.ts',
    '/root/file.ts',
    'C:/src/main.ts',
    'src\\main.ts',
    'src/main.ts:ads',
    'src/PRN.ts',
    'src//main.ts',
    'src/SECRE~1.ts',
    'src/main.ts.',
  ]) {
    await assert.rejects(read(reader(options), name), denied)
  }
  for (const subpath of ['dist', '../outside', 'private', '.git']) {
    await assert.rejects(reader(options).run('project_list', { subpath }), denied)
  }
})

test('file types and credential content are blocked for search and direct reads, including secrets after requested lines', async (t) => {
  const { reader, put } = await project(t)
  const invalid = {
    'keys.ts': 'hidden-marker\nconst apiKey = "value12345"',
    'login.txt': 'hidden-marker\npassword = hunter2',
    'other.md': 'hidden-marker\n-----BEGIN OPENSSH PRIVATE KEY-----',
    'access.ts': 'hidden-marker\nconst value = "sk-abcdefghijklmnopqrstuvwxyz"',
    'binary.txt': Buffer.from([0, 1, 2, 3]),
    'invalid.txt': Buffer.from([255]),
    'large.txt': 'x'.repeat(256 * 1024 + 1),
  }
  for (const [name, body] of Object.entries(invalid)) {
    await put(name, body)
    await assert.rejects(read(reader(), name, 1, 1), denied)
  }
  const tools = reader()
  assert.equal(await tools.run('project_search', { query: 'hidden-marker' }), '')
  assert.deepEqual(tools.records, [])
})

test('directory and file aliases cannot escape the project, and a replaced root invalidates a grant', async (t) => {
  const { reader, root, file, put, temp } = await project(t)
  await put('../outside/hidden.ts')
  await symlink(path.join(temp, 'outside'), file('linked'), 'junction')
  await link(path.join(temp, 'outside/hidden.ts'), file('alias.ts'))
  const tools = reader()
  assert.equal(await tools.run('project_list', {}), 'src/main.ts')
  await assert.rejects(read(reader(), 'linked/hidden.ts'), denied)
  await assert.rejects(read(reader(), 'alias.ts'), denied)
  await assert.rejects(reader().run('project_list', { subpath: 'linked' }), denied)
  await rename(root, path.join(temp, 'previous'))
  await put('src/main.ts', 'changed')
  await assert.rejects(read(tools, 'src/main.ts'), denied)
  assert.deepEqual(tools.records, [])
})

test('invalid tools or arguments, cancellation and concurrent use stop the reader', async (t) => {
  const { reader, root } = await project(t)
  for (const [name, args] of [
    ['execute', {}],
    ['project_search', { query: 'needle', shell: true }],
    ['project_list', { pattern: '../*' }],
    ['project_read', { path: 'src/main.ts', startLine: 0, endLine: 1 }],
    ['project_read', { path: 'src/main.ts', startLine: 1, endLine: 201 }],
    ['project_search', { query: ' ' }],
    ['project_search', { query: 'foo\nbar' }],
    ['project_list', []],
  ] as const) {
    const tools = reader()
    await assert.rejects(tools.run(name, args), denied)
    await assert.rejects(read(tools, 'src/main.ts'), denied)
  }
  const controller = new AbortController()
  const cancelled = createProjectReader({ root, signal: controller.signal })
  controller.abort()
  await assert.rejects(cancelled.run('project_list', {}), { name: 'AbortError' })
  const tools = reader()
  const attempts = await Promise.allSettled([read(tools, 'src/main.ts'), read(tools, 'src/main.ts')])
  assert(attempts.every((result) => result.status === 'rejected'))
  assert.deepEqual(tools.records, [])
})

test('tool count and cumulative UTF-8 response limits include headers and do not record failed reads', async (t) => {
  const { reader, put } = await project(t)
  const calls = reader()
  for (let i = 0; i < 8; i++) await calls.run('project_list', {})
  await assert.rejects(calls.run('project_list', {}), denied)
  const tools = reader()
  await put('text.txt', '猫'.repeat(7000))
  const answer = await read(tools, 'text.txt')
  assert(Buffer.byteLength(answer) > 20000)
  await assert.rejects(read(tools, 'text.txt'), denied)
  assert.equal(tools.records.length, 1)
  const search = reader()
  await put('over.txt', '猫'.repeat(14000))
  await assert.rejects(search.run('project_search', { query: '猫', glob: 'over.txt' }), denied)
  assert.deepEqual(search.records, [])
})

test('search budget counts files read even when no matching material is returned', async (t) => {
  const { reader, put } = await project(t)
  const content = 'abcdefgh'.repeat(32768)
  for (let i = 0; i < 11; i++) await put(`items/${i}.txt`, content)
  const tools = reader()
  const query = { query: 'absent', glob: '*.txt' }
  assert.equal(await tools.run('project_search', query), '')
  assert.equal(await tools.run('project_search', query), '')
  await assert.rejects(tools.run('project_search', query), denied)
  assert.deepEqual(tools.records, [])
})
