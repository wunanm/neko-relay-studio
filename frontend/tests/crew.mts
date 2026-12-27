// Launch with a clean Electron runtime after building the frontend.
import { app, BrowserWindow } from 'electron'
import { strict as assert } from 'node:assert'
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import path from 'node:path'
import { createRelayServer } from '../../backend/src/server.mts'
import { tcpPort } from '../../backend/src/tcpPort.mts'

const folder = mkdtempSync(path.join(tmpdir(), 'neko-room-'))
const output = process.env.NEKO_UI_LOG
if (output) writeFileSync(output, '')
function log(text: string) {
  console.log(text)
  if (output) appendFileSync(output, `${text}\n`)
}
app.disableHardwareAcceleration()
app.setPath('userData', folder)
process.env.NEKO_HOME = process.env.HOME = process.env.USERPROFILE = folder
app.on('window-all-closed', () => {})
const calls: Array<{ agentId: string; prompt: string; reasoningEffort?: string }> = []
const release = Promise.withResolvers()
async function exercise() {
  await app.whenReady()
  const localAgents = ['codex', 'neko:gemini-4-carbon-medium', 'dsh', 'claude'].map((agentId, i) => ({
    agentId,
    modelId: ['codex-demo', 'gemini-demo', 'deepseek-demo', 'claude-demo'][i],
    health: { status: 'available' },
    capabilities: { tags: ['text'] },
    async run({ prompt, tools }: import('../../backend/src/contracts.mjs').AgentRun) {
      if (tools?.length) {
        await release.promise
        return {
          status: 'succeeded',
          summary: JSON.stringify({
            action: 'done',
            text: '侧栏状态已恢复，喵~',
            to: '',
            question: '',
            options: [],
          }),
          usage: { input: 3, output: 2 },
        }
      }
      calls.push({ agentId, prompt })
      return {
        status: 'succeeded',
        summary: [
          '建议在窄屏下收起侧栏，保留右上角的待确认入口。',
          '我会检查侧栏收起后，键盘焦点是否还能回到输入框。',
          '需要保留费用提示。',
          '已确认。',
        ][i],
        usage: { input: 68, output: 23 },
      }
    },
  }))
  const server = await createRelayServer({
    projectRoot: process.env.NEKO_UI_PROJECT_ROOT || undefined,
    port: 0,
    seedDemo: false,
    env: {},
    dataFile: path.join(folder, 'tasks.json'),
    orchestration: { localAgents },
  })
  const origin = `http://127.0.0.1:${tcpPort(server)}`
  const api = `${origin}/api/orchestration/tasks`
  async function post(url: string, body: object) {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    const data = await response.json()
    if (!response.ok) throw Error(JSON.stringify(data))
    return data
  }
  const index = `${origin}/api/orchestration/channels`
  const { people } = await (await fetch(index)).json()
  const members = ['codex', 'dsh'].map((id) => ({
    id,
    key: people.find((p: { id: string }) => p.id === id).defaultKey,
  }))
  const { channel } = await post(index, {
    action: 'create',
    kind: 'group',
    title: '布局回归',
    members,
    groupHistory: false,
  })
  let relayReads = 0
  server.on('request', (req) => {
    if (req.url?.startsWith('/api/orchestration/channels/running')) relayReads++
  })
  await post(api, {
    channelId: channel.id,
    channelRevision: channel.revision,
    idempotencyKey: 'demo',
    workspacePath: mkdtempSync(path.join(folder, 'work-')),
    command: '检查工作台布局',
    title: '优化窄屏工作台',
    mode: 'single',
    singleAgent: 'codex',
    approvalPolicy: { plan: 'required', merge: 'required' },
  })
  const room = `${index}/${channel.id}/room`
  const preload = path.join(folder, 'preload.cjs')
  writeFileSync(preload, "require('electron').contextBridge.exposeInMainWorld('desktopAPI',{isDesktop:true})")
  const win = new BrowserWindow({
    show: false,
    width: 1360,
    height: 860,
    useContentSize: true,
    webPreferences: { preload, backgroundThrottling: false },
  })
  const wc = win.webContents
  const js = (s: string) => wc.executeJavaScript(s)
  const until = async (s: string) => {
    for (let i = 0; i < 160; i++) {
      if (await js(s)) return
      await delay(100)
    }
    throw Error(`timeout ${s} ${await js('document.body.innerText.slice(-480)')}`)
  }
  const snap = async (name: string) => {
    if (output) {
      const [w, h] = win.getContentSize()
      win.setContentSize(w, h + 1)
      await delay(90)
      win.setContentSize(w, h)
      await js('Promise.all([...document.images].map(i=>i.decode().catch(()=>{}))).then(()=>true)')
      wc.invalidate()
      await delay(500)
      writeFileSync(path.join(path.dirname(output), `${name}.png`), (await wc.capturePage()).toPNG())
    }
  }
  try {
    async function open() {
      await win.loadURL(origin)
      await js(`window.q=s=>document.querySelector(s);window.all=s=>Array.from(document.querySelectorAll(s));
       window.fill=t=>{const e=q('.n-compose textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(e,t);e.dispatchEvent(new Event('input',{bubbles:true}))};true`)
      await until("!!q('.n-index .n-entry')")
    }
    async function choose(selector: string, caption: string) {
      const lookup = `all(${JSON.stringify(selector)}).find(item=>item.textContent.includes(${JSON.stringify(caption)}))`
      await until(`!!${lookup}`)
      await js(`${lookup}.click()`)
    }
    async function send(message: string, expected: number) {
      await js(`fill(${JSON.stringify(message)})`)
      await until("!!q('.n-compose .n-primary:enabled')")
      await js("q('.n-compose .n-primary').click()")
      await until(`all('.n-log article').length===${expected}&&!q('.n-busy')`)
    }
    await open()
    await choose('.n-index .n-entry', '布局回归')
    await until("!!q('.n-compose textarea')&&!!q('.n-job')")
    await snap('crew-empty')
    await choose('.n-modes button', '备忘')
    await send('保留现有角色插画和终端。', 1)
    assert.equal(calls.length, 0)
    await choose('.n-modes button', '讨论')
    await send('@小龙 小窗口下怎么安排审批入口？', 3)
    await choose('.n-links button', '交接')
    await choose('.n-picker button', '大肥鱼')
    await send('请从键盘操作的角度再检查一下。', 5)
    assert.equal(calls.length, 2)
    assert.match(calls[1].prompt, /收起侧栏/)
    assert.doesNotMatch(calls[1].prompt, /保留现有角色/)
    await snap('crew-desktop')
    await choose('.n-links button', '开话题')
    await until("!!q('.n-thread')")
    await choose('.n-modes button', '备忘')
    await send('此处只讨论角色插画', 1)
    await choose('.n-thread button', '返回')
    await until("all('.n-log article').length===5")
    await choose('.n-rail button', '工友')
    await choose('.n-index .n-entry', '小龙')
    await until("q('.n-top')?.innerText.includes('私聊')&&all('.n-log article').length===0")
    await send('私聊内容', 2)
    assert.doesNotMatch(calls[2].prompt, /收起侧栏|只讨论角色/)
    await choose('.n-index .n-entry', '布局回归')
    await until("all('.n-log article').length===5")
    assert.equal(await js("q('.n-log').innerText.includes('私聊内容')"), false)
    log('PASS note, mention, handoff, quote, private and thread boundaries')
    for (let i = 0; i < 100; i++)
      await post(room, {
        revision: channel.revision,
        key: crypto.randomUUID(),
        incremental: true,
        message: `回归测试留言 ${i}`,
      })
    await until("all('.n-log article').length===105")
    const top = await js("q('.n-job').getBoundingClientRect().top")
    await js("q('.n-log').scrollTop=0")
    assert.equal(await js("q('.n-job').getBoundingClientRect().top"), top)
    for (const width of [960, 390, 1360]) {
      win.setContentSize(width, width === 960 ? 620 : 844)
      await delay(420)
      await snap(`crew-${width}`)
      assert.ok(await js("q('.n-chat').scrollWidth<=q('.n-chat').clientWidth+1"))
      await js("q('.n-job button[aria-expanded=false]').click()")
      await until("!!q('.n-inline-progress .core-desk [data-step=actions]')")
      assert.ok(
        await js(
          "q('.n-inline-progress .core-folder').offsetWidth===0 && q('.n-chat').scrollWidth<=q('.n-chat').clientWidth+1"
        )
      )
      await snap(`crew-card-${width}`)
      await js("q('.n-job button[aria-expanded=true]').click()")
      await js("q('.n-top button:last-child').click()")
      await until("!!q('.n-workbench .core-desk')")
      await until("!!q('.n-workbench .core-desk [data-step=actions]')")
      await until("q('.n-workbench').getBoundingClientRect().right<=innerWidth+1")
      assert.deepEqual(
        await js(
          "(()=>{const el=q('.n-workbench .core-member .chibi-avatar-frame');return [el.offsetWidth,el.offsetHeight]})()"
        ),
        [36, 36],
        `member portrait remains square at ${width}`
      )
      await snap(`crew-drawer-${width}`)
      await js("q('.n-workbench [aria-label=关闭工作区]').click()")
      await until("!q('.n-workbench')")
    }
    assert.equal(calls.length, 3)
    log('PASS 105 messages, pinned approval, desktop, 960 and 390, three directed calls only')
    const action = post(room, {
      revision: channel.revision,
      key: crypto.randomUUID(),
      incremental: true,
      message: '请核对侧栏',
      target: 'codex',
      optionKey: members[0].key,
      relay: { members, limit: 2 },
    })
    const active = "q('.n-index')?.textContent.includes('代批中')"
    await until(active)
    await open()
    await until(active)
    release.resolve(undefined)
    await action
    await until("!q('.n-index').textContent.includes('代批中')")
    assert.equal(relayReads, 0)
    log('PASS global relay badge from a live delta and a fresh connection snapshot with no running requests')
  } catch (error) {
    await snap('crew-failure')
    throw error
  } finally {
    release.resolve(undefined)
    win.destroy()
    await server.shutdown()
  }
}
const timer = setTimeout(() => {
  log('FAIL timeout')
  app.exit(1)
}, 95000)
exercise()
  .then(() => {
    clearTimeout(timer)
    app.exit(0)
  })
  .catch((e) => {
    log(`FAIL ${e.stack}`)
    app.exit(1)
  })
