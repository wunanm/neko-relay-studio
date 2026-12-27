import { required } from '../required.mts'
import type { StepSpec } from '../contracts.mjs'
// Run with node src/orchestration/benchmark.mjs. All replies and prior results
// are fixed fixtures. Real scheduler, generated Node tests, SQLite and delivery.
// Each trial gets a new temporary directory, no subscription or API credentials.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fixture, tasks, waitFor } from './fixture.mts'
import { createApiStore } from './apiStore.mts'
import { dimensions, summarize, policyVersion, type LearningAgent } from './experience.mts'

const unit = (
  file: string,
  goal: string,
  input: unknown[],
  expected: unknown,
  good: string,
  bad: string
) => ({
  file,
  goal,
  good,
  bad,
  kind: 'call',
  input: JSON.stringify(input),
  expected: JSON.stringify(expected),
})
const initialPanel = {
    file: 'index.html',
    goal: '点击后显示 1，手机宽度不溢出',
    kind: 'browser',
    input: '[["click","#add"]]',
    expected: '[["text","#count","1"]]',
    good: '<button id="add" onclick="document.querySelector(\'#count\').textContent=1">+</button><span id="count">0</span>',
  },
  panel: typeof initialPanel & { bad?: string } = initialPanel
panel.bad = `<div style="width:640px">${panel.good}</div>`

const cases: [string, string, string, Array<ReturnType<typeof unit> | typeof panel>][] = [
  [
    'fix',
    'bug_fix',
    'low',
    [
      unit(
        'clamp.mjs',
        '负数归零',
        ['clamp', -1],
        0,
        'export const clamp=n=>Math.max(n,0)',
        'export const clamp=n=>n'
      ),
    ],
  ],
  [
    'modules',
    'feature_development',
    'medium',
    [
      unit(
        'stats.mjs',
        '统计已完成项',
        ['count', [true, false]],
        1,
        'export const count=a=>a.filter(Boolean).length',
        'export const count=a=>a.length'
      ),
      unit(
        'view.mjs',
        '展示统计结果',
        ['label', 1],
        '完成 1',
        'export const label=n=>"完成 "+n',
        'export const label=n=>String(n)'
      ),
    ],
  ],
  ['visual', 'feature_development', 'low', [panel]],
  [
    'refactor',
    'refactor',
    'medium',
    [
      unit(
        'sort.mjs',
        '数字升序，兼容两位数',
        ['sort', [11, 2]],
        [2, 11],
        'export const sort=a=>[...a].sort((x,y)=>x-y)',
        'export const sort=a=>[...a].sort()'
      ),
    ],
  ],
  [
    'boundary',
    'bug_fix',
    'high',
    [
      unit(
        'ranges.mjs',
        '合并嵌套和相邻的有序闭区间',
        [
          'merge',
          [
            [1, 4],
            [2, 2],
            [5, 6],
          ],
        ],
        [[1, 6]],
        'export const merge=a=>a.reduce((r,[x,y])=>{const t=r.at(-1);if(t&&x<=t[1]+1)t[1]=Math.max(t[1],y);else r.push([x,y]);return r},[])',
        'export const merge=a=>a'
      ),
    ],
  ],
  [
    'tests',
    'testing',
    'medium',
    [
      unit(
        'cases.mjs',
        '补充空数组求和用例',
        ['example'],
        { input: [], expected: 0 },
        'export const example=()=>({input:[],expected:0})',
        'export const example=()=>({input:[1],expected:1})'
      ),
    ],
  ],
  [
    'outage',
    'integration',
    'low',
    [
      unit(
        'state.mjs',
        '接手后返回就绪状态',
        ['state'],
        'ready',
        'export const state=()=>"ready"',
        'export const state=()=>"wait"'
      ),
    ],
  ],
]

// Independent training fixture: 5 previous tasks per model and observed cohort.
// Never update these histories from the evaluation cases. Integration is unseen.
const wins: Record<string, number[]> = {
  'bug_fix/low': [4, 3],
  'feature_development/medium': [3, 4],
  'feature_development/low': [2, 5],
  'refactor/medium': [3, 4],
  'bug_fix/high': [1, 4],
  'testing/medium': [2, 5],
}
function history(agent: LearningAgent, node: StepSpec, plan: { taskType?: string }) {
  const group = dimensions({ ...agent, origin: 'simulation' }, node, plan)
  const prior = wins[`${group.taskType}/${group.difficulty}`]
  if (!prior || group.role !== 'developer') return { enabled: true }
  return {
    enabled: true,
    profile: summarize(
      Array.from({ length: 5 }, (_, i) => ({
        group,
        taskId: `train-${i}`,
        agentId: agent.agentId,
        at: '2026-12-01T00:00:00Z',
        outcome: i < prior[agent.agentId === 'A' ? 0 : 1] ? 'passed' : 'failed',
        rework: false,
        tokens: 800,
      }))
    ),
  }
}
// A real scheduler never sees the following held-out provider responses.
// Rows say which first drafts miss a criterion. Refactor deliberately shifts
// away from training. A's boundary fix still fails on its one allowed retry.
const misses: Record<string, string[]> = { A: ['visual', 'boundary', 'tests'], B: ['fix', 'refactor'] }
const proposed: Record<string, string> = {
  fix: 'A',
  modules: 'A',
  visual: 'B',
  refactor: 'A',
  boundary: 'A',
  tests: 'B',
  outage: 'B',
}
const browser = async ({
  inputs,
  viewport,
}: {
  inputs: Record<string, string>
  viewport: { width: number }
}) => ({
  jpeg: Buffer.from('simulated viewport'),
  issues: inputs['index.html'].includes('width:640px') && viewport.width < 640 ? ['横向溢出'] : [],
})
const ok = (summary: string, input = 120) => ({ status: 'succeeded', summary, usage: { input, output: 50 } })
async function trial(mode: string, [id, taskType, difficulty, parts]: (typeof cases)[number]) {
  const single = mode === 'single'
  const split = !single && parts.length > 1
  const candidates = single ? ['A'] : ['A', 'B']
  const preferred = mode === 'fixed' ? ['A', 'B'] : mode === 'proposal' ? [proposed[id]] : []
  const acceptance = parts.map((p) => p.goal)
  const draft = {
    taskType,
    difficulty,
    deliverable: 'project',
    strategy: split ? 'parallel_split' : 'single',
    why: '按文件范围分工',
    acceptance,
    steps: split
      ? parts.map((p) => ({ goal: p.goal, files: [p.file] }))
      : [{ goal: acceptance.join('，'), files: parts.map((p) => p.file) }],
    cases: parts.map(
      (
        {
          goal,
          kind,
          file,
          input,
          expected,
        }: { goal: string; kind: string; file: string; input: unknown; expected: unknown },
        i
      ) => ({
        criterion: i + 1,
        title: goal,
        kind,
        file,
        input,
        expected,
      })
    ),
  }
  // Re-run a previously passing boundary alongside the failing feature.
  const guard = { refactor: ['sort', []], boundary: ['merge', []] }[id]
  if (guard)
    draft.cases.push({
      criterion: 1,
      title: '保留空列表行为',
      kind: 'call',
      file: parts[0].file,
      input: JSON.stringify(guard),
      expected: '[]',
    })
  let outage = id === 'outage'
  const localAgents = ['A', 'B'].map((agentId) => ({
    agentId,
    modelId: agentId,
    modelVersion: 'fixture-1',
    health: { status: 'available', remaining: 80 },
    capabilities: { tags: ['text'] },
    run: ({ kind, repairRound, nodeId }: { kind: string; repairRound: unknown; nodeId: string }) => {
      if (kind === 'planner') return ok(JSON.stringify(draft))
      if (outage) {
        outage = false
        return { status: 'not_started', reason: 'QUOTA_EXHAUSTED' }
      }
      const miss = misses[agentId].includes(id) && (!repairRound || id === 'boundary')
      const files = split ? [parts[nodeId === 'left' ? 0 : 1]] : parts
      return ok(
        files.map((p) => `<<<FILE: ${p.file}>>>\n${miss ? p.bad : p.good}\n<<<END_FILE>>>`).join('\n'),
        200
      )
    },
  }))
  const store = createApiStore(':memory:')
  await store.open()
  required(store.experience, 'experience').lookup = mode === 'adaptive' ? history : () => ({ enabled: false })
  let cleanup: (() => Promise<void>) | undefined
  try {
    const { request, input } = await fixture(
      {
        after: (fn) => {
          cleanup = fn
        },
      },
      null,
      { localAgents, store, browser }
    )
    const start = performance.now()
    const { task } = await request(
      tasks,
      {
        ...input,
        title: id,
        command: acceptance.join('，'),
        mode: 'smart',
        budgets: { maxCalls: 6, maxWallMs: 60000 },
        preference: 'balanced',
        planning: { generateTests: true, proposeFiles: true },
        automation: { autoDeliver: true, maxReworks: 1 },
        selection: { candidates, preferred, autoHandoff: !single },
      },
      201
    )
    const route = `${tasks}/${task.id}`
    const ready = await waitFor(request, route, 'awaiting_approval')
    const plan = ready.orchestration
    await request(`${route}/approval`, {
      decision: 'approve',
      gate: 'plan',
      expectedUpdatedAt: ready.updatedAt,
      idempotencyKey: 'approve',
      planVersion: 1,
      planHash: plan.planHash,
    })
    let s:
      | {
          status: string
          repairs: object[]
          handoffs: object
          evidence: { gateId: string; status: string; cases?: { id: string; status: string }[] }[]
          invocations: object[]
          approvals: { approvedBy: string }[]
        }
      | undefined
    do {
      assert.ok(performance.now() - start < 15000, `Timeout ${mode}/${id} ${s?.status}`)
      await new Promise((resolve) => setTimeout(resolve, 15))
      s = (await request(route)).task.orchestration
    } while (!['completed', 'blocked', 'needs_revision', 'failed'].includes(required(s, 's').status))
    const ms = Math.round(performance.now() - start)
    const done = required(s, 's').status === 'completed'
    const reworks = required(s, 's').repairs?.length ?? 0
    const handoffs = Object.keys(required(s, 's').handoffs ?? {}).length
    const gates = required(s, 's').evidence.filter((e) => ['node_test', 'browser_test'].includes(e.gateId))
    if (done) {
      assert.equal(gates.at(-1)?.status, 'passed')
      for (const p of parts)
        assert.equal((await readFile(join(input.workspacePath, p.file), 'utf8')).trim(), p.good)
    }
    const repeated = gates
      .slice(1)
      .flatMap((e, i) =>
        (e.cases ?? []).filter((c) =>
          gates[i].cases?.some((prev) => prev.id === c.id && prev.status === 'passed')
        )
      )
    const regressions = repeated.filter((c) => c.status === 'failed').length
    const { current } = await request(`${route}/comparison`)
    assert.equal(current.origin, 'simulation')
    assert.equal(current.billedMicros, null)
    return {
      mode,
      id,
      member: Object.values(plan.assignments).join('+'),
      status: required(s, 's').status,
      done,
      first: current.first,
      firstGate: gates[0]?.status === 'passed',
      retested: repeated.length,
      ms,
      reworks,
      calls: required(s, 's').invocations.length,
      tokens: current.tokens,
      interventions: current.interventions,
      billedMicros: current.billedMicros,
      regressions,
      recovered: done && handoffs > 0,
      approvals: required(s, 's').approvals.filter((a) => a.approvedBy !== 'engine').length,
    }
  } finally {
    if (cleanup) await cleanup()
    else store.close()
  }
}

console.log(
  JSON.stringify({ policyVersion, simulation: true, trainingSamples: 60, charged: null, quota: null })
)
for (const mode of ['single', 'fixed', 'proposal', 'cold', 'adaptive']) {
  const rows: Awaited<ReturnType<typeof trial>>[] = []
  for (const item of cases) {
    const row = await trial(mode, item)
    console.log(JSON.stringify(row))
    rows.push(row)
  }
  const sum = (k: keyof (typeof rows)[number]) =>
    k === 'first'
      ? rows.filter((r) => r.first === true).length
      : rows.some((r) => r[k] == null)
        ? null
        : rows.reduce((n, r) => n + Number(r[k]), 0)
  const metrics = [
    'done',
    'first',
    'firstGate',
    'retested',
    'reworks',
    'calls',
    'tokens',
    'interventions',
    'billedMicros',
    'regressions',
    'recovered',
    'approvals',
  ] as const
  console.log(
    JSON.stringify({
      mode,
      verified: rows.filter((r) => r.first !== null).length,
      totals: Object.fromEntries(metrics.map((k) => [k, sum(k)])),
      meanMs: Math.round(required(sum('ms'), 'sum') / rows.length),
      medianMs: rows.map((r) => r.ms).sort((a, b) => a - b)[3],
    })
  )
}
