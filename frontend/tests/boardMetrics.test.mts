import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL('../src/components/', import.meta.url)),
    loader: 'tsx',
    contents: `
      import {renderToStaticMarkup as html} from 'react-dom/server.browser'
      import {TaskOverview, MetricBar, RecordFilter} from './BoardMetrics'
      import UsageLedger from './UsageLedger'
      export const ledger = (phase, billedCny) => {
        const task = {orchestration: {
          policy: {budgets: {maxCost: {amount: 1, currency: 'CNY'}}},
          attempts: [], invocations: [{id:'a', kind:'execution'}]
        }}
        const entries = [
          {invocationId:'a', agentId:'test', phase, reservedCny:0.5, billedCny},
          {invocationId:'b', agentId:'test', phase:'usage_recorded', kind:'consultation', billedCny:0.7}
        ]
        return html(<UsageLedger task={task} entries={entries} disabled={false} reconcile={()=>{}}/>)
      }
      export const overview = total => html(<TaskOverview summary={{
        total, running:total?2:0, waiting:total?3:0, failed:total?1:0, updated:'12:30:10'
      }}/>)
      export const bar = (value, total) => html(<MetricBar value={value} total={total}/>)
      export const filter = () => html(<RecordFilter name="调用明细" options={[
        ['all','全部',6],['pending','待核对',0]
      ]} value="pending" onChange={()=>{}}/>)
    `,
  },
  bundle: true,
  loader: { '.css': 'empty' },
  write: false,
  jsx: 'automatic',
  platform: 'browser',
  format: 'esm',
  define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
})
const { overview, bar, filter, ledger } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
)

test('账本在仅核对实扣时保留预留，完成核对后释放差额，咨询实扣单独汇总', () => {
  for (const phase of ['pending_usage', 'unresolved']) {
    const partial = ledger(phase, 0.05)
    assert.match(partial, /预算占用<\/dt><dd>¥0\.50</)
    assert.match(partial, /剩余可用<\/dt><dd>¥0\.50</)
    assert.match(partial, /咨询 · 1/)
    assert.match(partial, /任务已核实 1 笔实扣 · ¥0\.05/)
    assert.match(partial, /咨询已核实 1 笔实扣 · ¥0\.70/)
  }
  assert.match(ledger('pending_usage', 0.6), /预算占用<\/dt><dd>¥0\.60</)
  assert.match(ledger('reconciled', 0.05), /预算占用<\/dt><dd>¥0\.05</)
  assert.match(ledger('reconciled', 0), /剩余可用<\/dt><dd>¥1\.00</)
  assert.doesNotMatch(ledger('released', null), /预算占用/)
})

test('the total is separate and all task states sum to it', () => {
  const html: string = overview(10)
  assert.match(html, /共 10 个任务/)
  assert.match(html, /12:30:10 更新/)
  assert.deepEqual(
    Array.from(html.matchAll(/<dd>(\d+)/g), ([, n]) => Number(n)),
    [2, 3, 1, 4]
  )
  assert.match(html, /其他包含已完成/)
  assert.match(html, /width:40%/)
})

test('empty filters remain reversible, empty counts and excess costs have bounded widths', () => {
  assert.match(filter(), /显示 0 \/ 6.*清除筛选/)
  assert.match(overview(0), /暂无任务记录/)
  assert.doesNotMatch(overview(0), /NaN|Infinity/)
  assert.match(bar(15, 10), /width:100%/)
  assert.match(bar(-1, 5), /width:0%/)
})
