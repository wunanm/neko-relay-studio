import { test } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/components/usageStatus.ts', import.meta.url))],
  write: false,
  bundle: true,
  platform: 'node',
  format: 'esm',
})
const { usage } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
)

test('超期回执按用量与扣费分别计数，已知 Token 不补零', () => {
  const calls = [1, 2, 3, 4, 5].map((id) => ({ id }))
  const entries = calls.map(({ id }) => ({
    invocationId: id,
    phase: id <= 2 ? 'unresolved' : 'usage_recorded',
    ...(id === 1 ? {} : { inputTokens: 30000, outputTokens: id === 2 ? 2885 : 0 }),
  }))
  const first = usage(calls, entries)
  assert.deepEqual([first.tokens, first.counted, first.unknown, first.missing], ['122,885', 4, 2, 1])
  Object.assign(calls[0], { usage: { input: 0, output: 0 } })
  const complete = usage(calls, entries)
  assert.deepEqual([complete.counted, complete.unknown, complete.missing], [5, 2, 0])
  entries[0].phase = 'reconciled'
  assert.equal(usage(calls, entries).unknown, 1)
})
test('空用量和缓存覆盖率不伪造为零', () => {
  const result = usage([{ id: 1 }], [{ invocationId: 1, phase: 'pending_usage' }])
  assert.deepEqual([result.tokens, result.rate, result.missing], ['未知', '未知', 1])
})

test('已执行的审查步骤会显示退回结论，保留原始调用状态', async () => {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('../src/services/observe.ts', import.meta.url))],
    write: false,
    bundle: true,
    platform: 'node',
    format: 'esm',
    define: { 'import.meta.env': '{}' },
  })
  const { graphPoints } = await import(
    `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
  )
  const s = {
    status: 'needs_revision',
    plan: { nodes: [{ id: 'review', role: 'reviewer', dependsOn: [], writeScope: [], goal: '审查' }] },
    nodeStates: { review: { status: 'succeeded' } },
    invocations: [{ id: 'r', nodeId: 'review', status: 'succeeded', agentId: 'codex' }],
    reviews: [{ invocationId: 'r', passed: false, reason: '请核对原文' }],
  }
  const [point] = graphPoints({ orchestration: s })
  assert.equal(point.label, '审查未通过')
  assert.equal(point.detail, '请核对原文')
  assert.equal(s.nodeStates.review.status, 'succeeded')
})
