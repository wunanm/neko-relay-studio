import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chatInstructions } from '../../backend/src/extensions.mts'

const root = fileURLToPath(new URL('../', import.meta.url))
const { outputFiles } = await build({
  absWorkingDir: root,
  write: false,
  bundle: true,
  platform: 'node',
  format: 'esm',
  stdin: {
    resolveDir: root,
    contents: "export * from './src/services/chatBlocks.ts';export * from './src/services/cardTargets.ts';",
  },
})
const { splitChat, semanticText, targetFor, taskStamp } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
)
const open = (s: string) => `<neko-openui>root = ${s}</neko-openui>`
const legacy = '<neko-ui>{"type":"single","title":"方案","items":["A","B"]}</neko-ui>'
const card = open('Compare("成本", ["A|5","B|9"])')
test('mixed Markdown, legacy, streamed fragments, fenced samples and incomplete final reply', () => {
  const sample = `\x60\x60\x60txt\n${card}\n\x60\x60\x60`
  const raw = `${sample}\n正文${legacy}说明${card}结尾`
  assert.equal(
    splitChat(raw).filter((p: { widget?: object; invalid?: boolean; text: string }) => p.widget).length,
    2
  )
  assert.equal(semanticText(raw), `${sample}\n正文方案\n• A\n• B说明成本\n• A|5\n• B|9结尾`)
  for (let n = 1; n < card.length; n++) {
    const partial = splitChat(`前言${card.slice(0, n)}`, true)
    assert.ok(
      !partial.some(
        (p: { widget?: object; invalid?: boolean; text: string }) =>
          p.widget || p.invalid || p.text.includes('root =')
      )
    )
  }
  assert.ok(splitChat(card.slice(0, -1)).at(-1).invalid)
  assert.equal(splitChat(`\x60${card}\x60`).length, 1)
  assert.equal(splitChat(`~~~lang\n${legacy}\n~~~`)[0].widget, undefined)
  const over = splitChat(`${card.repeat(20000)}结尾`)
  assert.equal(over.length, 18)
  assert.equal(over.filter((p: { widget?: object; invalid?: boolean; text: string }) => p.widget).length, 16)
  assert.equal(over.at(-1).text, '结尾')
  const recovered = splitChat(`<neko-openui>not-closed${legacy}尾部`)
  assert.equal(recovered[0].invalid, true)
  assert.equal(recovered[1].widget.title, '方案')
  assert.equal(recovered[2].text, '尾部')
})
test('malformed, oversize, external links and tool instructions stay inert, neighbouring blocks survive', () => {
  for (const v of [
    'form("密码", ["输入"])',
    'Task("操作", ["执行|rm"])',
    'Task("提交",["approve"])',
    'Compare("比较", ["xx|https://example.org"])',
    'Bars("test",["ok|-2"])',
    'Progress("进度",["x|126"])',
    'Actions("确认", ["javascript:alert(1)"])',
    'Line("x",["<script>|1"])',
    'multi("选择",["A","A"])',
    'form("项目",[["nested"]])',
    'Tool("hello",["ok"])',
    'Text("x",[call()])',
    `Text("x",${JSON.stringify(Array(30).fill('超'.repeat(310)))})`,
    `Text("x",${JSON.stringify(Array(33).fill('a'))})`,
  ]) {
    const parts = splitChat(legacy + open(v) + card)
    assert.equal(parts.length, 3)
    assert.ok(parts[1].invalid, v.slice(0, 30))
    assert.ok(parts[0].widget && parts[2].widget)
  }
})
test('reference navigation requires exact host state, original attempt, task, file and assigned seat', () => {
  const t = {
    id: 't',
    orchestration: {
      planVersion: 2,
      status: 'awaiting_merge_approval',
      subjectHash: 's1',
      planHash: 'h',
      attempts: [{ planVersion: 2, id: 'attempt', status: 'succeeded', nodeId: 'node', agentId: 'helium' }],
      plan: { nodes: [{ id: 'node' }] },
      assignments: { node: 'helium' },
      project: { files: ['a.js', 'b.js'] },
      documents: { 'a.js': 'ok' },
    },
  }
  const stamp = taskStamp(t)
  assert.equal(targetFor(t, stamp, '差异|a.js').kind, 'diff')
  assert.equal(targetFor(t, stamp, '成员|1').value, 'helium')
  assert.equal(targetFor(t, stamp, '步骤|1').value, 'node')
  assert.equal(targetFor(t, stamp, '审批').kind, 'approval')
  for (const item of ['差异|b.js', '文件|../a.js', '文件|secret', '审批|yes', '执行|query', '步骤|0'])
    assert.equal(targetFor(t, stamp, item), undefined)
  for (const change of [
    { planVersion: 1 },
    { subjectHash: 's2' },
    { attempts: [] },
    { status: 'completed' },
    { planHash: 'other' },
  ])
    assert.equal(
      targetFor({ ...t, orchestration: { ...t.orchestration, ...change } }, stamp, '文件|a.js'),
      undefined
    )
  assert.equal(targetFor({ ...t, id: 'u' }, stamp, '状态'), undefined)
})
test('off and automatic plain answers have no protocol text, smart and rich stay within UTF-8 byte budgets', () => {
  assert.equal(chatInstructions('off', '对比'), '')
  assert.equal(chatInstructions('auto', '早上好'), '')
  assert.ok(chatInstructions('auto', '对比客服方案').includes('Compare'))
  for (const [mode, n] of [
    ['smart', 1200],
    ['rich', 2200],
  ] as const)
    assert.ok(Buffer.byteLength(chatInstructions(mode, '方案')) <= n)
})

test('approved read-only blocks compose in order without exposing controls or actions', () => {
  const parts = [
    'RoundResult("方案",["甲|便宜","乙|快速"])',
    'Diagnostics("检查",["原因|缺少依赖"])',
    'TaskSummary("任务",["工作|整理内容"])',
  ].map(open)
  const output = splitChat(parts.join(''))
  assert.deepEqual(
    output.map((row: { widget?: { kind: string } }) => row.widget?.kind),
    ['RoundResult', 'Diagnostics', 'TaskSummary']
  )
  assert.match(semanticText(parts[0]), /甲/)
  for (const input of [
    'RoundResult("少一行",["甲|内容"])',
    'TaskSummary("任务",["写入"])',
    'Diagnostics("检查",["口令|https://test"])',
    'Diagnostics("检查",["a|b"],approve())',
    'Future("未知",["a|b"])',
    'Diagnostics("检查",["a|b|c"])',
  ]) {
    const [item] = splitChat(open(input))
    assert(item.invalid && !item.widget)
  }
  assert(splitChat(parts[1].slice(0, -4), true)[0].pending)
  assert.match(chatInstructions('smart', '诊断'), /Diagnostics/)
})

test('the real OpenUI registry keeps all seven host slots separate', async () => {
  const entry = new URL('../src/components/OpenCard.tsx', import.meta.url)
  const { outputFiles } = await build({
    write: false,
    bundle: true,
    platform: 'node',
    format: 'esm',
    jsx: 'automatic',
    banner: {
      js: `import {createRequire} from 'node:module';const require=createRequire(${JSON.stringify(import.meta.url)});`,
    },
    stdin: {
      resolveDir: fileURLToPath(new URL('.', entry)),
      loader: 'tsx',
      contents: `${await readFile(entry, 'utf8')}\nexport {library}`,
    },
  })
  const { library } = await import(
    `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
  )
  assert.deepEqual(Object.keys(library.components).sort(), [
    'Diagnostics',
    'MultiChoice',
    'ReviewLink',
    'RoundResult',
    'ShortForm',
    'SingleChoice',
    'TaskSummary',
  ])
  assert.deepEqual(Object.keys(library.actions), [])
})
