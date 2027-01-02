import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { phoneAsset } from '../scripts/phoneAssets.mts'
import type { Snapshot, Task } from '../src/phone/types.ts'

const { outputFiles } = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL('../src/phone/', import.meta.url)),
    loader: 'tsx',
    contents: `
    import {renderToStaticMarkup} from 'react-dom/server.browser'
    import {PhoneApp,PhoneScreen} from './PhoneApp'
    import {createPhoneSession} from './phoneSession'
    export {createPhoneSession}
    export {orderOptions,selectedPage,fileDiff} from './phoneValues'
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
const { login, draw, orderOptions, selectedPage, fileDiff, createPhoneSession } = await import(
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
  assert.doesNotMatch(connected, /class="retained"|以下为上次同步内容/)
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

test('only an unexpired snapshot from the same live session survives an interruption, read-only', () => {
  const until = Date.now() + 60000
  const current = { ...view, until, rights: { amend: true, approve: true, write: true } }
  for (const phase of ['offline', 'retrying']) {
    const fields = {
      phase,
      view: current,
      retainedUntil: until,
      page: 'approval',
      order: { text: '保留草稿' },
    }
    const html = draw(fields)
    assert.match(html, /上次同步内容/)
    assert.match(html, /核对临时运费/)
    assert.match(html, /保留草稿/)
    assert.match(html, /disabled=""[^>]*>需要修改/)
    assert.match(html, /disabled=""[^>]*>写入项目文件/)
    assert.match(html, /<textarea[^>]*disabled=""/)
    for (const other of [
      { retainedUntil: until - 100 },
      { phase: 'login' },
      { phase: 'pairing' },
      { view: { ...current, until: 1 }, retainedUntil: 1 },
    ]) {
      assert.doesNotMatch(draw({ ...fields, ...other }), /核对临时运费|保留草稿|new value/)
    }
  }
})
test('requesting a delivery revision needs a separate right and a bound version', () => {
  const render = (rights: Snapshot['rights'], override: Partial<Task> = {}) =>
    draw({ phase: 'ready', view: { ...view, rights, task: { ...task, ...override } }, page: 'approval' })
  assert.match(render({ amend: true }), />需要修改</)
  assert.match(render({ amend: true }), /版本核对信息/)
  assert.doesNotMatch(render({ approve: true, write: true }), />需要修改</)
  assert.doesNotMatch(render({ amend: true, planOnly: true }), />需要修改</)
  assert.doesNotMatch(render({ amend: true }, { amend: false }), />需要修改</)
  assert.doesNotMatch(
    render({ amend: true }, { gate: { gate: 'merge', write: true, reason: '' } }),
    />需要修改</
  )
})
test('400 lines with distant edits show two bounded hunks, never an empty aborted diff', () => {
  const lines = Array.from({ length: 400 }, (_, i) => `line ${i + 1}\n`)
  const before = lines.join('')
  lines[0] = 'first\n'
  lines[399] = 'last\n'
  const content = lines.join('')
  const hunks = fileDiff(before, content)
  assert.equal(hunks.length, 2)
  assert.equal(hunks[0].oldLines, 4)
  assert.equal(hunks[1].newLines, 4)
  const html = draw({
    phase: 'ready',
    view: { ...view, task: { ...task, files: [{ file: 'example', before, content }] } },
    page: 'diff',
  })
  assert.equal(html.match(/class="patch-block"/g)?.length, 2)
  assert.doesNotMatch(html, /line 200/)
  assert.match(html, /− line 1/)
  assert.match(html, /\+ last/)
  assert.deepEqual(fileDiff(before, before), [])
  assert(fileDiff('a', 'a\n')?.length)
  assert(fileDiff('', 'x\n')?.length)
  assert(fileDiff('x\n', '')?.length)
  assert.equal(fileDiff('a\n'.repeat(1600), 'b\n'.repeat(1600)), undefined)
})

test('a retained snapshot cannot send, restore a confirmation or survive revocation or expiry', async (t) => {
  const page = Object.assign(new EventTarget(), { scrollTo: () => {} })
  const network = { onLine: true }
  const browser = Object.assign(new EventTarget(), { hidden: false })
  const posts: string[] = []
  const snapshots = [{ ...view, until: Date.now() + 60000, rights: { approve: true, write: true } }]
  let syncCount = 0
  const credentials = new Map([['nekoProof', 'only-for-this-test']])
  const replacement: Record<string, unknown> = {
    window: page,
    document: browser,
    navigator: network,
    location: { hash: '', origin: 'https://localhost' },
    cancelAnimationFrame: () => {},
    sessionStorage: {
      getItem: (n: string) => credentials.get(n),
      removeItem: (n: string) => credentials.delete(n),
    },
    fetch: async (url: string, init: RequestInit) => {
      if (url === '/events')
        return new Promise((_resolve, reject) =>
          init.signal?.addEventListener('abort', () => reject(Error('interrupted')))
        )
      if (url === '/sync') {
        syncCount++
        const data = snapshots.shift()
        return data ? Response.json(data) : Response.json({ error: '已撤销' }, { status: 401 })
      }
      posts.push(url)
      throw Error('unexpected submission')
    },
  }
  for (const [name, value] of Object.entries(replacement)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { value, configurable: true })
    t.after(() => {
      if (old) Object.defineProperty(globalThis, name, old)
      else Reflect.deleteProperty(globalThis, name)
    })
  }
  const session = createPhoneSession()
  const tick = () => new Promise((resolve) => setImmediate(resolve))
  const stop = session.start()
  try {
    await tick()
    assert.equal(session.read().phase, 'ready')
    session.edit({ text: '只在本机保留' })
    let approvals = 0
    session.actions.ask('核对', '测试', () => approvals++)
    const pending = session.read().prompt
    assert(pending)
    network.onLine = false
    page.dispatchEvent(new Event('offline'))
    assert.equal(session.read().view.task.id, task.id)
    assert.equal(session.read().retainedUntil, session.read().view.until)
    assert.equal(session.read().prompt, undefined)
    assert.equal(session.read().order.text, '只在本机保留')
    session.answer(pending, true)
    session.actions.ask('不可提交', '', () => approvals++)
    await session.actions.perform('/approve', {})
    assert.equal(session.read().prompt, undefined)
    assert.equal(approvals, 0)
    assert.deepEqual([...credentials.keys()], ['nekoProof'])
    snapshots.push({ ...view, until: Date.now() + 60000, rights: { approve: false, write: false } })
    network.onLine = true
    page.dispatchEvent(new Event('online'))
    session.answer(pending, true)
    await tick()
    assert.equal(session.read().phase, 'ready')
    assert.equal(session.read().view.rights.approve, false)
    assert.equal(session.read().order.text, '只在本机保留')
    assert.equal(session.read().retainedUntil, undefined)
    assert.equal(approvals, 0)
    browser.dispatchEvent(new Event('visibilitychange'))
    assert.notEqual(session.read().phase, 'ready')
    await tick()
    assert.equal(syncCount, 3)
    assert.equal(session.read().phase, 'login')
    assert.equal(session.read().view, undefined)
    assert.equal(session.read().order.text, '')
    assert.equal(credentials.size, 0)
    assert.deepEqual(posts, [])
  } finally {
    stop()
  }

  // Advance only the isolated UI clock. Expiration must clear a retained
  // session even when no server response can arrive to revoke it.
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  credentials.set('nekoProof', 'second-test-session')
  snapshots.push({ ...view, until: Date.now() + 60000, rights: { approve: true, write: true } })
  const offline = createPhoneSession()
  const close = offline.start()
  try {
    await tick()
    offline.edit({ text: '到期清除' })
    network.onLine = false
    page.dispatchEvent(new Event('offline'))
    t.mock.timers.tick(59999)
    assert.equal(offline.read().view.task.id, task.id)
    assert.equal(offline.read().order.text, '到期清除')
    t.mock.timers.tick(1)
    assert.equal(offline.read().phase, 'login')
    assert.equal(offline.read().view, undefined)
    assert.equal(offline.read().retainedUntil, undefined)
    assert.equal(offline.read().order.text, '')
    assert.equal(credentials.size, 0)
    assert.deepEqual(posts, [])
  } finally {
    close()
  }
})
