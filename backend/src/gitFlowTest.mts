import { taskFixture } from './orchestration/sparseFixture.mts'
import { tcpPort } from './tcpPort.mts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fishRoute } from './fish.mts'
import { parseDsh, failureReason } from './team.mts'
import { gitText } from './gitText.mts'
import { gitLock } from './gitFlow.mts'
import { gitDelivery } from './orchestration/gitDelivery.mts'
import { fingerprint } from './workspaceFiles.mts'
import { createRelayServer } from './server.mts'
const tmp = await mkdtemp(path.join(os.tmpdir(), 'neko-phase4-'))
const msg = gitText(
  {
    title: 'A@B',
    nekoSummary: '<X> sk-proj-abcdefgh123',
    reviewChecklist: [
      { label: 'L', checked: true },
      { label: 'L', checked: false },
    ],
  },
  ['a', 'a']
)
assert.ok(
  msg.includes('＠') && msg.includes('&lt;X&gt;') && !msg.includes('abcdefgh') && msg.includes('- [ ] L')
)
assert.equal(gitText(null, null), '')
assert.ok(gitText({ title: '<'.repeat(9000) }, Array(200).fill('a')).length <= 4000)
assert.throws(() => parseDsh('{"reason":{"kind":"max-tokens"}}'), /max-tokens/)
assert.match(failureReason(Error('DSH max-tokens')), /输出达到/)
const req = { bindAccount: () => true, prompt: '', signal: new AbortController().signal, onDelta: () => {} }
const testRoute = (
  mode: string,
  coupons: number | null,
  run: (route: { onDelta: (data: { textDelta: string }) => void }) => Promise<number> = async () => 2
) =>
  fishRoute(
    mode,
    async () => 1,
    async (route) => {
      assert(route && typeof route === 'object' && 'onDelta' in route && typeof route.onDelta === 'function')
      const { onDelta } = route
      return run({ onDelta: (data) => onDelta(data) })
    },
    () => {},
    async () => ({ coupons })
  )(req)
assert.equal(await testRoute('auto', 2), 1)
await assert.rejects(testRoute('auto', 0), /暂停/)
await assert.rejects(testRoute('auto', null), /暂停/)
assert.equal(await testRoute('switch', 0), 2)
assert.equal(
  await testRoute('harness', 0, async () => {
    throw Error('ENOENT')
  }),
  1
)
await assert.rejects(
  testRoute('harness', 1, async (r) => {
    r.onDelta({ textDelta: 'x' })
    throw Error('ENOENT')
  }),
  /ENOENT/
)
await assert.rejects(
  testRoute('harness', 1, async () => {
    throw Error('quota')
  }),
  /quota/
)
console.log('PASS routing, pause, failover, partial output, token ceiling and PR sanitization')
let server: Awaited<ReturnType<typeof createRelayServer>> | undefined
try {
  const root = path.join(tmp, 'repo')
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true }).trim()
  execFileSync('git', ['init', '-q', '-b', 'fixture', root], { windowsHide: true })
  git('config', 'core.autocrlf', 'false')
  git('config', 'commit.gpgsign', 'false')
  git('config', 'user.name', 'Neko Test')
  git('config', 'user.email', 'test@example.invalid')
  const put = (n: string, v: string) => writeFile(path.join(root, n), v)
  await put('a.txt', 'old')
  await put('b.txt', 'b')
  await put('c.txt', 'c')
  git('add', '.')
  git('commit', '-qm', 'base')
  const task = {
    id: 'g1',
    title: 'test',
    stage: 'APPROVED',
    workspacePath: root,
    command: 'test',
    timeline: [],
    reviewChecklist: [],
    artifacts: [],
  }
  const dataFile = path.join(tmp, 'tasks.json')
  await writeFile(dataFile, JSON.stringify([task]))
  server = await createRelayServer({ port: 0, projectRoot: tmp, dataFile })
  const retired = await fetch(`http://127.0.0.1:${tcpPort(server)}/api/tasks/g1/git/checkpoint`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })
  assert.equal(retired.status, 409)
  assert.equal((await retired.json()).code, 'LEGACY_READ_ONLY')
  assert.equal(await readFile(dataFile, 'utf8'), JSON.stringify([task]))
  const current = taskFixture({
    id: 'core-git',
    title: '验证 Git 交付',
    workspacePath: root,
    updatedAt: 'A',
    orchestration: {
      status: 'completed',
      project: {
        files: ['a.txt', '新 文件.txt'],
        source: { 'a.txt': 'old' },
        baseline: { 'a.txt': await fingerprint(path.join(root, 'a.txt')), '新 文件.txt': null },
      },
      documents: { 'a.txt': 'changed', '新 文件.txt': 'added' },
      testResult: { status: 'passed', passed: 2, skipped: 1 },
    },
  })
  await put('a.txt', 'changed')
  await put('b.txt', 'keep staged')
  git('add', 'b.txt')
  await put('c.txt', 'unstaged')
  await put('新 文件.txt', 'added')
  const head = git('rev-parse', 'HEAD')
  const index = git('ls-files', '--stage')
  const deliver = (input: Parameters<typeof gitDelivery>[1]) =>
    gitDelivery(current, input, { env: { ...process.env, NEKO_GIT_PUBLISH: '0' } })
  const preview = await deliver({ action: 'preview', files: ['a.txt', '新 文件.txt'] })
  const input = { action: 'commit', files: preview.files, confirmed: true, digest: preview.digest }
  await assert.rejects(deliver({ ...input, files: ['../x'] }))
  await assert.rejects(deliver({ ...input, digest: 'stale' }), /预览/)
  await assert.rejects(deliver({ ...input, action: 'draft' }), /外部发布/)
  await gitLock(root, () => assert.rejects(deliver(input), /工作区/))
  await put('a.txt', 'manual')
  await assert.rejects(deliver(input), /外部改动/)
  await put('a.txt', 'changed')
  const done = await deliver(input)
  assert('commit' in done)
  assert.equal(git('show', `${done.commit}:新 文件.txt`), 'added')
  assert.equal(git('show', `${done.commit}:b.txt`), 'b')
  assert.equal(git('rev-parse', 'HEAD'), head)
  assert.equal(git('ls-files', '--stage'), index)
  assert.equal(await readFile(path.join(root, 'c.txt'), 'utf8'), 'unstaged')
  const repeated = await deliver(input)
  assert('commit' in repeated)
  assert.equal(repeated.commit, done.commit)
  console.log(
    'PASS archive write blocked, stale preview, conflict, selective commit, staged preservation and PR guard'
  )
} finally {
  await server?.shutdown()
  await rm(tmp, { recursive: true, force: true })
}
