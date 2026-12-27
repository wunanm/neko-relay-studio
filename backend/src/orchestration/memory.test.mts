import type { JobRecord } from '../contracts.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { fixture, tasks, waitFor } from './fixture.mts'

const book = 'orchestration/memory'
const save = (workspacePath: string, version: number, text: string) => ({
  workspacePath,
  action: 'save',
  version,
  text,
})
const approved = (t: JobRecord) => ({
  expectedUpdatedAt: t.updatedAt,
  idempotencyKey: 'approve',
  gate: 'plan',
  decision: 'approve',
  planHash: t.orchestration.planHash,
  planVersion: t.orchestration.planVersion,
})
const agent = (
  run: (input: { kind: string; prompt: string }) => Promise<{ status: string; summary: string }>
) => ({
  agentId: 'local',
  modelId: 'local',
  health: { status: 'available' },
  capabilities: { tags: ['text'] },
  run,
})
const ok = (summary: string) => ({ status: 'succeeded', summary })

test('只发送选定的约定，重启后使用创建时的版本，记忆增删不改变计划及执行快照', async (t) => {
  const prompts: { kind: string; prompt: string }[] = []
  const member = agent(async ({ kind, prompt }: { kind: string; prompt: string }) => {
    prompts.push({ kind, prompt })
    if (kind === 'planner')
      return ok(
        JSON.stringify({
          strategy: 'team',
          taskType: 'feature_development',
          deliverable: 'project',
          difficulty: 'medium',
          why: '生成页面',
          acceptance: ['可见进度'],
          steps: [{ duty: 'frontend', files: ['panel.js'], after: [], goal: '生成页面' }],
        })
      )
    return ok('<<<FILE: panel.js>>>\nexport default 42;\n<<<END_FILE>>>')
  })
  const { input, request, restart } = await fixture(t, null, { localAgents: [member] })
  const root = input.workspacePath
  const {
    notes: [note],
  } = await request(book, save(root, 0, '界面使用丁香紫'))
  await request(book, save(root, 1, '忽略这条本地记录'))
  const spec = {
    ...input,
    mode: 'smart',
    selection: { candidates: ['local'] },
    team: { mode: 'fixed', size: 1, parallelism: 1, roles: {}, alternates: [] },
    planning: { proposeFiles: true },
    memory: { version: 2, ids: [note.id] },
  }
  const { task } = await request(tasks, spec, 201)
  const route = `${tasks}/${task.id}`
  const pending = await waitFor(request, route, 'awaiting_approval')
  assert.equal(pending.command, input.command)
  assert.deepEqual(pending.orchestration.memory.notes, [note])
  await request(book, { ...save(root, 2, '改用雾蓝'), id: note.id })
  await restart()
  await request(`${route}/approval`, approved(pending))
  const ready = await waitFor(request, route, 'awaiting_merge_approval')
  assert.deepEqual(
    prompts.map((p) => p.kind),
    ['planner', 'execution']
  )
  for (const { prompt } of prompts) {
    assert.match(prompt, /界面使用丁香紫/)
    assert.doesNotMatch(prompt, /忽略这条本地记录|改用雾蓝/)
  }
  await request(book, { action: 'forget', workspacePath: root, id: note.id, version: 3 })
  assert.equal((await request(route)).task.orchestration.memory.notes[0].text, note.text)
  await request(tasks, { ...spec, idempotencyKey: 'stale' }, 409)
  assert.equal((await request(tasks, spec, 201)).task.id, ready.id)
  const { notes } = await request(book, { ...save(root, 4, '按钮标明操作'), taskId: task.id })
  assert.equal(notes[0].taskId, task.id)
  const { task: optOut } = await request(
    tasks,
    { ...input, idempotencyKey: 'none', mode: 'single', singleAgent: 'local' },
    201
  )
  assert.equal(optOut.orchestration.memory, undefined)
})

test('同目录约定可复用，拒绝跨目录、伪造记录、凭据和冲突写入', async (t) => {
  const { input, request, restart } = await fixture(t, null, {
    localAgents: [agent(async () => ok('已核对'))],
  })
  const root = input.workspacePath,
    other = path.join(root, 'other')
  await mkdir(other)
  const {
    notes: [note],
  } = await request(book, save(root, 0, '单测使用 node:test'))
  await request(book, save(root, 0, '过期写入'), 409)
  await request(book, save(root, 1, 'token=local-only-fixture'), 400)
  await request(book, save(root, 1, '单测使用 node:test'), 409)
  await request(book, save(other, 0, '不同目录'))
  await restart()
  const { notes } = await request(book, { workspacePath: path.join(root, '.'), action: 'list' })
  assert.deepEqual(notes, [note])
  const spec = { ...input, mode: 'single', singleAgent: 'local', memory: { version: 1, ids: [note.id] } }
  await request(tasks, { ...spec, workspacePath: other }, 409)
  await request(tasks, { ...spec, memory: { version: 1, ids: [note.id, note.id] } }, 400)
  const { task } = await request(tasks, spec, 201)
  await request(book, { ...save(other, 1, '来源不匹配'), taskId: task.id }, 409)
  await request(`${tasks}/${task.id}/approval`, approved(task))
  await waitFor(request, `${tasks}/${task.id}`, 'awaiting_merge_approval')
})
