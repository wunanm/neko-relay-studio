// Launch with a clean Electron runtime after building the frontend.
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { app, BrowserWindow } from 'electron'
import { createRelayServer } from '../../backend/src/server.mts'
import { tcpPort } from '../../backend/src/tcpPort.mts'
import { watchPreviewFailures } from '../../desktop/previewFailure.mts'
import { desktopFixtures, testExtensions, testMembers, testScenes } from './workspaceControls.mts'

app.disableHardwareAcceleration()
const folder = mkdtempSync(path.join(os.tmpdir(), 'neko-workspace-'))
app.setPath('userData', folder)
process.env.NEKO_HOME = process.env.HOME = process.env.USERPROFILE = folder
app.on('window-all-closed', () => {})

import type { WorkspaceTools } from './workspaceControls.mts'

const out: Array<string> = [],
  log = async (msg: string) => {
    out.push(msg)
    console.log(msg)
    if (process.env.NEKO_UI_LOG) await writeFile(process.env.NEKO_UI_LOG, out.join('\n'))
  }
const calls: Array<string> = []
const agent = {
  agentId: 'codex',
  modelId: 'demo',
  health: { status: 'available' },
  capabilities: { tags: ['text'] },
  async run({ prompt }: { prompt: string }) {
    calls.push(prompt)
    const card = '<neko-ui>{"type":"single","title":"选择风格","items":["简约","复古"]}</neko-ui>'
    const summary = calls.length === 1 ? `请核对方案\n${card}` : `核对完成第${calls.length}轮`
    return { status: 'succeeded', summary, usage: { input: 18, output: 25, cached: 6 } }
  },
}
async function request(origin: string, route: string, body?: object) {
  const response = await fetch(
    `${origin}/api/orchestration/${route}`,
    body
      ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
      : {}
  )
  const data = await response.json()
  assert.ok(response.ok, `${route} ${data.error}`)
  return data
}

async function createLinkedTask(
  origin: string,
  title = '演示任务',
  group = '研发讨论',
  idempotencyKey = 'workspace',
  kind = 'group'
) {
  const { people, channels } = await request(origin, 'channels')
  const { id, defaultKey: key } = people.find((person: { id: string }) => person.id === 'codex')
  const channel =
    channels.find((entry: { title: string }) => entry.title === group) ??
    (
      await request(origin, 'channels', {
        action: 'create',
        title: group,
        kind,
        members: [{ id, key }],
      })
    ).channel
  const { task } = await request(origin, 'tasks', {
    workspacePath: mkdtempSync(path.join(folder, 'project-')),
    idempotencyKey,
    title,
    command: '交付的文案中必须包含芒果布丁',
    mode: 'single',
    singleAgent: 'codex',
    channelId: channel.id,
    channelRevision: channel.revision,
    approvalPolicy: { plan: 'required', merge: 'required' },
  })
  return task
}

async function testEstimate({ js, check, win }: WorkspaceTools, mode: string) {
  await check(
    `all('.ctx-pill-trigger').length === 1 &&
      !q('.n-task-tools .ctx-pill-trigger') &&
      !!q('.n-compose .n-modes + .n-context-slot .ctx-pill-trigger:enabled') &&
      q('.n-modes button:last-child')?.textContent.includes('备忘')`,
    'one context estimate follows Memo inside the composer'
  )
  const aligned = `(()=>{
    const memo=q('.n-modes button:last-child').getBoundingClientRect()
    const pill=q('.ctx-pill-trigger').getBoundingClientRect()
    const row=q('.n-tools')
    return pill.width>0 && memo.width>0 && pill.left>=memo.right && pill.left-memo.right<20 &&
      Math.abs((pill.top+pill.bottom)-(memo.top+memo.bottom))<4 &&
      row.scrollWidth<=row.clientWidth+1
  })()`
  await check(aligned, 'context and Memo share a line')
  await js("q('.ctx-pill-trigger').click()")
  await check(
    "q('.ctx-popover')?.innerText.includes('本地估算') && q('.ctx-popover').innerText.includes('小龙') && !q('.ctx-popover').innerText.includes('本地压缩')",
    'local estimate identifies the recipient and available controls'
  )
  if (mode === 'plain') {
    await check(
      "q('.ctx-cache-foot').innerText.includes('暂无计量回执') && !q('.ctx-cache-bar')",
      'missing usage is not displayed as zero cache'
    )
    win.setContentSize(560, 680)
    await check(
      "innerWidth===560 && (()=>{const p=q('.ctx-popover'),r=p.getBoundingClientRect();return r.width>0&&r.height>0&&r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight&&p.scrollWidth<=p.clientWidth+1})()",
      'estimate stays inside a narrow viewport'
    )
    win.setContentSize(390, 720)
    await check(`innerWidth===390 && ${aligned}`, 'narrow composer keeps the estimate next to Memo')
    await check(
      `(()=>{
        const panel=q('.ctx-popover').getBoundingClientRect()
        const pill=q('.ctx-pill-trigger').getBoundingClientRect()
        return panel.left>=0 && panel.right<=innerWidth && panel.top>=0 && panel.bottom<=innerHeight &&
          (panel.bottom<=pill.top || panel.top>=pill.bottom)
      })()`,
      'context panel avoids its trigger when the toolbar wraps'
    )
    win.setContentSize(1380, 860)
    await check('innerWidth===1380', 'estimate returns to desktop size')
  } else {
    await check(
      "q('.ctx-cache-foot').innerText.includes('输入 18') && q('.ctx-cache-foot').innerText.includes('输出 25') && q('.ctx-cache-row .ctx-cat-tok')?.textContent==='6'",
      'cache breakdown uses measured input, output and cached tokens'
    )
  }
  await js("q('.ctx-popover details.ctx-rows-list summary').click()")
  if (mode === 'materials') {
    await js("click('.ctx-popover button.ctx-cat-row','引用与资料')")
    await check(
      "q('.ctx-detail-box')?.innerText.includes('memo.txt')",
      'estimate lists explicitly authorized library reference'
    )
  }
  await js(`{
    const project=all('.ctx-popover button.ctx-cat-row').find(row=>row.textContent.includes('项目与协作'))
    if(!project.classList.contains('is-open'))project.click()
  }`)
  const scope = mode === 'task' ? '已附带任务需求' : '本次不附带任务记录'
  await check(
    `q('.ctx-detail-box')?.innerText.includes('${scope}')`,
    `context estimate reflects actual task opt-in (${mode})`
  )
  await js("key('Escape')")
  await check(
    "!q('.ctx-popover') && document.activeElement===q('.ctx-pill-trigger')",
    'Escape restores focus to the context trigger'
  )
}
async function openTaskPane(js: WorkspaceTools['js'], check: WorkspaceTools['check'], label: string) {
  const text = JSON.stringify(label)
  if (!(await js("!!q('.n-workbench')"))) await js("q('.n-top button:last-child').click()")
  await check(
    `all('.n-workbench .n-desk-tools button').some(b=>b.textContent.includes(${text}))`,
    `panel action available · ${label}`
  )
  await js(`all('.n-workbench .n-desk-tools button').find(b=>b.textContent.includes(${text})).click()`)
  if (label === '项目咨询')
    await check("!!q('.n-task-tools')&&!q('.n-workbench')", 'project consultation and tools ready')
}
async function testConsultation(tools: WorkspaceTools, task: { id: string }) {
  const { js, check } = tools
  await js(
    `localStorage.setItem('discussion:${task.id}',JSON.stringify([{name:'旧工友',text:'只留本机旧记录',at:'2026-01-01'}]))`
  )
  await openTaskPane(js, check, '项目咨询')
  await check(
    "q('.n-app[data-projects=true] .n-top')?.innerText.includes('研发讨论') && !!q('.n-compose textarea')",
    'consultation opens the task owner channel'
  )
  await check("q('.n-task-tools')?.innerText.includes('本机旧记录')", 'local archive restored')
  await check(
    `fetch('/api/orchestration/ui-record',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({key:'discussion:${task.id}'})}).then(r=>r.json()).then(row=>row.value?.[0]?.text==='只留本机旧记录')`,
    'local history migrates into the desktop database'
  )
  await js("click('.n-task-tools button','本机旧记录')")
  await check(
    "q('.n-history')?.innerText.includes('只留本机旧记录') && !q('.n-log').innerText.includes('只留本机旧记录')",
    'legacy history remains read-only and outside the channel'
  )
  await js("q('.ns5-sheet [aria-label=关闭]').click()")
  await js("fill('.n-compose textarea','@小龙 请对比两种方案')")
  await check(
    "!!q('.n-compose .n-primary:enabled') && !all('.n-compose label').find(l=>l.textContent.includes('附当前任务')).querySelector('input').checked",
    'explicit task context opt-in'
  )
  await testEstimate(tools, 'plain')
  assert.equal(calls.length, 0)
  await js("q('.n-compose .n-primary').click()")
  await check("!!q('.n-log [data-kind=single]')&&!q('.n-busy')", 'OpenUI card reaches the task channel')
  assert.equal(calls.length, 1)
  assert.doesNotMatch(calls[0], /只留本机旧记录|芒果布丁/)
  await js("fill('.n-compose textarea','@小龙 核对这个文件')")
  await check("!!q('.n-compose .n-primary:enabled')", 'composer ready for a second request')
  await js("click('.n-task-tools button','资料库')")
  await check("!!q('.n-task-library input[type=file]')", 'project library opens beside the composer')
  await check(
    `(() => {
      const action = q('.ns5-sheet .n-primary:disabled')
      if (!action) return false
      const style = getComputedStyle(action)
      return style.opacity === '1' && parseFloat(style.fontSize) >= 14 &&
        style.backgroundImage === 'none' && style.backgroundColor !== 'rgba(0, 0, 0, 0)'
    })()`,
    'empty library shows a readable disabled action without dimming its label'
  )
  await js(
    `(()=>{const dt=new DataTransfer();dt.items.add(new File(['仅供本轮引用的蓝莓果酱'], 'memo.txt'));const target=q('.n-task-library input[type=file]');target.files=dt.files;target.dispatchEvent(new Event('change',{bubbles:true}))})()`
  )
  await check(
    "!!q('.n-task-library .lib-chip') && !!q('.ns5-sheet .n-primary:enabled')",
    'file upload requires consent before dispatch'
  )
  assert.equal(calls.length, 1)
  await js("q('.ns5-sheet .n-primary').click()")
  await check(
    "q('.n-task-tools')?.innerText.includes('取消本次资料') && !!q('.n-compose .n-primary:enabled')",
    'library selection only applies to the next request'
  )
  await testEstimate(tools, 'materials')
  assert.equal(calls.length, 1)
  await js("q('.n-compose .n-primary').click()")
  await check(
    "q('.n-log').innerText.includes('核对完成第2轮')&&!q('.n-busy')",
    'library-backed consultation delivered'
  )
  assert.equal(calls.length, 2)
  assert.match(calls[1], /蓝莓果酱/)
  assert.doesNotMatch(calls[1], /只留本机旧记录|芒果布丁|对比两种方案/)
  await js("fill('.n-compose textarea','@小龙 核对这个任务')")
  await check("!!q('.n-compose .n-primary:enabled')", 'task question ready')
  await js(
    "all('.n-compose label').find(l=>l.textContent.includes('附当前任务')).querySelector('input').click()"
  )
  await testEstimate(tools, 'task')
  assert.equal(calls.length, 2)
  await js("q('.n-compose .n-primary').click()")
  await check(
    "q('.n-log').innerText.includes('核对完成第3轮')&&!q('.n-busy')",
    'task context delivered after explicit opt-in'
  )
  assert.equal(calls.length, 3)
  assert.match(calls[2], /芒果布丁/)
  assert.doesNotMatch(calls[2], /只留本机旧记录|蓝莓果酱/)
  await js("fill('.n-compose textarea','再提供两个副标题')")
  await check("!!q('.amend-open:enabled')", 'amendment allowed on a pending plan')
  await js("q('.amend-open').click()")
  await check(
    "q('textarea[aria-label=补充需求]')?.value==='再提供两个副标题' && !!q('.ns5-sheet .n-primary:enabled')",
    'amendment prefilled from current draft'
  )
  await check(
    `(() => {
      const note = q('textarea[aria-label=补充需求]'), panel = note.closest('dialog')
      return document.activeElement === note && note.clientHeight >= 176 &&
        note.clientWidth >= panel.clientWidth * .85 && panel.scrollWidth <= panel.clientWidth &&
        Math.abs(innerWidth / 2 - panel.getBoundingClientRect().x - panel.offsetWidth / 2) < 2
    })()`,
    'amendment editor fills the centered dialog and receives focus'
  )
  await js("q('.ns5-sheet .n-primary').click()")
  await check(
    "!!q('.pinned-approval .core-primary') && !q('.ns5-sheet')",
    'amendment returns to plan approval'
  )
  assert.equal(calls.length, 3)
}
async function testTaskSwitching({ js, check }: WorkspaceTools, origin: string) {
  await createLinkedTask(origin, '同群新任务', '研发讨论', 'workspace-same')
  await createLinkedTask(origin, '其他任务', '产品讨论', 'workspace-other')
  await js("q('.sidebar-status-card button').click()")
  await check("all('.orca-task-row').length===3", 'three tasks in two channels')
  await js("key('k',{ctrlKey:true})")
  await check("document.activeElement===q('.nav-search input')", 'Ctrl+K focuses task search')
  await js("key('b',{ctrlKey:true})")
  await check("!q('.n-app[data-collapsed=true]')", 'Ctrl+B leaves text entry alone')
  await js("document.activeElement.blur();key('b',{ctrlKey:true})")
  await check("!!q('.n-app[data-collapsed=true]')", 'Ctrl+B collapses the sidebar outside text inputs')
  await js("key('b',{ctrlKey:true})")
  await check("!q('.n-app[data-collapsed=true]')", 'Ctrl+B restores the sidebar')
  await openTaskPane(js, check, '项目咨询')
  await check(
    "!!q('.n-compose textarea') && !q('.n-compose textarea').value",
    'submitted amendment cleared the original draft'
  )
  await js("fill('.n-compose textarea','@小龙 等待复核')")
  await check("!!q('.n-compose .n-primary:enabled')", 'channel draft ready')
  await js(
    "all('.n-compose label').find(l=>l.textContent.includes('附当前任务')).querySelector('input').click()"
  )
  await js(
    `(()=>{const dt=new DataTransfer();dt.items.add(new File(['仅属于任务A'], 'only-a.txt'));const target=q('.n-compose input[type=file]');target.files=dt.files;target.dispatchEvent(new Event('change',{bubbles:true}))})()`
  )
  await check("!!q('.n-compose [aria-label=移除附件]')", 'unsent attachment visible in task A')
  await js("click('.orca-task-row','同群新任务')")
  await check(
    "q('.n-compose textarea')?.value==='@小龙 等待复核' && !q('.n-compose [aria-label=移除附件]') && q('.n-compose .n-primary').disabled && q('.n-compose').innerText.includes('附带任务已变化')",
    'same channel retains text but rejects mismatched task context and drops local attachments'
  )
  await js(
    "all('.n-compose label').find(l=>l.textContent.includes('附当前任务')).querySelector('input').click()"
  )
  await check("!!q('.n-compose .n-primary:enabled')", 'explicitly removing old task context restores send')
  await check(
    "!!q('.n-task-tools') && q('.orca-task-row.is-selected')?.textContent.includes('同群新任务')",
    'tools bound to the new task'
  )
  await check(
    "!!q('.nav-task .archive-action[aria-label^=归档]') && q('.archive-action').closest('.nav-task').offsetHeight <= q('.orca-task-row.is-selected').offsetHeight+4",
    'task actions stay within the selected row'
  )
  await js("q('.archive-action').click()")
  await check("!!q('.archive-action[aria-label^=取消归档]')", 'archive action is reversible')
  await js("q('.archive-action').click()")
  await check("!!q('.archive-action[aria-label^=归档]')", 'archive action restored')
  await js("click('.n-task-tools button','资料库')")
  await check("!!q('.n-task-library input[type=file]')", 'second task library opens')
  await js(
    `(()=>{const dt=new DataTransfer();dt.items.add(new File(['仅属于任务B'], 'only-b.txt'));const target=q('.n-task-library input[type=file]');target.files=dt.files;target.dispatchEvent(new Event('change',{bubbles:true}))})()`
  )
  await check(
    "!!q('.n-task-library .lib-chip') && !!q('.ns5-sheet .n-primary:enabled')",
    'unsent library file ready'
  )
  await js("q('.ns5-sheet .n-primary').click()")
  await check("q('.n-task-tools').innerText.includes('取消本次资料')", 'unsent library authorization visible')
  await js("click('.n-task-tools button','资料库')")
  await check("!!q('.n-task-library .lib-chip')", 'reopen the same selection')
  await js("q('.n-task-library .lib-chip').click()")
  await check(
    "!q('.n-task-library .lib-chip') && !!q('.ns5-sheet .n-primary:disabled')",
    'deselect uploaded file'
  )
  await js("q('.ns5-sheet [aria-label=关闭]').click()")
  await check(
    "!!q('.n-task-tools') && !q('.n-task-tools').innerText.includes('取消本次资料')",
    'closing a changed selection revokes the prior material authorization'
  )
  await js("click('.n-task-tools button','资料库')")
  await check("!!q('.n-task-library details summary')", 'library settings available')
  await js("q('.n-task-library details summary').click()")
  await check(
    "!!q('.n-task-library .lib-entry input[type=checkbox]:not(:checked)')",
    'source requires an explicit new selection'
  )
  await js("q('.n-task-library .lib-entry input[type=checkbox]').click()")
  await check("!!q('.ns5-sheet .n-primary:enabled')", 'reconfirm new selection')
  await js("q('.ns5-sheet .n-primary').click()")
  await check("q('.n-task-tools').innerText.includes('取消本次资料')", 'fresh material authorization visible')
  await js("click('.orca-task-row','其他任务')")
  await check(
    "q('.n-app[data-projects=true] .n-top')?.innerText.includes('产品讨论') && q('.n-compose textarea')?.value==='' && !!q('.n-task-tools') && !q('.n-task-tools').innerText.includes('取消本次资料')",
    'draft and material authorization do not cross channels'
  )
  await js("click('.orca-task-row','同群新任务')")
  await check(
    "q('.n-compose textarea')?.value==='@小龙 等待复核' && !!q('.n-task-tools') && !q('.n-task-tools').innerText.includes('取消本次资料')",
    'switching back restores text without stale library consent'
  )
  assert.equal(calls.length, 3)
}
async function testPeerDelivery({ js, check }: WorkspaceTools, origin: string) {
  await openTaskPane(js, check, '进度')
  await check("!!q('.pinned-approval .core-primary:enabled')", 'sibling task plan awaits approval')
  await js("q('.pinned-approval .core-primary').click()")
  await check(
    "q('.text-result')?.innerText.includes('核对完成第4轮') && q('[data-step=actions] .core-primary:enabled')?.innerText.includes('确认交付')",
    'task output awaits separate acceptance'
  )
  await js("q('[data-step=actions] .core-primary').click()")
  await check("!!q('.text-result') && !q('[data-step=actions] .core-primary')", 'approved sibling output')
  await js("click('.orca-task-row','演示任务')")
  await check("!!q('.pinned-approval .core-primary')", 'original task still awaits plan approval')
  await openTaskPane(js, check, '项目咨询')
  await check(
    "all('.n-job option').length===2 && q('.n-delivered')?.innerText.includes('同群新任务') && !!q('.n-delivered button:enabled')",
    'another task in the same room keeps its delivery link'
  )
  await js("q('.n-delivered button').click()")
  await check(
    "q('.orca-task-row.is-selected')?.innerText.includes('同群新任务') && q('.text-result')?.innerText.includes('核对完成第4轮')",
    'sibling delivery opens the correct task'
  )
  await createLinkedTask(origin, '私聊任务', '小龙', 'workspace-direct', 'direct')
  await js("q('.sidebar-status-card button').click()")
  await check("all('.orca-task-row').length===4", 'private task available')
  await js("click('.orca-task-row','私聊任务')")
  await check("!!q('.pinned-approval .core-primary')", 'private task ready')
  await openTaskPane(js, check, '项目咨询')
  await check(
    "q('.n-app[data-projects=true] .n-top')?.innerText.includes('私聊')",
    'private task uses a direct channel'
  )
  await js("click('.n-task-tools button','资料库')")
  await check(
    "q('.ns5-sheet')?.innerText.includes('仅限群任务主会话') && !!q('.ns5-sheet .n-primary:disabled')",
    'library explains its group-only scope for a private task'
  )
  await js("q('.ns5-sheet [aria-label=关闭]').click()")
  assert.equal(calls.length, 4)
}
async function testReconnect({ js, check, win }: WorkspaceTools, scene: (id: string) => Promise<void>) {
  await openTaskPane(js, check, '预览')
  await check("!!q('.url-input')", 'preview opens')
  const target = createServer((_req, res) => res.end('reconnected'))
  await new Promise((resolve) => target.listen(0, '127.0.0.1', () => resolve(undefined)))
  const port = tcpPort(target)
  await new Promise((resolve) => target.close(resolve))
  await js(`fill('.url-input','http://127.0.0.1:${port}/')`)
  await js("q('.url-bar-form').requestSubmit()")
  await check("q('.iframe-stage')?.innerText.includes('重新连接')", 'failed localhost preview offers retry')
  await scene('offline')
  await new Promise((resolve) => target.listen(port, '127.0.0.1', () => resolve(undefined)))
  await js("click('.iframe-stage button','重新连接')")
  await check("!!q('.iframe-stage iframe')", 'retry opens fresh preview frame')
  await wait(320)
  if (!win.webContents.mainFrame.frames.some((frame) => frame.url === `http://127.0.0.1:${port}/`))
    throw Error('preview retry did not connect')
  await log('PASS recovered preview')
  await openTaskPane(js, check, '终端')
  target.close()
}

async function exercise() {
  await app.whenReady()
  const getChecks = desktopFixtures()
  const server = await createRelayServer({
    projectRoot: process.env.NEKO_UI_PROJECT_ROOT || undefined,
    port: 0,
    env: {},
    seedDemo: false,
    dataFile: path.join(folder, 'tasks.json'),
    orchestration: { localAgents: [agent] },
  })
  const origin = `http://127.0.0.1:${tcpPort(server)}`
  const win = new BrowserWindow({
    show: false,
    width: 1380,
    height: 860,
    webPreferences: {
      preload: path.resolve('desktop/preload.cjs'),
      offscreen: true,
      backgroundThrottling: false,
    },
  })
  watchPreviewFailures(win.webContents)
  win.webContents.on('console-message', (e) => {
    if (e.level === 'error') out.push(e.message)
  })
  const js = (s: string) => win.webContents.executeJavaScript(s)
  const check = async (s: string, label: string) => {
    for (let i = 0; i < 95; i++) {
      if (await js(s)) {
        await log(`PASS ${label}`)
        return
      }
      await wait(70)
    }
    throw Error(`${label} ${await js('document.body.innerText.slice(-800)')}`)
  }
  try {
    await win.loadURL(origin)
    await js(
      "window.q=s=>document.querySelector(s);window.all=s=>[...document.querySelectorAll(s)];window.click=(s,t)=>all(s).find(b=>b.textContent.trim().startsWith(t)).click();window.fill=(s,v)=>{const e=q(s);Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e),'value').set.call(e,v);e.dispatchEvent(new Event(e.tagName==='SELECT'?'change':'input',{bubbles:true}))};window.key=(k,o={})=>{document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:k,bubbles:true,cancelable:true,...o}));};void 0;"
    )
    const scene = async (id: string) => {
      await check(`!!q('.n-app [data-scene=${id}] img')`, `state ${id}`)
      await check(
        "q('.n-app [data-scene=" +
          id +
          "] img').naturalWidth > 0 && !q('.n-app [data-scene=" +
          id +
          "] img').hidden",
        `image ${id}`
      )
      if (process.env.NEKO_SCENE_OUTPUT) {
        await js(`q('.n-app [data-scene=${id}] img').decode()`)
        await wait(850)
        win.webContents.invalidate()
        await wait(180)
        const im = await win.webContents.capturePage()
        await writeFile(
          path.join(process.env.NEKO_SCENE_OUTPUT, `${id}.png`),
          im.resize({ width: 950 }).toPNG()
        )
      }
    }
    await check("!!q('.n-rail .n-bottom') && !q('.orca-ide')", 'desktop opens in messages')
    assert.equal(
      await js(
        "performance.getEntriesByType('resource').some(row=>/(TaskSidebar|ChatTaskPane)-/.test(row.name))"
      ),
      false,
      'project and task panes should not load until opened'
    )
    await js("q('.n-rail .n-bottom').click()")
    await check(
      "q('.n-app .n-project-index')?.offsetWidth>0 && !q('.orca-ide')",
      'workbench opens from messages'
    )
    await scene('welcome')
    const tools = { js, check, win, log }
    await testMembers(tools, getChecks)
    await testExtensions(tools)
    await testScenes(tools)
    assert.equal(calls.length, 0)
    assert.deepEqual((await request(origin, 'tasks')).tasks, [])
    await log('PASS illustration changes never dispatch a task')
    const task = await createLinkedTask(origin)
    await js("q('.sidebar-status-card button').click()")
    await check("!!q('.pinned-approval .core-primary')", 'task list and plan approval synchronized')
    await testConsultation(tools, task)
    await testTaskSwitching(tools, origin)
    await testPeerDelivery(tools, origin)
    await testReconnect(tools, scene)
  } finally {
    win.destroy()
    await server.shutdown()
  }
}
const timer = setTimeout(() => {
  void log('FAIL workspace timeout').finally(() => app.exit(1))
}, 150000)
exercise()
  .then(() => {
    clearTimeout(timer)
    app.exit(0)
  })
  .catch(async (error) => {
    await log(`FAIL ${error.stack}`)
    app.exit(1)
  })
