import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { recon } from './recon.mts'
import path from 'node:path'
import {
  executionIntent,
  executionPaths,
  executionRequest,
  executionScope,
  resolveReviewer,
} from '../../../packages/protocol/index.mts'
import { fixture } from './fixture.mts'
import { parseTriage, routeDecision } from './decisionRouter.mts'
import type { ReconSnapshot } from '../contracts.mjs'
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
]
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
  for (const phrase of ['请另一名同事复核', '第二位工友检查', '最后换个工友检查']) {
    const result = executionIntent(`修改 ${file}，${phrase}`)
    assert.equal(result.requireIndependentReview, true, phrase)
    assert.equal(result.reviewerName, undefined, phrase)
  }
  for (const phrase of ['请猫猫给我复核', '完成后给猫猫检查', '让猫猫独立复核'])
    assert.equal(executionIntent(`修改 ${file}，${phrase}`).reviewerName, '猫猫', phrase)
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
  for (const phrase of named)
    await assert.rejects(launch(`修改 ${file}，${phrase}`), { code: 'REVIEWER_REQUIRED' }, phrase)
  assert.equal(calls.length, 0)
})
