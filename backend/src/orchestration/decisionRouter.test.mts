import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { DraftInput, L1TriageOutput, ReconSnapshot } from '../contracts.mjs'
import { parseTriage, routeDecision, triageSchema } from './decisionRouter.mts'
import { executionScope } from '../../../packages/protocol/index.mts'
import { recon, safeReconPath } from './recon.mts'

const base: Partial<DraftInput> = {
  mode: 'smart',
  workspacePath: '/project',
  command: '修正菜单定位',
  planning: { proposeFiles: true },
}
const snapshot = (...files: string[]): ReconSnapshot => ({
  isGitRepo: false,
  headCommit: null,
  dirtyPaths: [],
  explicitPaths: files,
  candidatePaths: [],
  totalTrackedFiles: files.length,
  detectedRunners: [],
  elapsedMs: 0,
  lineCounts: Object.fromEntries(files.map((name) => [name, 600])),
})
const result: L1TriageOutput = {
  route: 'routine_code',
  taskType: 'bug_fix',
  difficulty: 'low',
  writeScope: ['app.ts'],
  needsIndependentReview: false,
  acceptance: ['菜单不被遮挡'],
  why: '单文件修改',
}

async function workspace(t: TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), 'neko-recon-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  return dir
}

test('L0 handles text and single-seat requests locally, with no workspace probe for text', async () => {
  for (const input of [
    { ...base, workspacePath: '' },
    { ...base, planning: { textOnly: true } },
    { ...base, mode: 'single', singleAgent: 'writer' },
  ]) {
    const local = await recon(input)
    assert.deepEqual(local, snapshotWithoutFiles())
    assert.deepEqual(routeDecision(input, local), {
      decisionTier: 'L0',
      verificationTier: 'V0',
      textOnly: true,
      writeScope: [],
    })
  }
  function snapshotWithoutFiles() {
    const { lineCounts, ...empty } = snapshot()
    return empty
  }
})

test('a mention only bypasses planning with one explicitly selected worker and no requested writes', () => {
  const input = {
    ...base,
    command: '@writer 请简要说明',
    planning: {},
    selection: { candidates: ['writer'] },
  }
  assert.equal(routeDecision(input, snapshot()).decisionTier, 'L0')
  assert.equal(routeDecision({ ...input, command: '@another 请简要说明' }, snapshot()).decisionTier, 'L1')
  assert.equal(
    routeDecision({ ...input, selection: { candidates: ['writer', 'other'] } }, snapshot()).decisionTier,
    'L1'
  )
  assert.equal(routeDecision({ ...input, planning: { proposeFiles: true } }, snapshot()).decisionTier, 'L1')
})

test('one verified file within both limits needs no planning invocation and retains its exact scope', () => {
  const local = snapshot('src/main.ts')
  const input = { ...base, command: '改'.repeat(1200) }
  assert.deepEqual(routeDecision(input, local), {
    decisionTier: 'L0',
    verificationTier: 'V1',
    textOnly: false,
    writeScope: ['src/main.ts'],
  })
  assert.equal(routeDecision({ ...input, command: `${input.command}字` }, local).decisionTier, 'L1')
  assert.equal(routeDecision(input, { ...local, lineCounts: { 'src/main.ts': 601 } }).decisionTier, 'L1')
  assert.equal(routeDecision(input, { ...local, lineCounts: undefined }).decisionTier, 'L1')
  assert.equal(routeDecision(input, { ...local, requestedPaths: 2 }).decisionTier, 'L1')
  assert.equal(routeDecision({ ...input, planning: { files: ['other.ts'] } }, local).decisionTier, 'L1')
  assert.equal(routeDecision({ ...input, planning: { proposeFiles: false } }, local).decisionTier, 'L1')
  assert.equal(
    routeDecision({ ...input, planning: { ...input.planning, references: ['src/main.ts'] } }, local)
      .decisionTier,
    'L1'
  )
})

test('explicit multi-module work and prescribed checks go directly to the full planner', () => {
  const local = snapshot('app.ts')
  for (const planning of [
    { visual: true },
    { directoryOps: [{ from: 'old', to: 'new' }] },
    { generateTests: true },
    { pytest: true },
    { adapter: 'rust' },
    { exploration: { exclude: [] } },
  ])
    assert.equal(routeDecision({ ...base, planning }, local).decisionTier, 'L2')
  const group = { mode: 'fixed', size: 2, parallelism: 2, members: ['a', 'b'] }
  assert.equal(routeDecision({ ...base, team: group }, local).decisionTier, 'L2')
  assert.equal(routeDecision({ ...base, team: { ...group, mode: 'auto' } }, local).decisionTier, 'L0')
  assert.equal(
    routeDecision({ ...base, command: '两位工友独立审查', planning: { textOnly: true } }, snapshot())
      .decisionTier,
    'L2'
  )
  assert.equal(
    routeDecision(base, snapshot('backend/a.ts', 'frontend/b.ts', 'desktop/c.ts')).decisionTier,
    'L2'
  )
  assert.equal(routeDecision(base, snapshot('a.ts', 'b.ts', 'c.ts', 'd.ts')).decisionTier, 'L2')
  const change = { ...base, command: '数据库迁移并调整 UI' }
  assert.equal(routeDecision(change, { ...local, candidatePaths: ['a', 'b', 'c', 'd'] }).decisionTier, 'L2')
  assert.equal(routeDecision(change, local).decisionTier, 'L1')
})

test('a single triage response is sufficient to classify and validate the exact candidate scope', () => {
  const local = snapshot('app.ts', 'menu.ts')
  assert.equal(routeDecision(base, local).decisionTier, 'L1')
  const triage = (data: object) => parseTriage(JSON.stringify({ ...result, ...data }), local, base)
  assert.deepEqual(triage({}), result)
  assert.deepEqual(triage({ needsIndependentReview: true }), { ...result, needsIndependentReview: true })
  assert.deepEqual(triage({ route: 'escalate_complex' })?.writeScope, [])
  assert.equal(triage({ route: 'routine_text', writeScope: [] })?.route, 'routine_text')
  assert.deepEqual(new Set(triageSchema.required), new Set(Object.keys(result)))
  for (const value of [
    { writeScope: [] },
    { writeScope: ['unknown.ts'] },
    { writeScope: ['app.ts', 'app.ts'] },
    { writeScope: ['app.ts', 'menu.ts', 'x.ts', 'y.ts'] },
    { writeScope: ['../app.ts'] },
    { acceptance: [] },
    { acceptance: [''] },
    { acceptance: ['a', 'b', 'c', 'd'] },
    { difficulty: 'urgent' },
    { taskType: 'unlisted' },
    { needsIndependentReview: 'yes' },
    { why: ' ' },
    { route: 'routine_text' },
    { agentId: 'attacker' },
    { writeScope: ['.env'] },
  ])
    assert.equal(triage(value), null)
  for (const raw of ['{}', 'no JSON', '[]', 'null', `${JSON.stringify(result)} trailing`, ' '.repeat(8200)])
    assert.equal(parseTriage(raw, local, base), null)
})

test('a triage response cannot promote read-only paths, cached hints or a partial scope to write access', () => {
  const local = { ...snapshot('app.ts', 'menu.ts'), candidatePaths: ['other.ts'] }
  const encoded = JSON.stringify(result)
  for (const planning of [
    { files: ['app.ts', 'menu.ts'] },
    { files: ['menu.ts'] },
    { proposeFiles: true, references: ['app.ts'] },
    { proposeFiles: true, test: 'app.ts' },
    { proposeFiles: true, textOnly: true },
    { proposeFiles: false },
  ])
    assert.equal(parseTriage(encoded, local, { ...base, planning }), null)
  assert.equal(parseTriage(JSON.stringify({ ...result, writeScope: ['other.ts'] }), local, base), null)
  assert.equal(
    parseTriage(JSON.stringify({ ...result, route: 'routine_text', writeScope: [] }), local, {
      ...base,
      planning: { engineering: true },
    }),
    null
  )
  assert.equal(
    parseTriage(encoded, local, { ...base, planning: { files: ['app.ts'] } })?.route,
    'routine_code'
  )
})

test('recon recognizes valid local Unicode mentions and measures actual lines, even on cache hits', async (t) => {
  const root = await workspace(t)
  await mkdir(path.join(root, 'src'))
  const file = 'src/菜单.ts'
  const input = { ...base, workspacePath: root, command: '修复 @src/菜单.ts。' }
  await writeFile(path.join(root, file), 'x\r\n'.repeat(600))
  const first = await recon(input)
  assert.deepEqual(first.explicitPaths, [file])
  assert.equal(first.lineCounts?.[file], 600)
  assert.equal(routeDecision(input, first).decisionTier, 'L0')
  await writeFile(path.join(root, file), 'x\n'.repeat(601))
  const second = await recon(input)
  assert.equal(second.lineCounts?.[file], 601)
  assert.equal(routeDecision(input, second).decisionTier, 'L1')
  await rm(path.join(root, file))
  assert.deepEqual((await recon(input)).explicitPaths, [])
})

test('recon refuses aliases, protected files, generated output and an escaped path with a safe basename', async (t) => {
  const dir = await workspace(t)
  const root = path.join(dir, 'work')
  await mkdir(root)
  await writeFile(path.join(root, 'main.ts'), 'x')
  await writeFile(path.join(dir, 'entry.ts'), 'x')
  await link(path.join(dir, 'entry.ts'), path.join(root, 'copy.ts'))
  await symlink(dir, path.join(root, 'nested'), 'junction')
  const input = {
    ...base,
    workspacePath: root,
    command: '../main.ts /main.ts C:/main.ts @nested/entry.ts copy.ts',
  }
  const local = await recon(input)
  assert.deepEqual(local.explicitPaths, [])
  assert.equal(routeDecision(input, local).decisionTier, 'L1')
  const protectedPath = path.join(root, 'main.ts')
  const blocked = await recon({ ...input, command: 'main.ts' }, { protectedPaths: [protectedPath] })
  assert.deepEqual(blocked.explicitPaths, [])
  assert(!blocked.candidatePaths.includes('main.ts'))
  for (const name of [
    '.env',
    'key.pem',
    'secrets.json',
    '../ok.ts',
    '/ok.ts',
    'C:/ok.ts',
    'a/../b',
    'a//b',
    'nul.js',
    'x/.git/config',
    'build/code.ts',
    'node_modules/pkg/a.js',
    'dist/api.ts',
    '.relay/data.json',
    'src/file.js:meta',
  ])
    assert.equal(safeReconPath(name), false, name)
})

test('directory fallback returns at most 16 candidate names and detects runners outside generated directories', async (t) => {
  const root = await workspace(t)
  const files = [
    'vitest.config.ts',
    'api.test.ts',
    'pytest.ini',
    'biome.json',
    'tsconfig.json',
    'Cargo.toml',
    ...Array.from({ length: 20 }, (_, i) => `menu${i}.ts`),
  ]
  await Promise.all(files.map((name) => writeFile(path.join(root, name), '')))
  await mkdir(path.join(root, 'dist'))
  await writeFile(path.join(root, 'dist', 'menu.js'), '')
  const local = await recon({ ...base, workspacePath: root, command: 'repair menu handling' })
  assert.equal(local.totalTrackedFiles, files.length)
  assert.equal(local.candidatePaths.length, 16)
  assert(local.candidatePaths.every((name) => name.startsWith('menu')))
  assert.deepEqual(local.detectedRunners.sort(), ['biome', 'cargo', 'node_test', 'pytest', 'tsc', 'vitest'])
})

test('bounded Git index parsing reads a local HEAD without running repository commands', async (t) => {
  const root = await workspace(t)
  const git = path.join(root, '.git')
  await mkdir(git)
  const commit = 'a'.repeat(40)
  await writeFile(path.join(git, 'HEAD'), 'ref: refs/heads/main\n')
  await writeFile(path.join(git, 'packed-refs'), `${commit} refs/heads/main\n`)
  const file = 'app.ts'
  const index = Buffer.alloc(12 + 72 + 20)
  index.write('DIRC')
  index.writeUInt32BE(2, 4)
  index.writeUInt32BE(1, 8)
  index.writeUInt16BE(file.length, 12 + 60)
  index.write(file, 12 + 62)
  await writeFile(path.join(git, 'index'), index)
  await writeFile(path.join(root, file), 'changed')
  const local = await recon({ ...base, workspacePath: root, command: 'fix @app.ts' })
  assert.equal(local.isGitRepo, true)
  assert.equal(local.partial, true)
  assert.equal(local.headCommit, commit)
  assert.equal(local.totalTrackedFiles, 1)
  assert.deepEqual(local.dirtyPaths, [file])
  assert.deepEqual(local.candidatePaths, [file])
})

test('conversation copy does not request multi-agent work, but subsequent instructions still apply', () => {
  const input = {
    ...base,
    planning: { ...base.planning, engineering: true, conversationExecution: true, autoScopeLimit: 3 },
  }
  const scan = { ...snapshot(), candidatePaths: ['a.ts', 'b.ts', 'c.ts', 'd.ts'] }
  const command = '把按钮的悬浮提示改成“高级选项，适合跨模块修改或赛马”'
  assert.equal(routeDecision({ ...input, command }, scan).decisionTier, 'L1')
  for (const suffix of ['，用赛马模式开发', '，再并行开发', '，要求独立复核']) {
    assert.equal(routeDecision({ ...input, command: command + suffix }, scan).decisionTier, 'L2')
  }
})
test('an implicit npm script change requires a plan before the triage can assign an unrelated file', () => {
  const input = {
    ...base,
    planning: { proposeFiles: true, engineering: true, conversationExecution: true, autoScopeLimit: 3 },
  }
  const scan = { ...snapshot(), candidatePaths: ['src/Runner.ts'] }
  for (const command of ['帮我加一个维护 npm 脚本', 'Add npm script for lint', '新增 pnpm 快捷命令']) {
    const request = { ...input, command }
    assert.equal(routeDecision(request, scan).decisionTier, 'L2')
    assert.equal(
      parseTriage(JSON.stringify({ ...result, writeScope: ['src/Runner.ts'] }), scan, request),
      null
    )
  }
  assert.equal(
    routeDecision({ ...input, command: '修改脚本里的帮助文字，文案改成“添加 npm 脚本”' }, scan).decisionTier,
    'L1'
  )
})

test('a test request naming an implementation cannot dispatch a production file edit', () => {
  const target = 'src/title.ts'
  const testFile = 'src/title.test.ts'
  const scan = { ...snapshot(target), candidatePaths: [target, 'src/unrelated.ts'] }
  for (const command of [
    '给 src/title.ts 里的标题截断逻辑补一条超长 Emoji 的单元测试',
    'Add a unit test for src/title.ts',
  ]) {
    const scope = executionScope(command)
    assert.deepEqual(scope.files, [])
    assert.deepEqual(scope.references, [target])
    assert.equal(scope.autoScopeLimit, 0)
    const request = {
      ...base,
      command,
      planning: { ...scope, conversationExecution: true, engineering: true },
    }
    assert.equal(routeDecision(request, scan).decisionTier, 'L2')
    assert.equal(parseTriage(JSON.stringify({ ...result, writeScope: [target] }), scan, request), null)
  }
  assert.deepEqual(executionScope('给 src/title.test.ts 补一条单元测试').files, [testFile])
  assert.deepEqual(executionScope('修复 src/title.ts 并补充单测').files, [target])
  assert.deepEqual(
    executionScope('不要改 src/title.ts，给 src/title.test.ts 补一条单元测试').forbiddenPaths,
    [target]
  )
})
