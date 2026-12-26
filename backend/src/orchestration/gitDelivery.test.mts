import { taskFixture } from './sparseFixture.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { gitDelivery, publishDraft } from './gitDelivery.mjs'
const sha = (value: string) => createHash('sha256').update(value).digest('hex')
test('Git / real isolated repo, exact subset in independent branch, staged file unchanged, stale preview refused', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'neko git 中文-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }))
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true }).trim()
  const put = (name: string, body: string) => writeFile(path.join(root, name), body)
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'local@example.invalid')
  git('config', 'user.name', 'Test')
  git('config', 'core.autocrlf', 'false')
  git('config', 'commit.gpgsign', 'false')
  await put('price 中文.js', 'initial')
  await put('old.js', 'remove')
  await put('mine.js', 'unchanged')
  git('add', '.')
  git('commit', '-qm', 'base')
  git('remote', 'add', 'origin', 'https://github.com/example/fixture.git')
  const head = git('rev-parse', 'HEAD')
  await put('price 中文.js', 'new')
  await put('mine.js', 'staged')
  git('add', 'mine.js')
  await put('mine.js', 'mine')
  await put('more.js', 'fresh')
  await rm(path.join(root, 'old.js'))
  const index = git('ls-files', '--stage')
  const task = taskFixture({
    id: 'core-test',
    title: '验证',
    updatedAt: 'A',
    workspacePath: root,
    orchestration: {
      status: 'completed',
      project: {
        files: ['price 中文.js', 'more.js', 'old.js'],
        source: { 'price 中文.js': 'initial', 'old.js': 'remove' },
        baseline: { 'price 中文.js': sha('initial'), 'more.js': null, 'old.js': sha('remove') },
      },
      documents: { 'price 中文.js': 'new', 'more.js': 'fresh', 'old.js': null },
      testResult: { status: 'passed', passed: 2, skipped: 1 },
    },
  })
  const run = (args: Parameters<typeof gitDelivery>[1]) => gitDelivery(task, args)
  const p = await run({ action: 'preview', files: ['old.js', 'price 中文.js'] })
  assert.equal(p.repo, 'example/fixture')
  assert.equal(p.head, head)
  assert.equal(git('branch', '--format=%(refname:short)'), 'main')
  const input = { action: 'commit', files: p.files, confirmed: true, digest: p.digest }
  await assert.rejects(run({ ...input, files: ['mine.js'] }), /勾选/)
  await assert.rejects(run({ ...input, digest: 'wrong' }), /预览/)
  const done = await run(input)
  assert('commit' in done)
  const repeated = await run(input)
  assert('commit' in repeated)
  assert.equal(repeated.commit, done.commit)
  assert.equal(git('show', `${done.commit}:price 中文.js`), 'new')
  assert.equal(git('show', `${done.commit}:mine.js`), 'unchanged')
  assert.equal(git('ls-tree', '--name-only', done.commit, '--', 'more.js', 'old.js'), '')
  assert.equal(git('rev-parse', 'HEAD'), head)
  assert.equal(git('ls-files', '--stage'), index)
  await assert.rejects(run({ ...input, action: 'draft' }), /外部发布/)
  await put('price 中文.js', 'outside')
  await assert.rejects(run(input), /外部改动/)
  await assert.rejects(gitDelivery(task, input, { env: { NEKO_CORE_GIT: '0' } }), /已关闭/)
})
test('Git / draft preflight uses the existing branch after a lost response, duplicate draft cannot be issued', async () => {
  const view = {
    head: 'a',
    repo: 'n/test',
    base: 'main',
    branch: 'codex/neko-1',
    body: 'body',
    title: 'title',
  }
  let pushed = 0,
    created = 0,
    existing = false,
    pr: { url: string; [field: string]: unknown },
    logged = false
  const run = async (bin: unknown, args: string[]) => {
    if (args[0] === 'auth') {
      assert.equal(bin, 'gh')
      if (!logged) throw Error('login')
      return ''
    }
    if (args[0] === 'ls-remote') return `a\trefs/heads/main${pushed ? `\nb\trefs/heads/${view.branch}` : ''}`
    if (args[0] === 'push') {
      assert.equal(++pushed, 1)
      assert.ok(args.includes(`b:refs/heads/${view.branch}`))
      return ''
    }
    if (args[1] === 'list') return JSON.stringify(existing ? [pr] : [])
    assert.equal(args[1], 'create')
    assert.ok(args.includes('--draft'))
    if (++created === 1) throw Error('network')
    pr = {
      headRefOid: 'b',
      isCrossRepository: false,
      headRefName: view.branch,
      baseRefName: 'main',
      url: 'https://github.com/n/test/pull/4',
      isDraft: true,
      state: 'OPEN',
    }
    existing = true
    return pr.url
  }
  await assert.rejects(publishDraft(view, 'b', run), /login/)
  assert.equal(pushed, 0)
  logged = true
  await assert.rejects(publishDraft(view, 'b', run), /network/)
  assert.equal((await publishDraft(view, 'b', run)).draft, true)
  assert.ok((await publishDraft(view, 'b', run)).reused)
  assert.equal(pushed, 1)
  assert.equal(created, 2)
  await assert.rejects(publishDraft(view, 'other', run), /同名/)
})
