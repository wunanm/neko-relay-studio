import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { required } from '../required.mts'
import { resumeWhenFree } from './drivers/codex/agent.mts'
import { fixture, tasks, waitFor } from './fixture.mts'
import { sessionRemainders } from './ledger.mts'
import { markupIndex } from './native.mts'
import { continuation, contractHash } from './nativeContext.mts'
import { connectionFailure, restore } from './recovery.mts'
import { stateFixture, stepFixture } from './sparseFixture.mts'
import { toolExchange } from './toolExchange.mts'

test('browser / desktop retries failed host using existing native candidate only', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'neko-retry-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  await writeFile(path.join(root, 'index.html'), '<body>old</body>')
  let calls = 0,
    runs = 0
  const agent = {
    agentId: 'dev',
    modelId: 'local',
    health: { status: 'available' },
    capabilities: { tags: ['text'] },
    async run() {
      return {
        status: 'succeeded',
        summary: JSON.stringify({
          strategy: 'team',
          deliverable: 'project',
          taskType: 'feature_development',
          difficulty: 'medium',
          why: '页面',
          acceptance: ['显示内容'],
          steps: [
            { slot: 1, duty: 'developer', files: ['index.html', 'style.css'], goal: '页面', after: [] },
          ],
          cases: [
            {
              criterion: 1,
              title: '页面',
              kind: 'browser',
              file: 'index.html',
              input: '[]',
              expected: '[["visible","#result"]]',
            },
          ],
        }),
      }
    },
    async runNative({ native }: { native: { onThread: (arg1: string) => void; workspacePath: string } }) {
      calls++
      native.onThread('test')
      await writeFile(path.join(native.workspacePath, 'style.css'), 'body{color:black}')
      await writeFile(path.join(native.workspacePath, 'index.html'), '<body id="result">done</body>')
      return { status: 'succeeded', summary: 'done' }
    },
  }
  const { input, request, desktopProject } = await fixture(t, null, {
    localAgents: [agent],
    browser: async () => {
      if (!runs++) throw Error('browser disconnected')
      return { issues: [], resources: ['index.html', 'style.css'], jpeg: Buffer.from('test') }
    },
  })
  const { task } = await request(
    tasks,
    {
      ...input,
      workspacePath: root,
      mode: 'smart',
      planning: { native: true, engineering: true, proposeFiles: true, generateTests: true },
      selection: { candidates: ['dev'] },
      team: { mode: 'fixed', size: 1, parallelism: 1, roles: { dev: 'developer' } },
      automation: { maxReworks: 1, autoDeliver: false },
    },
    201
  )
  const route = `${tasks}/${task.id}`
  const plan = await waitFor(request, route, 'awaiting_approval')
  await desktopProject({
    action: 'approval',
    id: task.id,
    body: {
      expectedUpdatedAt: plan.updatedAt,
      idempotencyKey: 'plan',
      decision: 'approve',
      gate: 'plan',
      planVersion: 1,
      planHash: plan.orchestration.planHash,
    },
  })
  const stopped = await waitFor(request, route, 'blocked', 20000)
  assert.equal(stopped.orchestration.blockedReason, 'ENGINE_ERROR')
  const body = {
    expectedUpdatedAt: stopped.updatedAt,
    subjectHash: stopped.orchestration.subjectHash,
    idempotencyKey: 'test',
  }
  await request(`${route}/test`, body, 409)
  await desktopProject({ action: 'test', id: task.id, body })
  await waitFor(request, route, 'awaiting_merge_approval', 20000)
  assert.equal(calls, 1)
  assert.equal(runs, 3)
})

test('markup / include only identifier hints', () => {
  assert.deepEqual(markupIndex({ 'a.html': '<b id="x" class="a b" value="private">message</b>' }), [
    ['a.html', 'x', 'a b'],
  ])
})

test('busy / explicitly resume only the stopped step, keep other results', () => {
  const state = stateFixture({
    status: 'blocked',
    blockedReason: 'NATIVE_SESSION_BUSY',
    decisions: [],
    invocations: [
      {
        reason: 'NATIVE_SESSION_BUSY',
        nodeId: 'x',
        attemptId: '1',
        providerCallState: 'definitely_not_executed',
      },
    ],
    nodeStates: { x: { currentAttemptId: '1', status: 'failed' }, y: { status: 'succeeded' } },
  })
  const blocked = connectionFailure(state, 'now')
  assert.equal(required(blocked.checkpoint, 'blocked.checkpoint').cause, 'busy')
  const result = restore(stateFixture(blocked), 'desktop', 'later')
  assert.equal(result.nodeStates.x.status, 'pending')
  assert.equal(result.nodeStates.y.status, 'succeeded')
  assert.equal(result.status, 'running')
})

test('resume / only pre-submit busy responses retry, bounded and cancellable', async () => {
  const delays: number[] = [],
    native = { threadId: 'same', onEvent() {} }
  let count = 0
  const busy = () => {
    throw Object.assign(Error('busy'), { code: 'NATIVE_SESSION_BUSY' })
  }
  const result = await resumeWhenFree(
    () => (++count < 3 ? busy() : 'ok'),
    native,
    new AbortController().signal,
    (n) => {
      delays.push(n)
    }
  )
  assert.equal(result, 'ok')
  assert.deepEqual(delays, [500, 1500])
  await assert.rejects(
    resumeWhenFree(busy, native, new AbortController().signal, (n) => {
      delays.push(n)
    }),
    /busy/
  )
  assert.equal(delays.length, 6)
  const ctrl = new AbortController()
  await assert.rejects(
    resumeWhenFree(busy, native, ctrl.signal, () => ctrl.abort()),
    { name: 'AbortError' }
  )
  await assert.rejects(
    resumeWhenFree(
      () => {
        throw Error('unknown')
      },
      native,
      new AbortController().signal,
      () => assert.fail()
    ),
    /unknown/
  )
})

test('usage / interrupted CLI session is counted once and reconciled without assigning missing turns', () => {
  const base = { id: 'copy-a', revision: 1, key: 'a', threadId: 't' }
  const calls = [
    { id: 'a', native: base },
    { id: 'b', native: { ...base, checkpointId: 'b', totals: { input: 31, output: 5 } } },
    {
      id: 'c',
      usage: { input: 3, output: 1 },
      native: { ...base, checkpointId: 'c', totals: { input: 34, output: 6 } },
    },
  ]
  assert.deepEqual([...sessionRemainders(calls)], [['b', { input: 31, output: 5, turns: 2 }]])
  calls[0].usage = { input: 4, output: 1 }
  assert.deepEqual([...sessionRemainders(calls)], [['b', { input: 27, output: 4, turns: 1 }]])
  calls[1].usage = { input: 27, output: 4 }
  assert.equal(sessionRemainders(calls).size, 0)
})

test('context / keep revisions, changed instructions, and latest tool replies', () => {
  const prompt = (requirement: string, feedback?: string) =>
    `rules\n${JSON.stringify({ requirement, assigned: ['a'], feedback })}`
  const key = contractHash(prompt('original'))
  assert(key)
  assert.doesNotMatch(continuation(prompt('original', 'fix'), key), /original/)
  assert.match(continuation(prompt('original', 'fix'), key), /fix/)
  assert.match(continuation(prompt('new', 'fix'), key), /new/)
  const first = toolExchange(stateFixture({}), stepFixture({ id: 'a' }), prompt('original'), key).messages
  const history = { a: { key, messages: [...first, { role: 'assistant', content: 'done' }] } }
  const follow = toolExchange(
    stateFixture({ functionHistory: history }),
    stepFixture({ id: 'a' }),
    prompt('original', 'fixed'),
    key
  )
  assert.doesNotMatch(required(follow.messages.at(-1), 'at').content, /original/)
  assert.match(required(follow.messages.at(-1), 'at').content, /fixed/)
  const messages = Array.from({ length: 8 }, (_, i) => ({
    role: 'tool',
    tool_call_id: String(i),
    content: 'x'.repeat(2000),
  }))
  const result = toolExchange(
    stateFixture({ functionHistory: { a: { key, messages } } }),
    stepFixture({ id: 'a' }),
    'task',
    key
  )
  assert.equal(result.messages.length, 8)
  assert.equal(JSON.parse(result.messages[0].content).truncated, true)
  assert.deepEqual(result.messages.slice(-4), messages.slice(-4))
  assert.equal(messages[0].content.length, 2000)
})
