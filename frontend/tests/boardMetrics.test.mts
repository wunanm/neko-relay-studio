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
  define: { 'process.env.NODE_ENV': '"production"' },
})
const { overview, bar, filter } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
)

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
