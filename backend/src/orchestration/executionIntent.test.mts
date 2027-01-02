import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  executionIntent,
  executionPaths,
  executionRequest,
  executionScope,
  resolveReviewer,
} from '../../../packages/protocol/index.mts'
import type { ReconSnapshot } from '../contracts.mjs'
import { parseTriage, routeDecision } from './decisionRouter.mts'
import { fixture } from './fixture.mts'
import { recon } from './recon.mts'

const file = 'src/LoginButton.tsx'
const snapshot = {
  candidatePaths: [file],
  explicitPaths: [file],
  lineCounts: { [file]: 5 },
} as unknown as ReconSnapshot
const request = (command: string) => ({
  command,
  mode: 'smart',
  workspacePath: process.cwd(),
  planning: { ...executionScope(command), engineering: true, conversationExecution: true },
})
const suggestion = JSON.stringify({
  route: 'routine_code',
  taskType: 'bug_fix',
  difficulty: 'low',
  writeScope: [file],
  needsIndependentReview: false,
  acceptance: ['check'],
  why: 'test',
})
const noSharing = [
  `禁止将源码外发，修改 ${file}`,
  `别把源码发给其他人，修改 ${file}`,
  `不要把 ${file} 的代码发到外部，先改 ${file}`,
  `修改 ${file}，项目源码不得向外发送`,
  '改 a.ts，按这条消息「不要打开 b.ts」执行',
  '改 a.ts，用户说“禁止外发源码”',
  '改 a.ts，文案改成“不要打开 b.ts”',
]
const questions = [
  `只读 ${file}`,
  `不要写回，分析一下 ${file}`,
  `只读分析 ${file}，看看哪里需要改`,
  `先说明怎么修 ${file}`,
  `仅分析 ${file}，说明哪里有问题`,
  `只需要定位 ${file} 的问题`,
  `分析一下 ${file} 点击后没有反应的原因`,
  `只做分析，修复 ${file}`,
  `修一下 ${file}，先不要真正修改`,
  '修复 src/Queue.ts 的空队列越界，先别动手，等我点头。',
  '修复 src/Queue.ts 的空队列越界，先别开始，等我说可以了再做。',
  `先别动手，修改 ${file}`,
  `先别开始，修改 ${file}`,
  `修复 ${file} 后再跑测试，等我点头再动手`,
  `修复 ${file}，等我说“可以”了再做`,
  `修改 ${file}，暂时不要执行`,
  `修改 ${file}，暂时不执行。`,
  `修改 ${file}，先暂停这个任务。`,
  `修改 ${file}，先暂停这个任务的执行。`,
  `修改 ${file}，先别给工友派单。`,
  `修改 ${file}，先等我明确确认。`,
  `修改 ${file}，请等我的明确批准。`,
  `修改 ${file}，请先暂停这项任务。`,
  `修改 ${file}，先暂停下这次任务。`,
  `修改 ${file}，先暂停一下这个任务。`,
  `修改 ${file}，先不要派单。`,
  `修改 ${file}，先不要调用工友。`,
  `修改 ${file}，暂时不调用任何模型。`,
  `修改 ${file}，先等我的确认。`,
  `修改 ${file}，先等我来确认。`,
  `修改 ${file}，请等待我的批准。`,
  `先停一下，等我核对完再开始，修改 ${file}。`,
  `修改 ${file}，先别做任何修改。`,
  `修改 ${file}，先不做任何改动。`,
  `修改 ${file}，先别着急动手。`,
  `修改 ${file}，先不执行，禁止读取 src/Other.ts。`,
  `修改 ${file}，不用等我确认，但先别派单。`,
  `修改 ${file}，我同意之前不要开工`,
  `修复 ${file}，等我回复了再动手`,
  `修复 ${file}，请等我一下。`,
  `先不急着改 ${file}`,
  `修改 ${file}，先别“动手”`,
  `修改 ${file}，等我“点头”`,
  'src/Dome.ts 里的余量会变成负数，得修。先放一放，等我忙完再说。',
  `只改 ${file}，先放一放。`,
  `修改 ${file}。等我忙完再说。`,
  `修改 ${file}，等我回来再弄。`,
  `只修 ${file}。这件事先搁一搁吧。`,
  `修复 ${file}。请暂缓执行。`,
  `修改 ${file}，先缓一缓。`,
  `修改 ${file}，晚点再处理。`,
  `修改 ${file}，先等等。`,
  `不用再等我确认，但先放一放，修改 ${file}。`,
  '修改 a.ts，用户说“等我确认”',
  '“先给方案”再修改 a.ts',
  '修复 a.ts，但“只做分析”',
  `修改 ${file}，特别强调“禁止外发源码”`,
  `用户说“请修改 ${file}”`,
  `「修改 ${file}」`,
  `把提示改成“请修改 ${file} 后重试`,
  `Please review ${file} only, no edits`,
  `Do not edit files, diagnose ${file}`,
]
const named = [
  'codex 负责复核',
  '@codex 复查',
  '再请 @codex 独立复核',
  '请 codex 做最终复核',
  '交给 codex 做一次独立复核',
  '最后请 codex 再检查一下',
  '指定 codex 复核',
  '请 codex 务必仔细复核',
]
const genericReview = [
  '请另一位工友复核',
  '另一位工友必须复核',
  '另一位工友仔细复核',
  '请另一个工友重新复核',
  '请其他工友务必仔细复核',
  '请另一位工友 必须 独立 复核',
  '请另一个工友复核',
  '请其他工友复核',
  '请其他的工友复核',
  '请分配另一个工友复核',
  '请让另一个工友单独复核',
  '请另外一位工友独立审核',
  '交给别人复核',
  '让另一名成员复核',
  '请其他同事检查',
  '请另一个人把关',
]
test('Quoted restrictions narrow existing permissions without adding new ones', () => {
  const guarded = executionScope('修改 a.ts 和 b.ts，遵守「不得修改 b.ts」')
  assert.deepEqual(guarded.files, ['a.ts'])
  assert.deepEqual(guarded.forbiddenPaths, ['b.ts'])
  const read = executionScope('修改 a.ts，遵守「只读 a.ts」')
  assert.deepEqual(read.files, [])
  assert.deepEqual(read.references, ['a.ts'])
  assert.equal(read.autoScopeLimit, 0)
  assert.deepEqual(executionScope('修改 a.ts，遵守「仅查看 a.ts」').files, [])
  assert(executionPaths('更改 src/a.ts，遵守「禁止修改 src/ 目录」').conflict)
  assert.deepEqual(executionScope('请参考「更新日志.md」，只改 a.ts').references, ['更新日志.md'])
})
test('Quoted copy does not add targets, reviewers, restrictions or references', () => {
  const queue = 'src/Queue.ts'
  for (const command of [
    '只改 src/Queue.ts 的提示文案改为「请修改 src/Other.ts 后重试」。',
    '只改 src/Queue.ts，把提示文字改为“请更新 src/Other.ts 后重新运行”。',
    '只改 “src/Queue.ts”，把提示文字改为“src/Other.ts”。',
    '只改 src/Queue.ts，提示分别改为“src/First.ts”和“src/Other.ts”。',
    '只改 src/Queue.ts，显示错误信息“src/Other.ts”。',
    '把“src/Queue.ts”中的“src/Other.ts”改成“src/Next.ts”',
    '修改 `src/Queue.ts` 的文案为 "请参考 src/Other.ts，先别动手，找 codex 复核"',
    '修改「src/Queue.ts」的提示为「先参考『src/Other.ts』，然后请修改 src/Other.ts」。',
    '只改 src/Queue.ts，用户说“请修改 src/Other.ts”。',
    '只改 src/Queue.ts，附言「请修改src/Other.ts」。',
    '把 src/Queue.ts 里的“请修改 src/Other.ts”替换为“请修改 src/Next.ts”',
    '只改 src/Queue.ts，提示改为「请修改 src/Queue.ts」。',
  ]) {
    const scope = executionScope(command)
    assert.deepEqual(scope.files, [queue], command)
    assert.deepEqual(scope.references, [], command)
    assert.equal(executionIntent(command).requireIndependentReview, false, command)
    assert(!scope.forbiddenPaths.includes(queue), command)
  }
  for (const implicit of [`把提示改成“请修改 ${file} 后重试”`, `把提示改成“请修改${file}后重试”`]) {
    assert.deepEqual(executionScope(implicit).files, [])
    assert.equal(parseTriage(suggestion, snapshot, request(implicit)), null, implicit)
  }
})
test('Explicit quoted filenames, current consent and instructions after copy still count', () => {
  for (const command of [
    `修改 “${file}”`,
    `不用等我确认，现在就修改 ${file}`,
    `审批已通过，不用再等我确认。现在只改 ${file}，余量最少为 0。`,
    `无需再等待我批准，直接修改 ${file}。`,
    `别再等我了，现在修改 ${file}。`,
    `修改 ${file}，修复暂停按钮。`,
    `修改 ${file}，修复暂停任务按钮。`,
    `修改 ${file}，新增暂停派单按钮。`,
    `不用等我的确认，现在就修改 ${file}。`,
    `修改 ${file}，提示改为“暂时不执行，先暂停这个任务，先不要派单，先等我的确认”。`,
    `修改 ${file}，提示改为“先放一放，等我忙完再说”。`,
    `改 ${file}，修复等待用户确认再提交的逻辑。`,
    `不用等我说“可以”了，直接修改 ${file}`,
    `修改 ${file}，先别动 src/Other.ts`,
    `现在就动手修改 ${file}，提示改成“先别开始”`,
  ])
    assert.deepEqual(executionScope(command).files, [file], command)
  const command = `修改 ${file} 的提示为“请修改 src/Other.ts”，再修改 "src/Other.ts"，请猫猫复核`
  assert.deepEqual(executionScope(command).files, [file, 'src/Other.ts'])
  assert.equal(executionIntent(command).reviewerName, '猫猫')
  const read = executionScope(`参考“src/Other.ts”，修改 ${file} 的提示为“请修改 src/Other.ts”`)
  assert.deepEqual(read.files, [file])
  assert.deepEqual(read.references, ['src/Other.ts'])
  const rename = executionScope('请把「a.ts」改成「b.ts」')
  assert.deepEqual(rename.files, ['a.ts', 'b.ts'])
  assert.equal(rename.autoScopeLimit, 0)
})
test('A concrete edit after a reference is scoped independently of quoted UI text', () => {
  const scope = executionScope(
    '只读参考 src/Lens.ts。仅改 src/Notice.ts，弹窗内容为“请更新 src/Staff.ts 再试”。'
  )
  assert.deepEqual(scope.files, ['src/Notice.ts'])
  assert.deepEqual(scope.references, ['src/Lens.ts'])
  assert.equal(scope.autoScopeLimit, 0)
  assert.deepEqual(executionScope('只看 src/Path.ts，仅读取示例。仅修 src/Nav.ts').files, ['src/Nav.ts'])
  assert.deepEqual(executionScope('只读参考 src/Lens.ts，文案是“仅改 src/Notice.ts”。').files, [])
})
test('P0.9 / prohibition of sharing, diagnosis and planning cannot start a writer', () => {
  for (const command of noSharing) assert.equal(executionIntent(command).readRestricted, true, command)
  for (const command of [...noSharing, ...questions]) {
    const input = request(command)
    assert.equal(routeDecision(input, snapshot).textOnly, true, command)
    assert.equal(parseTriage(suggestion, snapshot, input), null, command)
    assert.equal(input.planning.autoScopeLimit, 0, command)
  }
})
test('P0.9 / lists, attached nouns and directory boundaries are preserved in either direction', () => {
  for (const phrase of [
    '禁止修改 lib/、src/',
    '参考 src/',
    '禁止修改 lib/和src/',
    '禁止修改 lib/，src/',
    '不要动 lib/ 和 src/',
    '别动 src 里的文件',
    '不要碰src下面的任何文件',
    '不要动 src/ 目录',
    '不要修改 ./src/**',
    'src/ 下的文件不要修改',
    '别修改 src 目录里面的文件',
  ]) {
    const input = request(`${phrase}，修复登录按钮`)
    assert(input.planning.forbiddenPaths.includes('src/'), phrase)
    assert.equal(parseTriage(suggestion, snapshot, input), null, phrase)
  }
  for (const command of [`只改 ${file}，不要改 ${file}`, `禁止修改 ${file}，只修 ${file}`]) {
    assert(executionPaths(command).conflict, command)
    assert.equal(executionScope(command).autoScopeLimit, 0, command)
  }
})
test('P0.9 / legitimate selective edits still work', () => {
  for (const command of [
    '不要修改配置文件，修复登录按钮',
    '别动 package.json，只修登录按钮',
    '参考 package.json，修复登录按钮',
    '分析并修复登录按钮',
    '排查登录按钮，修复点击无反应的问题',
    '就按你刚才给的最小改动方案改',
    '参考 package.json 里的命名，给清理脚本补充示例，不要改动任何配置文件',
  ]) {
    assert.equal(executionScope(command).autoScopeLimit, 3, command)
    assert(parseTriage(suggestion, snapshot, request(command)), command)
  }
  for (const command of [
    `别动 src/a.ts，只改 ${file}`,
    `不要修改 lib/，修复 ${file}`,
    `只改 ${file}，其它文件不要动`,
    `请参考 src/a.ts，修改 ${file} 和 src/b.ts，但不要改 src/b.ts`,
  ])
    assert.deepEqual(executionScope(command).files, [file], command)
})
test('P0.12 / a renamed file replaces the old suggestion before the listing TTL, preserving exclusions', async (t) => {
  const { input } = await fixture(t)
  const root = path.join(input.workspacePath, 'project')
  await mkdir(path.join(root, 'src'), { recursive: true })
  await writeFile(path.join(root, file), 'export const LoginButton = 1')
  const renamed = 'src/NewLoginButton.tsx'
  const query = { ...request('修复登录按钮'), workspacePath: root }
  const candidates = async (forbiddenPaths: string[] = []) =>
    (await recon({ ...query, planning: { ...query.planning, forbiddenPaths } })).candidatePaths
  assert.deepEqual(await candidates(), [file])
  assert.deepEqual(await candidates(['src/']), [])
  await rename(path.join(root, file), path.join(root, renamed))
  // The OS may deliver the rename asynchronously. Bound the retry duration
  // below the independent 3 second directory-listing TTL.
  const until = performance.now() + 1000
  let current = await candidates()
  while (!current.includes(renamed) && performance.now() < until) {
    await delay(25)
    current = await candidates()
  }
  assert.deepEqual(current, [renamed])
  assert.deepEqual(await candidates(['src/']), [])
})
test('declining review leaves the normal single-file route and write scope intact', () => {
  const command = `修改 ${file}`
  const routine = { decisionTier: 'L0', verificationTier: 'V1', textOnly: false, writeScope: [file] }
  for (const phrase of [
    '不需要独立复核',
    '不用独立审查',
    '无需独立核对',
    '请勿独立复核',
    '不必再独立复核',
    '不要让另一个工友独立复核',
    '不需要 codex 复查',
    '提示改为“请独立复核”',
    'no independent review',
  ]) {
    const input = request(`${command}，${phrase}。`)
    const intent = executionIntent(input.command)
    assert.equal(intent.requireIndependentReview, false, phrase)
    assert.equal(intent.reviewerName, undefined, phrase)
    assert.deepEqual(routeDecision(input, snapshot), routine, phrase)
  }
})

test('a review opt-out never overrides separate review, planning or permission checks', () => {
  const edit = `修改 ${file}，`
  for (const phrase of [
    '要求独立复核',
    '不要跳过独立复核',
    '别省略独立核对',
    '请不要跳过独立复核',
    '不要让工友跳过独立复核',
    '不要让任何人省略独立复核',
    '不要让工友取消独立复核',
    '不要让猫猫绕过独立复核',
    '不是不需要独立复核',
    '不需要独立复核，但请另一位工友复核',
    '不需要独立复核而是请另一位工友复核',
    'independent review',
    'review_loop',
  ]) {
    const input = request(edit + phrase)
    const intent = executionIntent(input.command)
    assert.equal(intent.requireIndependentReview, true, phrase)
    assert.equal(intent.reviewerName, undefined, phrase)
    assert(resolveReviewer(intent, [{ id: 'codex' }]).problem, phrase)
    assert.equal(routeDecision(input, snapshot).decisionTier, 'L2', phrase)
  }
  const declined = `${edit}不需要独立复核`
  assert.equal(executionIntent(`${declined}，但请 @codex 核对`).reviewerName, 'codex')
  for (const phrase of ['并行开发', '团队协作', '用赛马模式开发']) {
    assert.equal(routeDecision(request(`${declined}，${phrase}`), snapshot).decisionTier, 'L2', phrase)
  }
  const input = request(declined)
  const large = { ...snapshot, lineCounts: { [file]: 601 } }
  assert.equal(routeDecision(input, large).decisionTier, 'L1')
  assert.equal(routeDecision(input, { ...snapshot, requestedPaths: 4 }).decisionTier, 'L2')
  assert.equal(
    routeDecision({ ...input, planning: { ...input.planning, visual: true } }, snapshot).decisionTier,
    'L2'
  )
  assert.deepEqual(routeDecision(request(`${declined}，先别执行`), snapshot).writeScope, [])
  assert.deepEqual(routeDecision(request('不需要独立复核'), snapshot).writeScope, [])
})

test('generic reviewers require two workers without binding an invented name', () => {
  for (const phrase of genericReview) {
    const command = `修改 ${file}，${phrase}。`
    const intent = executionIntent(command)
    assert.equal(intent.requireIndependentReview, true, phrase)
    assert.equal(intent.reviewerName, undefined, phrase)
    assert.equal(routeDecision(request(command), snapshot).decisionTier, 'L2', phrase)
    assert.equal(parseTriage(suggestion, snapshot, request(command)), null, phrase)
    assert(resolveReviewer(intent, [{ id: 'codex' }]).problem, phrase)
    assert(!resolveReviewer(intent, [{ id: 'codex' }, { id: 'dsh' }]).problem, phrase)
  }
  for (const phrase of [
    '无需其他工友复核',
    '别让另一个工友复核',
    '提示改为“请另一个工友复核”',
    '请自己检查',
    '请仔细复核',
    '调整另一个按钮的查看逻辑',
    '修改另一个文件的查找方法',
    '修复换一个视图后无法查看的问题',
    '新建第二个界面以查看明细',
  ]) {
    assert.equal(executionIntent(`修改 ${file}，${phrase}`).requireIndependentReview, false, phrase)
  }
})
test('P0.10 / must honor direct names, mentions and spoken review roles', () => {
  for (const phrase of named) {
    const command = `修改 ${file}，${phrase}`
    const intent = executionIntent(command)
    assert.equal(intent.reviewerName, 'codex', command)
    assert.equal(intent.requireIndependentReview, true, command)
    assert.equal(routeDecision(request(command), snapshot).decisionTier, 'L2')
    assert.equal(parseTriage(suggestion, snapshot, request(command)), null)
    assert.equal(resolveReviewer(intent, [{ id: 'codex' }, { id: 'dsh' }]).reviewerId, 'codex')
  }
  for (const phrase of [
    '请另一名同事复核',
    '第二位工友检查',
    '最后换个工友检查',
    '请安排开发完成后由另一位工友独立审核全部变更',
    '请在开发完成后独立审核全部变更',
    '完成开发后请再安排独立审核',
    '写完后请再找一位同事独立审查',
    '请安排两位工友，一人开发，另一人独立审核',
  ]) {
    const result = executionIntent(`修改 ${file}，${phrase}`)
    assert.equal(result.requireIndependentReview, true, phrase)
    assert.equal(result.reviewerName, undefined, phrase)
  }
  for (const phrase of [
    '请猫猫给我复核',
    '指定猫猫复核',
    '请务必让猫猫独立复核',
    '完成后给猫猫检查',
    '让猫猫独立复核',
    '请安排开发完成后由猫猫独立审核',
  ])
    assert.equal(executionIntent(`修改 ${file}，${phrase}`).reviewerName, '猫猫', phrase)
  const unavailable = executionIntent(`修改 ${file}，请安排开发完成后由小龙独立审核`)
  assert.equal(unavailable.reviewerName, '小龙')
  assert(resolveReviewer(unavailable, [{ id: 'a' }, { id: 'b' }]).problem)
  assert.equal(executionIntent(`修改 ${file}，不需要 codex 复查`).requireIndependentReview, false)
})
test('P0.9 / host stops diagnosis, distribution vetoes and missing reviewers before any agent receives source', async (t) => {
  const calls: string[] = []
  const localAgents = [
    {
      agentId: 'codex',
      modelId: 'demo',
      health: { status: 'available' },
      capabilities: { tags: ['text'] },
      async run() {
        calls.push('called')
        return { status: 'failed' }
      },
    },
  ]
  const { request, desktopProject, input } = await fixture(t, null, { localAgents })
  const workspacePath = path.join(input.workspacePath, 'example')
  await mkdir(path.join(workspacePath, 'src'), { recursive: true })
  await writeFile(path.join(workspacePath, file), 'export const foo=42')
  const index = 'orchestration/channels'
  const {
    people: [{ id, defaultKey: key }],
  } = await request(index)
  const { channel } = await request(index, {
    kind: 'group',
    members: [{ id, key }],
    title: '本地',
    action: 'create',
  })
  const binding = (
    await request(`${index}/${channel.id}/preferences`, { action: 'project', path: workspacePath })
  ).channel.preferences.project.id
  const launch = (command: string) =>
    desktopProject({
      action: 'launch',
      body: executionRequest({
        command,
        idempotencyKey: randomUUID(),
        channelId: channel.id,
        channelRevision: channel.revision,
        workspacePath,
        images: [],
        native: false,
        candidates: ['codex'],
        conversation: { binding, attachments: [], history: [] },
      }),
    })
  for (const command of [...noSharing, ...questions, `禁止修改 lib/、src/，修改 ${file}`])
    await assert.rejects(launch(command), { code: 'READ_ONLY_INTENT' }, command)
  for (const phrase of [...named, ...genericReview, '指定小龙复核'])
    await assert.rejects(launch(`修改 ${file}，${phrase}`), { code: 'REVIEWER_REQUIRED' }, phrase)
  assert.equal(calls.length, 0)
})
