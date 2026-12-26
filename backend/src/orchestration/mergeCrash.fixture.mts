import type { JobRecord, TokenCount } from '../contracts.mjs'
// A dedicated child, never imported by the application. Crash at a durable event boundary.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { createOrchestrationApi } from './api.mjs'
import assert from 'node:assert/strict'

const [dir, phase, scenario] = process.argv.slice(2)
assert(['start', 'resume'].includes(phase))
assert(['received', 'unknown', 'external', 'tool', 'integrator'].includes(scenario))
const project = path.join(dir, 'site'),
  base = '/api/orchestration/tasks',
  file = 'pair.mjs'
const plan = {
  strategy: 'team',
  deliverable: 'project',
  taskType: 'integration',
  difficulty: 'low',
  why: 'parallel',
  acceptance: ['pair'],
  steps: [
    { slot: 1, duty: 'developer', files: [file], goal: 'left', after: [] },
    { slot: 2, duty: 'backend', files: [file], goal: 'right', after: [] },
    { slot: 3, duty: 'integrator', files: ['main.mjs'], goal: 'sum', after: [1, 2] },
  ],
}
let release: (value?: unknown) => void
const firstSettled = new Promise((resolve) => {
  release = resolve
})
const members = ['left', 'right', 'join']
const agents = members.map((agentId, index) => ({
  agentId,
  modelId: 'offline',
  health: { status: 'available' },
  capabilities: { tags: ['text'] },
  async run() {
    return { status: 'succeeded', summary: JSON.stringify(plan) }
  },
  functionCalling: index === 1 && scenario === 'tool',
  async runNative({ native, exchange }: import('./drivers/runtime.mjs').NativeRequest) {
    appendFileSync(path.join(dir, 'calls'), `${agentId}\n`)
    native.onThread(`local-${agentId}`)
    const name = path.join(native.workspacePath, file)
    if (index === 1 && phase === 'start') await firstSettled
    if (index === 1 && scenario === 'unknown' && phase === 'start') process.exit(74)
    if (index === 1 && scenario === 'tool') {
      assert(exchange)
      if (phase === 'start') {
        const text = readFileSync(name, 'utf8').replace('b=0', 'b=7')
        writeFileSync(name, text)
        const call = {
          id: 'saved-edit',
          type: 'function',
          function: { name: 'write_file', arguments: JSON.stringify({ path: file, content: text }) },
        }
        return {
          status: 'succeeded',
          summary: 'edited',
          usage: { input: 37, output: 13 },
          continueTools: true,
          history: [
            ...exchange.messages,
            { role: 'assistant', content: '', tool_calls: [call] },
            { role: 'tool', tool_call_id: call.id, content: '{"saved":true}' },
          ],
        }
      }
      assert.equal(native.threadId, 'local-right')
      assert.deepEqual(
        exchange.messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id),
        ['saved-edit']
      )
      assert.equal(readFileSync(name, 'utf8'), 'export const a=0;\nexport const b=7;\n')
      return { status: 'succeeded', summary: 'confirmed', usage: { input: 41, output: 3 } }
    }
    if (index < 2)
      writeFileSync(name, readFileSync(name, 'utf8').replace(index ? 'b=0' : 'a=0', index ? 'b=7' : 'a=3'))
    else {
      assert.equal(readFileSync(name, 'utf8'), 'export const a=3;\nexport const b=7;\n')
      writeFileSync(
        path.join(native.workspacePath, 'main.mjs'),
        "import {a,b} from './pair.mjs';export const sum=a+b;\n"
      )
    }
    return { status: 'succeeded', summary: 'ok', usage: { input: 19, output: 4 } }
  },
}))
let receipts = 0
const api = createOrchestrationApi({
  dataFile: path.join(dir, 'tasks.json'),
  localAgents: agents,
  broadcast(kind: string, data: object) {
    if (!('event' in data && data.event && typeof data.event === 'object' && 'kind' in data.event)) return
    const event = data.event
    if (phase !== 'start' || kind !== 'orchestration_event') return
    if (event.kind === 'nativeReceipt' && ++receipts === (scenario === 'integrator' ? 3 : 2)) process.exit(73)
    if (event.kind === 'result' && receipts === 1) release()
  },
})
async function req(url: string, body?: Record<string, unknown>) {
  const r = await api.handle(body ? 'POST' : 'GET', url, body)
  assert(r.status < 400, String(r.body.error))
  assert(r.body.task && typeof r.body.task === 'object' && 'orchestration' in r.body.task)
  return r.body.task as JobRecord
}
try {
  await api.start()
  const idFile = path.join(dir, 'id')
  if (phase === 'start') {
    const task = await req(base, {
      title: 'recovery',
      command: 'test',
      workspacePath: project,
      idempotencyKey: 'start',
      mode: 'smart',
      selection: { candidates: members },
      team: {
        mode: 'fixed',
        roles: { left: 'developer', right: 'backend', join: 'integrator' },
        size: 3,
        parallelism: 2,
      },
      budgets: { maxCalls: 8 },
      planning: { native: true, engineering: true, files: [file, 'main.mjs'], test: 'sum.test.mjs' },
      automation: { maxReworks: 1, autoDeliver: false },
    })
    writeFileSync(idFile, task.id)
  }
  const id = readFileSync(idFile, 'utf8')
  for (let i = 0; i < 1000; i++) {
    await wait(30)
    const t = await req(`${base}/${id}`),
      s = t.orchestration
    if (s.status === 'awaiting_approval') {
      await api.desktopProject({
        action: 'approval',
        id,
        body: {
          idempotencyKey: 'allow',
          expectedUpdatedAt: t.updatedAt,
          gate: 'plan',
          decision: 'approve',
          planHash: s.planHash,
          planVersion: s.planVersion,
        },
      })
    } else if (['blocked', 'failed', 'needs_revision', 'awaiting_merge_approval'].includes(s.status)) {
      assert.equal(phase, 'resume', `${s.status} ${s.blockedReason}`)
      assert.equal(s.functionHistory, undefined)
      assert.equal(s.localReceipts, undefined)
      const summary = {
        status: s.status,
        reason: s.blockedReason,
        checks: s.testResult?.status,
        decisions: s.decisions.filter((d) =>
          ['recovery', 'localValidation', 'toolContinuation'].includes(d.kind ?? '')
        ),
        calls: s.invocations.map((c: { nodeId: string; status: string; usage?: TokenCount }) => [
          c.nodeId,
          c.status,
          c.usage?.input,
        ]),
      }
      writeFileSync(path.join(dir, 'out.json'), JSON.stringify(summary))
      break
    }
    if (i === 999) throw Error('No terminal state')
  }
} finally {
  api.close()
}
