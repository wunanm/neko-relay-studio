import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { archiveFixture } from '../archiveFixture.mts'
import { errorInfo } from '../errorInfo.mts'
import { writeWorkspaceText } from '../handoffBuilder.mts'
import { captureBaseline } from '../orchestration/workspace/baseline.mts'
import { restoreCheckpoint, saveCheckpoint } from '../orchestration/workspace/checkpoint.mts'
import { createMemberWorkspace } from '../orchestration/workspace/materialize.mts'
import { computeUnifiedDiff } from '../workspaceDiff.mts'
import { readTaskArchive } from './archiveReader.mts'

const execFileAsync = promisify(execFile)

async function git(workspacePath: string, args: string[]) {
  const env = { ...process.env }

  for (const key of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_COMMON_DIR',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_NAMESPACE',
  ]) {
    delete env[key]
  }

  const { stdout } = await execFileAsync('git', ['-C', workspacePath, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...env,
      GIT_TERMINAL_PROMPT: '0',
      LC_ALL: 'C',
    },
  })

  return stdout.trim()
}

async function put(root: string, relativePath: string, content: string | Buffer) {
  const absolutePath = path.join(root, relativePath)

  await mkdir(path.dirname(absolutePath), {
    recursive: true,
  })

  await writeFile(absolutePath, content)
}

async function read(root: string, relativePath: string) {
  return readFile(path.join(root, relativePath), 'utf8')
}

async function exists(targetPath: string) {
  try {
    await access(targetPath)
    return true
  } catch (error) {
    if (errorInfo(error).code === 'ENOENT') {
      return false
    }

    throw error
  }
}

type UnifiedDiff = Awaited<ReturnType<typeof computeUnifiedDiff>>
function findFile(diff: UnifiedDiff, relativePath: string) {
  const file = diff.files.find((entry) => entry.path === relativePath)

  assert.ok(file, `Expected ${relativePath} in diff: ${JSON.stringify(diff.summary)}`)

  return file
}

function allLines(file: UnifiedDiff['files'][number]) {
  return file.hunks.flatMap((hunk) => hunk.lines)
}

function step(message: string) {
  console.log(`[workspace] ${message}`)
}

async function testDiff(workspace: { root: string }) {
  const root = workspace.root

  const diff = await computeUnifiedDiff(root)

  assert.equal(diff.isGitRepo, true)
  // The member worktree is detached. Git prints an empty branch and the API represents it as null.
  assert.equal(await git(root, ['branch', '--show-current']), '')
  assert.equal(diff.branch, null)

  assert.deepEqual(diff.summary, {
    filesChanged: 2,
    additions: 4,
    deletions: 1,
  })

  const modified = findFile(diff, 'src/index.mjs')

  assert.equal(modified.status, 'M')
  assert.equal(modified.additions, 2)
  assert.equal(modified.deletions, 1)
  assert.equal(modified.hunks.length, 1)

  assert.match(modified.hunks[0].header, /^@@ -1,3 \+1,4 @@/)

  const lines = allLines(modified)

  assert.deepEqual(lines, [
    {
      type: 'del',
      oldLine: 1,
      newLine: null,
      content: 'export const port = 3000;',
    },
    {
      type: 'add',
      oldLine: null,
      newLine: 1,
      content: 'export const port = 4000;',
    },
    {
      type: 'context',
      oldLine: 2,
      newLine: 2,
      content: 'export const mode = "base";',
    },
    {
      type: 'context',
      oldLine: 3,
      newLine: 3,
      content: 'export const enabled = true;',
    },
    {
      type: 'add',
      oldLine: null,
      newLine: 4,
      content: 'export const winner = "lane-a";',
    },
  ])

  const added = findFile(diff, 'src/new-feature.mjs')

  assert.equal(added.status, 'A')
  assert.equal(added.additions, 2)
  assert.equal(added.deletions, 0)
  assert.equal(added.hunks[0].header, '@@ -0,0 +1,2 @@')

  assert.deepEqual(allLines(added), [
    {
      type: 'add',
      oldLine: null,
      newLine: 1,
      content: 'export const feature = true;',
    },
    {
      type: 'add',
      oldLine: null,
      newLine: 2,
      content: 'export const version = 1;',
    },
  ])

  // 验证暂存后的新增文件依旧能参与 HEAD Diff。
  await git(root, ['add', '--', 'src/new-feature.mjs'])

  const staged = await computeUnifiedDiff(root)

  assert.deepEqual(staged.summary, diff.summary)
  assert.equal(findFile(staged, 'src/new-feature.mjs').status, 'A')

  step('Tracked modifications, staged additions and exact line numbers passed')
}

async function testDiffEdgeCases(workspace: { root: string }) {
  const root = workspace.root

  await rm(path.join(root, 'src/obsolete.mjs'))

  await put(root, 'HANDOFF_TO_GPT.md', 'internal handoff\n')
  await put(root, '.relay-write-example.tmp', 'temporary\n')
  await put(root, '.relay/runtime.log', 'ignored\n')
  await put(root, 'node_modules/demo.js', 'ignored\n')
  await put(root, 'dist/output.js', 'ignored\n')

  await put(root, 'binary.dat', Buffer.from([0x41, 0x00, 0x42, 0x43]))

  await put(root, 'src/中文 文件.mjs', 'const text = "你好";\r\nexport default text;')

  await put(root, 'large.txt', 'x'.repeat(256 * 1024 + 1))

  await put(root, 'empty.txt', '')

  const diff = await computeUnifiedDiff(root)

  const deleted = findFile(diff, 'src/obsolete.mjs')

  assert.equal(deleted.status, 'D')
  assert.equal(deleted.additions, 0)
  assert.equal(deleted.deletions, 1)

  assert.deepEqual(allLines(deleted), [
    {
      type: 'del',
      oldLine: 1,
      newLine: null,
      content: 'export const obsolete = true;',
    },
  ])

  const unicode = findFile(diff, 'src/中文 文件.mjs')

  assert.equal(unicode.status, 'A')
  assert.equal(unicode.additions, 2)

  assert.deepEqual(
    allLines(unicode).map((line) => line.content),
    ['const text = "你好";', 'export default text;']
  )

  const large = findFile(diff, 'large.txt')

  assert.equal(large.additions, 1)
  assert.equal(large.hunks.length, 1)
  assert.equal(large.hunks[0].lines.length, 1)
  assert.match(large.hunks[0].lines[0].content, /256 KB/)

  const empty = findFile(diff, 'empty.txt')

  assert.equal(empty.status, 'A')
  assert.equal(empty.additions, 0)
  assert.deepEqual(empty.hunks, [])

  const visible = new Set(diff.files.map((file) => file.path))

  for (const ignored of [
    'HANDOFF_TO_GPT.md',
    '.relay-write-example.tmp',
    '.relay/runtime.log',
    'node_modules/demo.js',
    'dist/output.js',
    'binary.dat',
  ]) {
    assert.equal(visible.has(ignored), false, `Unexpected diff entry: ${ignored}`)
  }

  step('Deletion, Unicode, CRLF, binary filtering and large-file summary passed')
}

async function testNonGitDiff(tempRoot: string) {
  const root = path.join(tempRoot, 'plain-directory')

  await mkdir(root, { recursive: true })

  await put(root, 'plain.txt', 'first\nsecond\n')
  await put(root, 'nested/example.mjs', 'export default 42;')
  await put(root, 'dist/ignored.js', 'ignored\n')
  await put(root, 'binary.bin', Buffer.from([1, 0, 2]))
  await put(root, '.env', 'secret')
  await put(root, 'private.txt', 'secret')
  const diff = await computeUnifiedDiff(root, { protectedPaths: [path.join(root, 'private.txt')] })

  assert.equal(diff.isGitRepo, false)
  assert.equal(diff.branch, null)

  assert.deepEqual(diff.summary, {
    filesChanged: 2,
    additions: 3,
    deletions: 0,
  })

  assert.equal(findFile(diff, 'plain.txt').status, 'U')
  assert.equal(findFile(diff, 'nested/example.mjs').status, 'U')

  step('Non-Git workspace fallback passed')
}

async function testArchive(temp: string) {
  const file = path.join(temp, 'tasks.json')
  assert.deepEqual((await readTaskArchive(file)).list(), [])
  assert.equal(await exists(file), false)
  const task = { ...archiveFixture(temp), nekoModel: 'retired-model' }
  const source = `\uFEFF${JSON.stringify({ tasks: [task] })}`
  await writeFile(file, source)
  const archive = await readTaskArchive(file)
  assert.equal(Object.isFrozen(archive), true)
  assert.deepEqual(Object.keys(archive).sort(), ['dataFile', 'get', 'list', 'stageCounts'])
  const first = archive.list()[0]
  assert('timeline' in first && Array.isArray(first.timeline))
  first.timeline.pop()
  archive.get(task.id).stage = 'APPROVED'
  const copy = archive.get(task.id)
  assert('nekoModel' in copy && 'timeline' in copy)
  assert.equal(copy.nekoModel, 'retired-model')
  assert.deepEqual(copy.timeline, task.timeline)
  assert.equal(archive.stageCounts()[task.stage], 1)
  assert.equal(await readFile(file, 'utf8'), source)
  for (const bad of [JSON.stringify([task, task]), 'bad json', '[{}]']) {
    await writeFile(file, bad)
    await assert.rejects(readTaskArchive(file), /重复任务|无法解析|无效任务/)
    assert.equal(await readFile(file, 'utf8'), bad)
  }
  step('Read-only archive validation, copy isolation and retired model identities passed')
}
async function testUnborn(temp: string) {
  const root = path.join(temp, 'unborn')
  await mkdir(root)
  await git(root, ['init', '-q', '-b', 'unborn'])
  await git(root, ['config', 'user.name', 'Existing Developer'])
  await put(root, 'example.txt', 'initial')
  await git(root, ['add', 'example.txt'])
  const before = await git(root, ['ls-files', '--stage'])
  const diff = await computeUnifiedDiff(root)
  assert.equal(findFile(diff, 'example.txt').status, 'A')
  assert.equal(await git(root, ['ls-files', '--stage']), before)
  assert.equal(await git(root, ['config', 'user.name']), 'Existing Developer')
  assert.equal(await exists(path.join(root, '.gitignore')), false)
  await assert.rejects(git(root, ['rev-parse', '--verify', 'HEAD']))
  step('Unborn repository stays untouched, no bootstrap commit or index rewrite')
}
async function testWorkspaces(temp: string) {
  const [project, store, workspaces, outside] = ['project', 'store', 'pool', 'outside'].map((name) =>
    path.join(temp, name)
  )
  for (const dir of [project, store, workspaces, outside]) await mkdir(dir)
  const original = 'export const port = 3000;\nexport const mode = "base";\nexport const enabled = true;\n'
  const changed = `${original.replace('3000', '4000')}export const winner = "lane-a";\n`
  await put(project, 'src/index.mjs', original)
  await put(project, 'src/obsolete.mjs', 'export const obsolete = true;\n')
  const receipt = await captureBaseline(project, store)
  assert(receipt)
  const args = { project, store, workspaces, receipt, taskId: 'task1', memberId: 'cat', git: 'git' }
  const first = await createMemberWorkspace(args)
  const second = await createMemberWorkspace({ ...args, memberId: 'fish' })
  assert.equal(first.mode, 'local-git')
  assert.notEqual(first.root, second.root)
  await put(first.root, 'src/index.mjs', changed)
  await put(first.root, 'src/new-feature.mjs', 'export const feature = true;\nexport const version = 1;\n')
  await testDiff(first)
  await testDiffEdgeCases(second)
  assert.equal(await read(second.root, 'src/index.mjs'), original)
  assert.equal(await read(project, 'src/index.mjs'), original)
  assert.equal(await exists(path.join(project, '.git')), false)
  const current = ({ id, revision }: { id: string; revision: number }) => ({ ...args, id, revision })
  const saved = await saveCheckpoint(current(first))
  await put(first.root, 'src/index.mjs', 'draft')
  await assert.rejects(restoreCheckpoint({ ...current(first), targetRevision: 1 }))
  assert('id' in saved.workspace && 'revision' in saved.workspace)
  const restored = await restoreCheckpoint({ ...current(saved.workspace), targetRevision: 1 })
  assert.notEqual(restored.root, first.root)
  assert.equal(await read(restored.root, 'src/index.mjs'), changed)
  assert.equal(await read(first.root, 'src/index.mjs'), 'draft')
  await put(outside, 'protected.txt', 'unchanged')
  await symlink(outside, path.join(project, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(writeWorkspaceText(project, 'link/protected.txt', 'bad'), { status: 400 })
  assert.equal(await read(outside, 'protected.txt'), 'unchanged')
  assert.ok(!(await computeUnifiedDiff(project)).files.some((file) => file.path.includes('protected.txt')))
  step('Isolated workspaces, stale checkpoint guard, draft preservation and link containment passed')
}
const temp = await mkdtemp(path.join(os.tmpdir(), 'neko-workspace-'))
try {
  await testArchive(temp)
  await testNonGitDiff(temp)
  await testUnborn(temp)
  await testWorkspaces(temp)
} finally {
  await rm(temp, { recursive: true, force: true, maxRetries: 4 })
}
