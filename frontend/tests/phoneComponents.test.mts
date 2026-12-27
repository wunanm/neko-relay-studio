import { createHash } from 'node:crypto'
import { phoneAsset } from '../scripts/phoneAssets.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import type { Snapshot, Task } from '../src/phone/types.ts'

const { outputFiles } = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL('../src/phone/', import.meta.url)),
    loader: 'tsx',
    contents: `
    import {renderToStaticMarkup} from 'react-dom/server.browser'
    import {PhoneApp,PhoneScreen} from './PhoneApp'
    import {createPhoneSession} from './phoneSession'
    export {orderOptions,selectedPage} from './phoneValues'
    export const login=()=>renderToStaticMarkup(<PhoneApp/>)
    export function draw(fields){
      const session=createPhoneSession()
      return renderToStaticMarkup(<PhoneScreen session={session} state={{...session.read(),...fields}}/>)
    }`,
  },
  bundle: true,
  write: false,
  jsx: 'automatic',
  platform: 'browser',
  format: 'esm',
  define: { 'process.env.NODE_ENV': '"production"' },
})
const { login, draw, orderOptions, selectedPage } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
)
const task: Task = {
  id: 'first',
  status: 'awaiting_merge_approval',
  title: '核对临时运费',
  command: '<script>untrusted</script>',
  updatedAt: '2026-12-26T10:00:00.000Z',
  version: 2,
  maxCalls: 6,
  calls: 2,
  amend: true,
  gate: { gate: 'merge', write: true, reason: '', digest: '0123456789abcde' },
  usage: [42, null, 0],
  targets: ['rules.js'],
  nodes: [],
  activity: [],
  events: [],
  checks: [],
  files: [{ file: 'rules.js', before: 'old value', content: 'new value' }],
}
const view: Snapshot = {
  tasks: [{ id: 'earlier', title: '已处理', status: 'completed' }, task],
  task,
  rights: { approve: true },
  until: 1,
  revision: 'a1',
}
test('one React screen owns pairing, status, offline recovery and notifications', () => {
  const html = login()
  assert.match(html, /<section id="login">/)
  assert.match(html, /pattern="\[0-9\]\{6\}"/)
  assert.match(html, /配对码/)
  assert.doesNotMatch(html, /核对临时运费|nekoProof/)
  assert.match(draw({ phase: 'pairing', check: '380284' }), /<strong id="check">380284<\/strong>/)
  const connected = draw({ phase: 'ready', view, inbox: true, notes: [{ id: 1, text: '提醒 <b>核对</b>' }] })
  assert.match(connected, /提醒 &lt;b&gt;核对&lt;\/b&gt;/)
  for (const phase of ['login', 'offline', 'retrying']) {
    const hidden = draw({ phase, view, notes: [{ id: 1, text: '待确认私信' }] })
    assert.doesNotMatch(hidden, /核对临时运费|待确认私信|rules.js|new value/)
  }
})
test('React task switcher, scoped write controls, escaped content and diff', () => {
  const render = (rights: Snapshot['rights']) =>
    draw({ phase: 'ready', view: { ...view, rights }, page: 'approval' })
  const read = render({})
  assert.match(read, /value="first" selected="">待审批 · 核对临时运费/)
  assert.match(read, /计划 v2/)
  assert.match(read, /&lt;script&gt;untrusted&lt;\/script&gt;/)
  assert.doesNotMatch(read, /<script|结束且不采纳|写入项目文件/)
  assert.match(read, /− old value/)
  assert.match(read, /\+ new value/)
  assert.match(read, /— 表示未上报/)
  assert.doesNotMatch(render({ approve: true, write: false }), /写入项目文件/)
  assert.doesNotMatch(render({ approve: true, planOnly: true, write: true }), /写入项目文件|结束且不采纳/)
  assert.match(render({ approve: true, write: true }), /写入项目文件/)
})
test('a change of scope cannot carry an invalid tab or request type forward', () => {
  const channels = [{ id: 'team', title: '群聊', kind: 'group', revision: 1, members: [] }]
  assert.equal(selectedPage(view, 'chat'), 'progress')
  assert.equal(selectedPage({ ...view, channels }), 'chat')
  assert.equal(selectedPage({ ...view, channels }, 'approval'), 'approval')
  assert.equal(selectedPage({ ...view, channels, task: undefined }, 'diff'), 'chat')
  assert.deepEqual(orderOptions(task, {}).modes, [])
  assert.equal(orderOptions(task, { amend: true }).modes[0].value, 'amend')
  assert.equal(
    orderOptions({ ...task, amend: false }, { amend: true, member: 'new' }).modes[0].value,
    'request'
  )
  const html = draw({
    phase: 'ready',
    view: { ...view, rights: { member: 'new' } },
    page: 'request',
    order: { mode: 'amend', text: '保留草稿' },
  })
  assert.match(html, /新建文字任务/)
  assert.match(html, /保留草稿/)
  assert.doesNotMatch(html, /补充当前任务要求/)
})

test('the independent Vite phone entry and offline cache contain no desktop chunks', async () => {
  for (const path of ['../index.html', 'phoneChat.js', '/assets/index.js'])
    await assert.rejects(phoneAsset(path), /未知的手机静态资源/)
  const [script, style, html, icon, manifest, worker] = await Promise.all(
    ['phone.js', 'phone.css', 'phone.html', 'phone.svg', 'phone.webmanifest', 'phone.sw.js'].map(phoneAsset)
  )
  const page = html.toString('utf8')
  assert.match(page, /src="\/phone\.js"/)
  assert.match(page, /href="\/phone\.css"/)
  assert.doesNotMatch(page, /\/assets\/|modulepreload|\/src\//)
  assert.doesNotMatch(script.toString('utf8'), /import\(|X-Neko-Session|\/api\/tasks|\/assets\//)
  const version = createHash('sha256')
    .update(script)
    .update(style)
    .update(html)
    .update(icon)
    .update(manifest)
    .digest('hex')
    .slice(0, 20)
  assert.ok(worker.toString('utf8').includes(`neko-shell-v8-${version}`))
})
