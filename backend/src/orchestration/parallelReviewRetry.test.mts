import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { executionRequest } from '../../../packages/protocol/index.mts'
import type { AgentRun, JobRecord } from '../contracts.mjs'
import { fixture, tasks, waitFor } from './fixture.mts'

const files = ['src/width.ts', 'src/height.ts']
const command =
  '请用三位不同模型，两位并行开发，修改 src/width.ts 和 src/height.ts，各自把数值改为 20，最后由第三位工友独立审核。'
const baseline = 'export const value = 0\n'
const change = (name: string, value: number) =>
  `<<<FILE: ${name}>>>\nexport const value = ${value}\n<<<END_FILE>>>`
const act = (task: JobRecord) => ({ idempotencyKey: randomUUID(), expectedUpdatedAt: task.updatedAt })
test('三人并行开发 / 无效审查只在重新批准后重试原独立模型，保留两位作者成果及预算', async (t) => {
  const calls: string[] = []
  const reviews: string[] = []
  const ids = ['codex', 'dsh', 'neko:gemini-4-neon-medium']
  const localAgents = ids.map((agentId, i) => ({
    agentId,
    modelId: ['gpt-6', 'deepseek-v4', 'gemini-4-neon-medium'][i],
    health: { status: 'available' },
    capabilities: { tags: ['text'] },
    async run({ kind, prompt }: AgentRun) {
      assert(kind)
      calls.push(kind)
      const reply = (summary: string) => ({ status: 'succeeded', summary, usage: { input: 20, output: 5 } })
      if (kind === 'planner' || kind === 'plan_repair')
        return reply(
          JSON.stringify({
            strategy: 'team',
            deliverable: 'project',
            taskType: 'bug_fix',
            difficulty: 'medium',
            acceptance: ['最终宽度和高度均为 20'],
            why: '分别处理两个属性',
            steps: files.map((file, i) => ({
              goal: `修复 ${file}`,
              duty: 'developer',
              slot: i + 1,
              files: [file],
              after: [],
            })),
          })
        )
      if (kind === 'review') {
        reviews.push(prompt)
        return reply(reviews.length === 1 ? 'unclear' : 'PASS')
      }
      const line = prompt.split('\n').find((s) => s.startsWith('{"requirement"'))
      assert(line)
      const [name] = JSON.parse(line).assigned
      return reply(change(name, 20))
    },
  }))
  const { input, request, desktopProject } = await fixture(t, null, { localAgents })
  const workspacePath = path.join(input.workspacePath, 'test')
  await mkdir(path.join(workspacePath, 'src'), { recursive: true })
  for (const f of files) await writeFile(path.join(workspacePath, f), baseline)
  const idx = 'orchestration/channels'
  const { people } = await request(idx)
  const { channel } = await request(idx, {
    action: 'create',
    kind: 'group',
    title: '三人协作',
    members: people.map((m: { id: string; defaultKey: string }) => ({ id: m.id, key: m.defaultKey })),
  })
  const binding = (
    await request(`${idx}/${channel.id}/preferences`, { action: 'project', path: workspacePath })
  ).channel.preferences.project.id
  const body = executionRequest({
    command,
    workspacePath,
    idempotencyKey: randomUUID(),
    channelId: channel.id,
    channelRevision: channel.revision,
    candidates: ids,
    native: false,
    images: [],
    conversation: { binding, history: [], attachments: [] },
  })
  const { task } = await desktopProject({ action: 'launch', body })
  const route = `${tasks}/${task.id}`
  const failed = await waitFor(request, route, 'failed', 20000)
  assert.equal(failed.orchestration.failureReason, 'INVALID_REVIEW')
  assert.equal(failed.replan.reviewOnly, true)
  assert.equal(failed.replan.renewal, undefined)
  const who = localAgents.find((a) => a.agentId === failed.orchestration.assignments.review)
  assert(who)
  who.health.status = 'unavailable'
  assert.equal((await request(`${route}/replan`, act(failed), 409)).code, 'NO_ELIGIBLE_MEMBER')
  who.health.status = 'available'
  await request(`${route}/replan`, act(failed))
  const ready = await waitFor(request, route, 'awaiting_approval')
  assert.equal(calls.length, 4)
  assert.deepEqual(ready.orchestration.documents, failed.orchestration.documents)
  assert.deepEqual(ready.orchestration.policy.budgets, failed.orchestration.policy.budgets)
  await request(`${route}/approval`, {
    ...act(ready),
    gate: 'plan',
    decision: 'approve',
    planHash: ready.orchestration.planHash,
    planVersion: 2,
  })
  const done = await waitFor(request, route, 'awaiting_merge_approval', 20000)
  assert.deepEqual(calls, ['planner', 'execution', 'execution', 'review', 'review'])
  assert.equal(done.orchestration.reviews[0].subjectHash, done.orchestration.subjectHash)
  assert.equal(done.orchestration.reviews[1].subjectHash, done.orchestration.subjectHash)
  assert.deepEqual(done.orchestration.assignments, failed.orchestration.assignments)
  for (const f of files) assert.equal(await readFile(path.join(workspacePath, f), 'utf8'), baseline)
})
