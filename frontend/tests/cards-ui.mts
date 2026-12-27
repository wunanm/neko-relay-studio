import { tcpPort } from '../../backend/src/tcpPort.mts'
import { app, BrowserWindow } from 'electron'
import { build } from 'esbuild'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chatInstructions, createExtensions } from '../../backend/src/extensions.mts'

const base = fileURLToPath(new URL('../', import.meta.url))
const folder = mkdtempSync(path.join(tmpdir(), 'neko-cards-'))
app.setPath('userData', folder)
const log = (...args: unknown[]) => {
  console.log(...args)
  if (process.env.NEKO_UI_LOG) appendFileSync(process.env.NEKO_UI_LOG, `${args.join(' ')}\n`)
}
if (process.env.NEKO_UI_LOG) writeFileSync(process.env.NEKO_UI_LOG, '')
const cases = ['对比方案', '需求表单', '费用复盘', '任务状态']
const sample = (kind: string, title: string, items: unknown[]) =>
  '<neko-openui>root = ' +
  kind +
  '(' +
  JSON.stringify(title) +
  ',' +
  JSON.stringify(items) +
  ')</neko-openui>'
const card = (i: number) =>
  [
    sample('Compare', cases[0], ['方案|耗时|风险', '本机|2 分钟|低', '共享|5 分钟|中']),
    sample('form', cases[1], ['目标', '交付日期']),
    sample('Metric', cases[2], ['已结算|¥12', '待核|2 笔']),
    sample('Task', cases[3], ['状态', '计划', '步骤|1', '文件|src/app.ts', '审批']),
  ][i]
const legacy = (title: string, items = ['本机', '共享']) =>
  `<neko-ui>${JSON.stringify({ type: 'single', title, items })}</neko-ui>`
const modes = ['legacy', 'off', 'auto', 'smart', 'rich']
const submitted = [],
  unexpected: Array<string> = []
const fixture = [
  'import * as historyFixture from "./src/services/localHistory";window.historyFixture=historyFixture;',
  'import React from "react";import {createRoot} from "react-dom/client";',
  'import {CardMessage,useChatCards} from "./src/components/ChatCards";import "./src/styles.css";',
  'import {splitChat} from "./src/services/chatBlocks";import {taskStamp,targetFor} from "./src/services/cardTargets";',
  'const task={id:"t",orchestration:{status:"awaiting_approval",planHash:"h",planVersion:1,attempts:[],plan:{nodes:[{id:"one"}]},project:{files:["src/app.ts"]}}};',
  'const stamp=taskStamp(task);window.actions=[];window.drafts=[];',
  'const nav={expired:false,resolve:i=>targetFor(task,stamp,i),open:async i=>window.actions.push(i)};',
  'function Demo({text,stream,scope}){const enabled=useChatCards(true);return <main data-ready={enabled} style={{margin:"12px",overflowWrap:"anywhere",whiteSpace:"pre-wrap"}}>',
  '<CardMessage key={scope} scope={scope} enabled={enabled} text={text} stream={stream} busy={false} navigation={nav} onDraft={t=>window.drafts.push(t)}/></main>}',
  'const root=createRoot(document.getElementById("root"));window.draw=(text,stream=false,scope="test:message")=>root.render(<Demo text={text} stream={stream} scope={scope}/>);window.draw("");',
  'const frame=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));',
  'window.replay=async(mode,question)=>{const start=performance.now(),r=await fetch("/fixture",{method:"POST",body:JSON.stringify({mode,question})});',
  'const text=await r.text();let first=null;for(const chunk of [text.slice(0,8),text.slice(0,-3),text]){window.draw(chunk,true,mode+question);await frame();',
  'if(document.querySelector(".neko-interactive")&&first===null)first=performance.now()-start;',
  'if(document.querySelector(".neko-interactive button:enabled,.neko-interactive input:enabled"))throw Error("stream controls active")}',
  'window.draw(text,false,mode+question);await frame();const blocks=splitChat(text);',
  'return {first,elapsed:performance.now()-start,valid:blocks.filter(p=>p.widget).length,invalid:blocks.filter(p=>p.invalid).length}};',
].join('\n')
async function main() {
  // Keep the successful HTTP response identical to the desktop registry, including metadata.
  const extensions = createExtensions({ dataFile: path.join(folder, 'tasks.json'), stageCounts: () => ({}) })
  const cards = { id: 'openui', permission: 'chat.cards' }
  await extensions.execute({ id: cards.id, op: 'enable' })
  await extensions.execute({ ...cards, op: 'grant' })
  assert.equal(await extensions.cardsAllowed(), true)
  let incomplete = false
  const bundle = await build({
    absWorkingDir: base,
    bundle: true,
    write: false,
    outdir: 'out',
    jsx: 'automatic',
    minify: true,
    define: { 'import.meta.env.VITE_API_BASE': 'undefined', 'process.env.NODE_ENV': '"production"' },
    external: ['/sprites/*', '/fonts/*', '/assets/*'],
    loader: { '.woff2': 'dataurl', '.png': 'dataurl' },
    stdin: { resolveDir: base, loader: 'tsx', contents: fixture },
  })
  const asset = (ext: string) => {
    const file = bundle.outputFiles.find((f) => f.path.endsWith(ext))
    assert(file)
    return file.contents
  }
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost').pathname
    function send(type: string, body: string | Uint8Array) {
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' })
      res.end(body)
    }
    if (url === '/')
      return send(
        'text/html; charset=utf-8',
        '<!doctype html><html lang="zh"><meta charset="utf-8"><link rel="stylesheet" href="/ui.css"><body style="overflow:auto;background:#1b1628;min-height:100%"><div style="height:auto" id="root"></div><script src="/ui.js"></script></body></html>'
      )
    if (url === '/ui.js') return send('application/javascript', asset('.js'))
    if (url === '/ui.css') return send('text/css', asset('.css'))
    if (url === '/api/extensions')
      return send(
        'application/json',
        JSON.stringify(
          incomplete ? [{ id: cards.id, enabled: true, grants: [cards.permission] }] : await extensions.list()
        )
      )
    if (url === '/fixture' && req.method === 'POST') {
      let raw = ''
      for await (const body of req) raw += body
      const { mode, question } = JSON.parse(raw)
      submitted.push([mode, question])
      const spec =
        (await extensions.cardsAllowed()) && chatInstructions(mode === 'legacy' ? undefined : mode, question)
      const i = cases.indexOf(question)
      return send(
        'text/plain; charset=utf-8',
        !spec ? `已整理${question}` : `说明\n${mode === 'legacy' ? legacy(question) : card(i)}\n结束`
      )
    }
    if (req.method !== 'GET') unexpected.push(url)
    res.writeHead(404).end()
  })
  await app.whenReady()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)))
  const win = new BrowserWindow({
    show: false,
    useContentSize: true,
    width: 1350,
    height: 900,
    webPreferences: {
      offscreen: true,
      backgroundThrottling: false,
      contextIsolation: true,
      sandbox: true,
    },
  })
  const wc = win.webContents
  wc.debugger.attach('1.3')
  const url = `http://127.0.0.1:${tcpPort(server)}`
  const js = (source: string) => wc.executeJavaScript(source)
  const wait = async (expr: string) => {
    for (let i = 0; i < 90; i++) {
      if (await js(`Boolean(${expr})`)) return
      await delay(45)
    }
    throw Error(`无法验证 ${expr} ${await js('document.body.innerText.slice(0,260)')}`)
  }
  const draw = async (raw: string, stream = false, scope = 'test:message') => {
    await js(`draw(${JSON.stringify(raw)},${stream},${JSON.stringify(scope)})`)
    await delay(110)
  }
  async function press(selector: string, key = 'Enter') {
    const code = key === 'Enter' ? 13 : 32
    assert.ok(
      await js(
        '(()=>{const el=document.querySelector(' +
          JSON.stringify(selector) +
          ');if(!el||el.disabled)return false;el.focus();return document.activeElement===el})()'
      ),
      selector
    )
    for (const type of ['keyDown', 'keyUp'])
      await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
        type,
        code: key,
        key: key === 'Space' ? ' ' : key,
        windowsVirtualKeyCode: code,
        nativeVirtualKeyCode: code,
        ...(type === 'keyDown' && { text: key === 'Enter' ? '\r' : ' ' }),
      })
    await delay(55)
  }
  for (const width of [1350, 390]) {
    win.setContentSize(width, 900)
    await win.loadURL(url)
    await wait('document.querySelector("main")?.dataset.ready==="true"')
    const migration = await js(`(async()=>{
    const {loadRecord,saveRecord}=window.historyFixture;
    const key='discussion:legacy-'+innerWidth;
    localStorage.setItem(key,JSON.stringify([{message:'旧消息'}]));
    const first=await loadRecord(key);
    const moved=localStorage.getItem(key)===null;
    localStorage.setItem(key,JSON.stringify([{message:'过时'}]));
    await Promise.all([loadRecord(key),saveRecord(key,[{message:'新消息'}])]);
    const latest=await loadRecord(key);
    localStorage.setItem(key+':broken','{');
    const failed=await loadRecord(key+':broken').then(()=>false,()=>true);
    return [first[0].message,moved,latest[0].message,failed,localStorage.getItem(key+':broken')];
  })()`)
    assert.deepEqual(migration, ['旧消息', true, '新消息', true, '{'])
    log('PASS history migration, concurrent edits and corrupt record retention', width)
    for (const mode of modes) {
      const rows: { valid: number; first: number | null; elapsed: number }[] = []
      for (const question of cases) {
        const row = await js(`replay(${JSON.stringify(mode)},${JSON.stringify(question)})`)
        assert.equal(row.valid, mode === 'off' ? 0 : 1)
        assert.equal(row.invalid, 0)
        if (mode !== 'off') assert.ok(row.first != null)
        rows.push(row)
      }
      const avg = (k: 'first' | 'elapsed') =>
        Math.round(rows.reduce((sum, r) => sum + (r[k] ?? 0), 0) / rows.length)
      log(
        'PASS card sample',
        width,
        mode,
        'requests',
        rows.length,
        'valid',
        rows.reduce((n, r) => n + r.valid, 0),
        'fallback',
        0,
        'first ms',
        mode === 'off' ? '-' : avg('first'),
        'elapsed ms',
        avg('elapsed')
      )
    }
    await draw(
      '## 方案\n**结论** 与 \x60示例\x60\n- 一\n- 二\n<img src="/untrusted"> [外链](javascript:alert(1))\n' +
        card(0) +
        '\n\x60\x60\x60js\n' +
        card(2) +
        '\n\x60\x60\x60'
    )
    assert.equal(
      await js(
        'document.querySelectorAll(".nd-text strong,.nd-text li,.nd-text pre code,.nd-text h4").length'
      ),
      5
    )
    assert.equal(await js('document.querySelectorAll(".nd-text a,.nd-text img,.nd-text script").length'), 0)
    assert.equal(await js('document.querySelectorAll(".neko-interactive").length'), 1)
    const scope = `task:msg:${width}`
    await draw(legacy('选择方案'), false, scope)
    await press('input[type=radio]', 'Space')
    await press('button')
    assert.equal(await js('drafts.at(-1)'), '选择方案：本机')
    await win.loadURL(url)
    await wait('document.querySelector("main")?.dataset.ready==="true"')
    await draw(legacy('选择方案'), false, scope)
    await wait('document.querySelector("input:checked")')
    const checkReset = async (sampleText: string, key: string) => {
      await draw(sampleText, false, key)
      await wait('document.querySelector(".neko-interactive [role=status]")')
      assert.equal(await js('document.querySelector("input:checked")'), null)
      assert.equal(await js('document.querySelector("button").disabled'), true)
    }
    const draftsBefore = await js('drafts.length')
    await checkReset(legacy('选择方案', ['共享', '本机']), scope)
    await checkReset(sample('multi', '选择方案', ['本机', '共享']), scope)
    await draw(legacy('选择方案'), false, scope)
    await wait('document.querySelector("input:checked")')
    assert.equal(await js('document.querySelector("input:checked").closest("label").textContent'), '本机')
    const legacyScope = `${scope}:legacy`
    await js(
      `window.historyFixture.saveRecord(${JSON.stringify(`neko:card:${legacyScope}:0`)},{title:'选择方案', values:[0]})`
    )
    await checkReset(legacy('选择方案'), legacyScope)
    await press('input[type=radio]', 'Space')
    await wait('!document.querySelector(".neko-interactive [role=status]")')
    assert.equal(await js('drafts.length'), draftsBefore)
    const restored = await js(
      `window.historyFixture.loadRecord(${JSON.stringify(`neko:card:${legacyScope}:0`)})`
    )
    assert.match(restored.stamp, /^[a-f0-9]{64}$/)
    assert.deepEqual(Object.keys(restored).sort(), ['stamp', 'values'])
    await draw(legacy('选择方案'), false, `${scope}:other`)
    assert.equal(await js('document.querySelector("input:checked")'), null)
    await draw(card(1), false, `${scope}:form`)
    await js(
      'document.querySelectorAll("input").forEach((e,i)=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(e,["离线验收","明天"][i]);e.dispatchEvent(new Event("input",{bubbles:true}))})'
    )
    await wait('document.querySelector("button:enabled")')
    await press('button')
    assert.ok((await js('drafts.at(-1)')).includes('离线验收'))
    assert.ok(!(await js('JSON.stringify(localStorage).includes("离线验收")')))
    await draw(card(3))
    await press('button:last-child')
    assert.equal(await js('actions.at(-1)'), '审批')
    await draw(
      sample('Task', '越权', ['执行|command']) +
        sample('Bars', '明细', ['甲|3', '乙|6']) +
        sample('Tabs', '比较', ['甲|内容甲', '乙|内容乙']) +
        sample('Line', '趋势', ['一|4', '二|7']) +
        sample('Progress', '进度', ['检查|52'])
    )
    await wait('document.querySelectorAll("svg").length===2&&document.querySelector("progress")')
    assert.ok(await js('document.body.innerText.includes("无效卡片")'))
    await press('.core-goals button:last-child')
    assert.ok(await js('document.body.innerText.includes("内容乙")'))
    assert.ok(
      await js(
        'document.documentElement.scrollWidth<=innerWidth+1&&Array.from(document.querySelectorAll(".neko-interactive")).every(el=>el.getBoundingClientRect().right<=innerWidth+1)'
      )
    )
    if (process.env.NEKO_UI_LOG)
      writeFileSync(
        path.join(path.dirname(process.env.NEKO_UI_LOG), `cards-${width}.png`),
        (await wc.capturePage()).toPNG()
      )
    await draw(card(0) + legacy('归档'), false, 'history')
    // A partial record cannot authorize controls even if the advertised grant looks valid.
    incomplete = true
    await js('window.dispatchEvent(new Event("neko:extensions"))')
    await wait('document.querySelector("main").dataset.ready==="false"')
    assert.equal(await js('document.querySelectorAll("button,input").length'), 0)
    incomplete = false
    await js('window.dispatchEvent(new Event("neko:extensions"))')
    await wait('document.querySelector("main").dataset.ready==="true"')
    await extensions.execute({ ...cards, op: 'revoke' })
    assert.equal(await extensions.cardsAllowed(), false)
    await js('window.dispatchEvent(new Event("neko:extensions"))')
    await wait('document.querySelector("main").dataset.ready==="false"')
    assert.equal(await js('document.querySelectorAll("button,input").length'), 0)
    assert.ok(
      await js('document.body.innerText.includes("归档")&&!document.body.innerText.includes("<neko")')
    )
    await extensions.execute({ ...cards, op: 'grant' })
    assert.equal(await extensions.cardsAllowed(), true)
    await js('window.dispatchEvent(new Event("neko:extensions"))')
    await wait('document.querySelector("main").dataset.ready==="true"')
    log('PASS keyboard, recovery, incomplete grant rejection, revocation, chart and task navigation', width)
  }
  assert.equal(submitted.length, 40)
  assert.deepEqual(unexpected, [])
  log('PASS 40 local HTTP replies, no other POSTs')
  await win.loadURL(url)
  await js(`(async()=>{
    const {connectHistory,saveRecord,scheduleHistoryMigration}=window.historyFixture;
    for(const key of Object.keys(localStorage)) if(key.startsWith('discussion:legacy-')&&key.endsWith(':broken')) localStorage.removeItem(key);
    localStorage.setItem('discussion:new',JSON.stringify(['old']));
    localStorage.setItem('unrelated','do not import');
    await saveRecord('neko:card:retry',{revision:1});
    const rows=new Map(), list=indexedDB.databases.bind(indexedDB);
    window.rows=rows;
    window.scans=0;
    indexedDB.databases=()=>{window.scans++;return list()};
    window.failImport=true;
    connectHistory(async(path,init)=>{
      const {key,value,ifMissing}=JSON.parse(init.body);
      if(value===undefined)return {value:rows.get(key)??null};
      if(window.failImport&&key==='neko:card:retry')throw Error('offline');
      if(ifMissing&&rows.has(key))return {saved:false};
      rows.set(key,value);
      return {saved:true};
    });
    scheduleHistoryMigration(false)();
    scheduleHistoryMigration(false);
    await saveRecord('discussion:new',['new']);
  })()`)
  assert.equal(await js('window.scans'), 0)
  await wait('window.scans===1')
  await delay(250)
  assert.equal(await js('window.rows.has("history_migrated_v63")'), false)
  assert.equal(await js('window.rows.has("neko:card:retry")'), false)
  await js('window.failImport=false; window.historyFixture.scheduleHistoryMigration(false); true')
  await wait('window.rows.get("history_migrated_v63")==="1"')
  assert.equal(await js('window.scans'), 2)
  assert.deepEqual(await js('window.rows.get("discussion:new")'), ['new'])
  assert.deepEqual(await js('window.rows.get("neko:card:retry")'), { revision: 1 })
  assert.equal(await js('window.rows.has("unrelated")'), false)
  assert.equal(await js('window.historyFixture.scheduleHistoryMigration(true)'), undefined)
  log('PASS deferred history migration, cancellation, retry, SQLite priority and fast startup')
  win.destroy()
  server.close()
}
main()
  .then(() => app.exit(0))
  .catch((e) => {
    log(e.stack)
    app.exit(1)
  })
