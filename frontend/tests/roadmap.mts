import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow } from 'electron'
import { build } from 'esbuild'
import { tcpPort } from '../../backend/src/tcpPort.mts'

const base = fileURLToPath(new URL('../', import.meta.url))
const folder = mkdtempSync(path.join(tmpdir(), 'neko-form-'))
app.setPath('userData', folder)
const log = (...args: unknown[]) => {
  console.log(...args)
  if (process.env.NEKO_UI_LOG) appendFileSync(process.env.NEKO_UI_LOG, `${args.join(' ')}\n`)
}
if (process.env.NEKO_UI_LOG) writeFileSync(process.env.NEKO_UI_LOG, '')
const agents = [
  'codex',
  'local',
  ...['4-carbon', '4-neon', '4-hydrogen', 'helium'].flatMap((name) =>
    (name === '4-carbon' ? ['low', 'medium', 'high'] : ['low', 'medium', 'high', 'xhigh']).map(
      (tier) => `neko:gemini-${name}-${tier}`
    )
  ),
].map((agentId) => ({
  agentId,
  modelId: agentId.replace('neko:', ''),
  health: {
    status: agentId.endsWith('helium-medium') ? 'unavailable' : 'available',
    remaining: 80,
    checkedAt: new Date().toISOString(),
  },
}))
let noMembers = false
function registryAgents(referrer?: string) {
  if (noMembers) return []
  if (!referrer?.endsWith('?launch')) return agents
  const external = [true, false].map((priced) => ({
    agentId: priced ? 'api-quoted' : 'api-unknown',
    displayName: priced ? '费率样例' : '未定价样例',
    modelId: 'sample',
    explicit: true,
    metered: true,
    priced,
  }))
  return [
    ...agents,
    ...external,
    {
      agentId: 'claude',
      displayName: '小克',
      modelId: 'sonnet',
      explicit: true,
      acpBinding: 'b'.repeat(64),
      health: { status: 'available', checkedAt: new Date().toISOString() },
    },
    {
      agentId: 'kimi-code',
      displayName: 'Kimi Code',
      modelId: 'demo',
      metered: true,
      explicit: true,
      requiresSpendCap: true,
    },
  ]
}
type TaskDraft = {
  command: string
  workspacePath: string
  approvalPolicy: object
  idempotencyKey: string
  mode: string
  team: { size: number; mode: string }
  planning: {
    engineering: boolean
    generateTests: boolean
    native: boolean
    textOnly: boolean
    exploration: object
    batchReview: { paths: number }
    subtasks: { fileDrafts: boolean }
  }
  automation: { autoDeliver: boolean }
  selection: { candidates: string[] }
  project: { strategy: string; files: string[]; members: string[] }
  budgets: { maxCalls: number; maxWallMs: number }
  singleAgent: string
  collaboration: { author: string; reviewer: string }
  context: object
}
const attempts: TaskDraft[] = [],
  unexpected: Array<string> = []
const command = '核对总价并修正舍入问题'
async function exercise() {
  const bundle = await build({
    absWorkingDir: base,
    bundle: true,
    write: false,
    outdir: 'out',
    jsx: 'automatic',
    define: { 'import.meta.env': '{"DEV":false}', 'process.env.NODE_ENV': '"production"' },
    external: ['/sprites/*', '/fonts/*', '/assets/*'],
    loader: { '.woff2': 'dataurl', '.png': 'dataurl' },
    stdin: {
      resolveDir: base,
      loader: 'tsx',
      contents:
        'import React from "react";import {createRoot} from "react-dom/client";' +
        'import {SceneGallery,sceneFor} from "./src/components/SceneGallery";import {SpeakerAvatar} from "./src/components/NekoIcons";' +
        'import {ScopeReview} from "./src/components/ScopeReview";import "./src/components/CoreDesk.css";' +
        'import {NewCommandModal} from "./src/components/NewCommandModal";' +
        'import {textAttachments} from "./src/channels/taskReferences";' +
        'import {DEFAULT_MODEL_CATALOG} from "./src/types/relay";import "./src/styles.css";' +
        'import {InteractiveShell} from "./src/components/InteractiveShell";import "./src/components/CoreWorkbench.css";' +
        'const root=createRoot(document.getElementById("root"));if(location.search.includes("gallery")){' +
        'const unknown=sceneFor("auto",{nekoModel:"neko:gemini-unknown-high"});' +
        'root.render(<main data-unknown={unknown}><SpeakerAvatar speaker="neko:gemini-helium-medium" size={64}/><SpeakerAvatar speaker="neko:gemini-unknown-high" size={64}/><SceneGallery choice="auto" current="helium" choose={()=>{}}/></main>);' +
        '}else if(location.search.includes("scope")){' +
        'const a="src/old.mjs",b="src/new.mjs",body="export const price=42";' +
        'window.desktopAPI={project:async()=>({digest:"v1",rows:[{callId:"first",agentId:"neko:gemini-helium-high",nodeId:"m1",revision:2,outsideCount:4,changes:[' +
        '{path:a,type:"deleted",kind:"operation",renamePeer:b,bytes:0,before:body,value:null,allowed:true},' +
        '{path:b,type:"added",kind:"operation",renamePeer:a,bytes:21,value:body,allowed:true},' +
        '{path:"package-lock.json",type:"modified",kind:"dependency",bytes:4096,before:"v2",value:"x".repeat(4096),allowed:true},' +
        '{path:"original.test.js",type:"modified",bytes:15,allowed:false}]}]})};' +
        'root.render(<main className="core-desk" style={{height:"100vh",width:"100vw",overflow:"auto"}}><ScopeReview id="task" busy={false} submit={v=>window.approved=v}/></main>);' +
        '}else if(location.search.includes("terminal")){' +
        'const original=HTMLCanvasElement.prototype.getContext;HTMLCanvasElement.prototype.getContext=function(k,...rest){if(k==="webgl2"&&!location.search.includes("gpu"))return null;const ctx=original.call(this,k,...rest);if(k==="webgl2"&&ctx)window.liveGL=ctx;return ctx};' +
        'window.desktopAPI={onTerminal(fn){window.emitChunk=fn;return ()=>{}},terminal:async({op,id,slot})=>op==="start"?{id,slot,sessionId:"x",callId:"",cwd:"D:/test",shell:"fixture",seq:0,tail:""}:null};' +
        'root.render(<div style={{display:"flex",height:"700px"}}><InteractiveShell id="task" cwd="D:/test" targets={[]} completed={false}/></div>);' +
        '}else if(location.search.includes("launch")){' +
        'window.desktopAPI={isDesktop:true,members:async({action,task,bindings})=>{if(action==="permit"){window.permitted=task;window.bindings=bindings}},project:async({action,body})=>{if(action==="launch"){window.submitted=body;throw Error("captured")}return {}}};' +
        'const related=["原问题，不自动附带","核对意见 · 另一位",...textAttachments([{name:"memo.txt",text:"本轮附件正文"},{name:"diagram.png",image:"data:image/png,"}])];' +
        'root.render(<NewCommandModal open backendOnline initialWorkspace="D:/sandbox" candidate="本轮结论" related={related} pluginDraft="修复总价" onClose={()=>{}} onTextCreated={()=>{}}/>);' +
        '}else if(location.search.includes("onboarding")){window.desktopAPI={project:async()=>({})};' +
        'window.addEventListener("neko:setup-members",()=>{window.setupRequested=true});' +
        'window.dialogOpen=open=>root.render(<NewCommandModal open={open} backendOnline catalog={DEFAULT_MODEL_CATALOG} initialWorkspace="D:/project" firstMember="codex" onClose={()=>window.dialogOpen(false)} onCreate={()=>{}} onTextCreated={()=>{}}/>);window.dialogOpen(true);' +
        '}else {window.desktopAPI={project:async()=>({})};root.render(<NewCommandModal open backendOnline catalog={DEFAULT_MODEL_CATALOG} initialWorkspace="D:/中文 空格/示例" pluginDraft="' +
        command +
        '" onClose={()=>{}} onCreate={()=>{}} onTextCreated={()=>{}}/>);}',
    },
  })
  const asset = (ext: string) => {
    const file = bundle.outputFiles.find((f) => f.path.endsWith(ext))
    assert(file)
    return file.contents
  }
  function sprite(url: string) {
    if (!/^\/sprites\/[\w.-]+\.(png|webp)$/.test(url)) return
    try {
      return readFileSync(path.join(base, 'public', url))
    } catch {}
  }
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost').pathname
    function send(type: string, body: string | Uint8Array, code = 200) {
      res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' })
      res.end(body)
    }
    const json = (value: unknown, code?: number) => send('application/json', JSON.stringify(value), code)
    if (url === '/')
      return send(
        'text/html; charset=utf-8',
        '<!DOCTYPE html><html lang="zh"><head><link rel="stylesheet" href="/ui.css"></head><body><div id="root"></div><script src="/ui.js"></script></body></html>'
      )
    if (url === '/ui.js') return send('application/javascript', asset('.js'))
    if (url === '/ui.css') return send('text/css', asset('.css'))
    const image = sprite(url)
    if (image) return send(url.endsWith('.webp') ? 'image/webp' : 'image/png', image)
    if (url.endsWith('/registry/cached') || url.endsWith('/registry'))
      return json({ features: { subtasks: true }, agents: registryAgents(req.headers.referer) })
    if (url.endsWith('/memory'))
      return json({
        notes: [{ id: 'note', text: '金额使用分', at: '2026-01-01', source: '手动' }],
        version: 1,
      })
    if (url.endsWith('/memory/search')) return json({ status: 'ready', indexed: 1, matches: [] })
    if (url.endsWith('/context')) return json({ files: [], snippets: [], results: [], total: 0 })
    if (url.endsWith('/tasks') && req.method === 'POST') {
      let s = ''
      for await (const part of req) s += part
      attempts.push(JSON.parse(s))
      // Keep the same unsent draft between cases, with no live task or model.
      return json({ error: '本地验收 · 已捕获请求' }, 409)
    }
    if (url.endsWith('/experience')) return json({ error: '未启用' }, 404)
    if (url.startsWith('/api/') && req.method === 'POST') unexpected.push(url)
    return json([])
  })
  let win: BrowserWindow | undefined
  try {
    await app.whenReady()
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)))
    win = new BrowserWindow({
      show: false,
      useContentSize: true,
      width: 1350,
      height: 900,
      webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: true, sandbox: true },
    })
    const wc = win.webContents
    wc.debugger.attach('1.3')
    const js = (source: string) => wc.executeJavaScript(source)
    wc.on('console-message', (e) => {
      if (e.level === 'error' && !e.message.includes('Failed to load resource'))
        log('console', e.message.slice(0, 300))
    })
    const wait = async (expr: string) => {
      for (let i = 0; i < 220; i++) {
        if (await js(`Boolean(${expr})`)) return
        await pause(45)
      }
      throw Error(`等待超时 ${expr} ${await js('document.body.innerText.slice(-440)')}`)
    }
    const selector = (s: string) => `document.querySelector(${JSON.stringify(s)})`
    async function verifyDialogContrast() {
      try {
        for (const [name, value] of [
          ['prefers-reduced-transparency', 'reduce'],
          ['prefers-contrast', 'more'],
          ['forced-colors', 'active'],
        ]) {
          await wc.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name, value }] })
          await wait(`matchMedia("(${name}: ${value})").matches`)
          assert(
            await js(`['dialog.ns-command-drawer','.orca-modal-head','.orca-modal-foot'].every(s=>{
              const style=getComputedStyle(document.querySelector(s),s.startsWith('dialog')?'::backdrop':null)
              return style.backdropFilter==='none' && style.backgroundColor.startsWith('rgb(')
            })`),
            name
          )
        }
        assert(
          await js(`
            getComputedStyle(document.querySelector('.ns-delivery [aria-pressed=true] strong')).textDecorationLine.includes('underline') &&
            getComputedStyle(document.querySelector('.ns-delivery [aria-pressed=false] strong')).textDecorationLine==='none' &&
            getComputedStyle(document.querySelector('button[type=submit]')).borderBottomStyle==='solid'
          `)
        )
      } finally {
        await wc.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [] })
      }
    }
    async function captureHelium(width: number) {
      // Image decoding and the offscreen compositor finish independently.
      // A capture can still contain the page from before the dialog opened.
      const { cards, portraits } = await js(`(async()=>{
      const avatars=[...document.querySelectorAll('.scene-options [data-option] .chibi-avatar-frame')];
      const images=[...document.querySelectorAll('.scene-samples img'),...avatars.map(el=>el.querySelector('img'))];
      await Promise.all(images.map(img=>img.decode()));
      await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
      const dialog=document.querySelector('.scene-gallery').getBoundingClientRect();
      const cards=[...document.querySelectorAll('.scene-samples figure')].map(el=>el.getBoundingClientRect())
        .filter(r=>r.top>=dialog.top&&r.bottom<=dialog.bottom)
        .map(r=>[r.left/innerWidth,r.top/innerHeight,r.right/innerWidth,(r.top+0.75*r.height)/innerHeight]);
      const portraits=avatars.map(el=>{
        const r=el.getBoundingClientRect();
        return [(r.left+r.width/4)/innerWidth,(r.top+r.height/4)/innerHeight,
          (r.right-r.width/4)/innerWidth,(r.bottom-r.height/4)/innerHeight];
      });
      return {cards,portraits};
    })()`)
      assert.ok(cards.length >= (width === 390 ? 4 : 8), `expected visible gallery cards at ${width}`)
      assert.equal(portraits.length, 7, 'expected seven character options')
      for (let attempt = 0; attempt < 30; attempt++) {
        wc.invalidate()
        await pause(80)
        const frame = await wc.capturePage(undefined, { stayHidden: true })
        if (frame.isEmpty()) continue
        const sample = frame.resize({ width: 270 })
        const { width: w, height: h } = sample.getSize(),
          pixels = sample.toBitmap()
        // Check for mint hair in each visible illustration, excluding captions.
        const painted = cards.every(([left, top, right, bottom]: number[]) => {
          let mint = 0
          for (let y = Math.ceil(top * h); y < bottom * h; y++) {
            for (let x = Math.ceil(left * w); x < right * w; x++) {
              const i = (y * w + x) * 4
              if (pixels[i] > 125 && pixels[i + 1] > 155 && pixels[i + 1] - pixels[i + 2] > 20) mint++
            }
          }
          return mint >= 8
        })
        if (!painted) continue
        // A late atlas can leave a solid dark circle inside a painted ring.
        // Only sample the middle of each avatar, away from the ring and label.
        const { width: fw, height: fh } = frame.getSize(),
          bitmap = frame.toBitmap()
        const ready = portraits.every(([left, top, right, bottom]: number[]) => {
          let lit = 0,
            total = 0
          for (let y = Math.ceil(top * fh); y < bottom * fh; y++) {
            for (let x = Math.ceil(left * fw); x < right * fw; x++) {
              const i = (y * fw + x) * 4
              if (bitmap[i] + bitmap[i + 1] + bitmap[i + 2] > 330) lit++
              total++
            }
          }
          return total > 0 && lit >= total / 10
        })
        if (!ready) continue
        log('RENDER', width, 'Helium visible cards', cards.length)
        log('RENDER', width, 'gallery portraits', portraits.length)
        return frame
      }
      assert.fail(`Missing rendered gallery portraits or Helium illustrations at ${width}`)
    }
    async function key(s: string, keyCode = 'Enter') {
      const locate = selector(s)
      await wait(`${locate} && !${locate}.disabled && ${locate}.getClientRects().length`)
      assert.ok(await js(`(()=>{const el=${locate};el.focus();return document.activeElement===el})()`), s)
      for (const type of ['keyDown', 'keyUp'])
        await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
          type,
          code: keyCode,
          key: keyCode,
          windowsVirtualKeyCode: 13,
          nativeVirtualKeyCode: 13,
          ...(type === 'keyDown' && { text: '\r' }),
        })
      await pause(75)
    }
    async function fill(s: string, value: string | number) {
      const el = selector(s)
      await wait(el)
      await js(
        '(()=>{const el=' +
          el +
          ';Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),"value").set.call(el,' +
          JSON.stringify(value) +
          ');el.dispatchEvent(new Event(el.tagName==="SELECT"?"change":"input",{bubbles:true}))})()'
      )
      await pause(50)
    }
    const click = async (s: string) => {
      const el = selector(s)
      await wait(`${el}&&!${el}.disabled&&${el}.getClientRects().length`)
      await js(`${el}.click()`)
      await pause(80)
    }
    const submit = 'button[type=submit]'
    const type = (i: number) => `.ns-delivery button:nth-child(${i})`
    const mode = (i: number) => `[aria-label="编排方式"] button:nth-child(${i})`
    const team = (i: number) => `.nt-modes button:nth-child(${i})`
    const custom = 'button.ns-custom'
    async function waitForSubmission(index: number, label: string) {
      for (let i = 0; i < 60 && attempts.length === index; i++) await pause(40)
      assert.equal(attempts.length, index + 1, label)
      return attempts[index]
    }
    const issue = async (label: string, check: (draft: TaskDraft) => void) => {
      const index = attempts.length
      assert.equal(await js('document.querySelector("[aria-label=任务需求]").value'), command)
      await key(submit)
      const data = await waitForSubmission(index, label)
      assert.equal(data.command, command)
      if (data.mode === 'single' || data.collaboration || data.planning?.textOnly)
        assert.equal(data.workspacePath, '', '文本任务不可继承刚才的工程目录')
      else assert.match(data.workspacePath, /中文 空格/)
      assert.deepEqual(data.approvalPolicy, {
        plan: label === '单人文本' ? 'auto' : 'required',
        merge: 'required',
      })
      assert.ok(data.budgets.maxCalls > 0 && data.budgets.maxWallMs > 0)
      assert.ok(data.idempotencyKey)
      check(data)
      assert.equal(
        await js(
          'document.documentElement.scrollWidth>innerWidth+2||[...document.querySelectorAll("dialog,form,.nt-team,.core-setup,.ns-delivery,.ns-summary")].some(el=>el.clientWidth>0&&el.scrollWidth>el.clientWidth+3)'
        ),
        false,
        `overflow ${label}`
      )
      log('PASS', await js('innerWidth'), label, data.mode, data.budgets.maxCalls)
    }
    for (const width of [1350, 390]) {
      win.setContentSize(width, width === 390 ? 844 : 900)
      await win.loadURL(`http://127.0.0.1:${tcpPort(server)}/`)
      await wait(
        'document.querySelector(".ns-summary")&&!document.querySelector("button[type=submit]").disabled'
      )
      wc.invalidate()
      await pause(450)
      assert(
        await js(`(()=>{
        const el=document.querySelector('dialog.ns-command-drawer[open]')
        const form=el.querySelector('form')
        const box=el.getBoundingClientRect()
        return Math.abs(box.right-innerWidth)<1 && box.top===0 && Math.abs(box.bottom-innerHeight)<1 &&
          (innerWidth<700 || box.width<=innerWidth*.65) && el.scrollWidth<=el.clientWidth+1 &&
          form.scrollWidth<=form.clientWidth+1 && el.contains(document.activeElement) &&
          !!el.querySelector('fieldset[aria-label=编排方式] button[aria-pressed=true]')?.offsetWidth
      })()`)
      )
      assert.equal(await js('document.querySelectorAll(".ns-delivery button").length'), 2)
      assert.equal(await js('document.querySelector(".ns-delivery button").ariaPressed'), 'true')
      assert.match(await js('document.querySelector(".ns-custom").textContent'), /工程开发.*智能编排.*次/)
      if (process.env.NEKO_UI_LOG)
        writeFileSync(
          path.join(path.dirname(process.env.NEKO_UI_LOG), `form-${width}.png`),
          (await wc.capturePage()).toPNG()
        )
      assert(
        await js(`['.orca-modal-head button[aria-label="关闭"]','.ns-command .library summary'].every(selector=>{
        const box=document.querySelector(selector)?.getBoundingClientRect()
        return box && box.width>=24 && box.height>=24
      })`)
      )
      if (width === 390) await verifyDialogContrast()
      const before = attempts.length
      await key(custom)
      await wait('document.querySelectorAll(".neko-tiers select").length===4')
      assert.equal(await js('document.querySelectorAll(".neko-tiers option").length'), 15)
      assert.equal(
        await js('document.querySelector(".neko-tiers label:last-child select").value'),
        'neko:gemini-helium-low'
      )
      await fill('.neko-tiers label:last-child select', 'neko:gemini-helium-xhigh')
      await key(team(2))
      await fill('[aria-label=正式人数]', 1)
      await fill('[aria-label=同时执行]', 1)
      assert.equal(attempts.length, before)
      await issue('工程智能 · 一人', (d) => {
        assert.equal(d.mode, 'smart')
        assert.equal(d.team.size, 1)
        assert.ok(
          d.planning.engineering &&
            d.planning.generateTests &&
            !d.planning.native &&
            !d.automation.autoDeliver
        )
        assert.ok(d.selection.candidates.includes('neko:gemini-helium-xhigh'))
        assert.equal(d.selection.candidates.length, 6)
      })
      await key('[aria-label=子任务授权] summary')
      await click('[data-peer=local]')
      await click('[aria-label=允许单文件提案]')
      await issue('隔离提案授权', (d) =>
        assert.deepEqual(d.planning.subtasks, { members: ['local'], max: 2, parallel: 1, fileDrafts: true })
      )
      await click('[aria-label=原生工作区]')
      await click('[aria-label=大改动分批审阅]')
      await fill('.neko-tiers input[type=number]', 8)
      await issue('原生分批无残留授权', (d) => {
        assert.ok(d.planning.native && !d.planning.subtasks)
        assert.equal(d.planning.batchReview.paths, 8)
        assert.equal(d.automation.autoDeliver, false)
      })
      await key('[aria-label=工程范围] button:nth-child(2)')
      await issue('零预填探索', (d) => {
        assert.deepEqual(d.planning.exploration, { exclude: [] })
        assert.ok(!d.planning.native && !d.planning.batchReview && !d.planning.subtasks)
      })
      await click('[aria-label=大改动分批审阅]')
      await fill('.neko-tiers input[type=number]', 12)
      await issue('开放检索分批审阅', (d) => {
        assert.ok(d.planning.exploration && !d.planning.native)
        assert.deepEqual(d.planning.batchReview, { paths: 12, kib: 256 })
      })
      await key(mode(2))
      assert.equal(await js('document.querySelectorAll(".core-templates button").length'), 3)
      await fill('[aria-label=交付文件]', 'src/cost.ts')
      for (const [i, strategy] of ['race', 'relay', 'review_loop'].entries()) {
        await key(`.core-templates button:nth-child(${i + 1})`)
        await issue(strategy, (d) => {
          assert.equal(d.mode, 'custom')
          assert.equal(d.project.strategy, strategy)
          assert.deepEqual(d.project.files, ['src/cost.ts'])
          assert.equal(new Set(d.project.members).size, 2)
          assert.equal(d.budgets.maxCalls, i === 2 ? 4 : 2)
          assert.ok(!d.team && !d.automation)
        })
      }
      await key(type(2))
      await issue('单人文本', (d) => {
        assert.equal(d.mode, 'single')
        assert.ok(d.singleAgent && !d.project && !d.planning && !d.automation)
      })
      await key(mode(2))
      assert.ok(
        await js(
          'Array.from(document.querySelectorAll(".core-member .chibi-avatar-frame")).filter(el=>el.offsetWidth===38&&el.offsetHeight===38).length>=2'
        )
      )
      await fill('[aria-label=执行成员]', 'neko:gemini-helium-high')
      assert.equal(
        await js('document.querySelectorAll("[aria-label=独立审查] option[value*=helium]").length'),
        0
      )
      await issue('独立审查', (d) => {
        assert.equal(d.mode, 'custom')
        assert.notEqual(d.collaboration.author, d.collaboration.reviewer)
        assert.ok(!d.project && !d.automation)
      })
      await key(mode(3))
      await key(team(2))
      await fill('[aria-label=正式人数]', 1)
      assert.ok(await js('document.querySelector("button[type=submit]").disabled'))
      await fill('[aria-label=正式人数]', 2)
      await issue('智能文本 · 两人', (d) => {
        assert.equal(d.mode, 'smart')
        assert.equal(d.team.size, 2)
        assert.deepEqual(d.planning, {
          tiered: true,
          textOnly: true,
          files: [],
          references: [],
          test: '',
          proposeFiles: false,
          generateTests: false,
        })
        assert.ok(!d.automation && !d.project && !d.context)
      })
      if (!(await js('document.querySelector("[aria-label=子任务授权]").open')))
        await key('[aria-label=子任务授权] summary')
      await click('[data-peer=local]')
      assert.equal(await js('document.querySelector("[aria-label=允许单文件提案]")'), null)
      await issue('智能文本子任务无文件授权', (d) => {
        assert.ok(
          d.planning.textOnly && d.planning.subtasks && !d.planning.subtasks.fileDrafts && !d.automation
        )
      })
      await key(type(1))
      assert.equal(await js('document.querySelector(".ns-compat")'), null)
      await key(custom)
      await wait('document.querySelector(".nt-team")')
      await key(team(3))
      await issue('文本切回工程 · 指定多人', (d) => {
        assert.equal(d.team.mode, 'fixed')
        assert.ok(d.team.size >= 3 && !d.automation.autoDeliver && !d.planning.native)
      })
      assert.equal(attempts.length, before + 13)
      await win.loadURL(`http://127.0.0.1:${tcpPort(server)}/?launch`)
      await wait('document.querySelectorAll(".ns-transfer input").length===4')
      assert.deepEqual(await js('[...document.querySelectorAll(".ns-transfer input")].map(e=>e.checked)'), [
        true,
        false,
        false,
        true,
      ])
      await click('.ns-transfer > div:nth-of-type(4) input')
      assert.doesNotMatch(
        await js('document.querySelector(".ns-transfer-preview p").textContent'),
        /本轮附件正文/
      )
      await click('.ns-transfer > div:nth-of-type(4) input')
      await key(custom)
      await click('[aria-label=原生工作区]')
      await click('[aria-label=大改动分批审阅]')
      await key('.core-smart-scope:has([aria-label=删除与重命名]) summary')
      await fill('[aria-label=删除与重命名]', '- old.ts')
      await fill('.core-smart-scope input[aria-label^=已有]', 'main.test.mjs')
      await key('.ns-memory summary')
      await click('.ns-note input')
      const hint = await js('document.querySelector(".launch-summary").textContent')
      assert.match(
        hint,
        /原生工作区.*1 项删除或重命名.*手动运行 Node 测试.*写回前审查 Diff.*1 条项目记忆.*最多 \d+ 次.*30 分钟/
      )
      assert.equal(await js(`${selector(submit)}.textContent`), '开始执行')
      if (process.env.NEKO_UI_LOG) {
        await key('.ns-memory summary')
        await key(custom)
        const zoom = wc.getZoomFactor()
        if (width > 1000) wc.setZoomFactor(0.88)
        await js('document.querySelector(".ns-delivery").scrollIntoView({block:"center"})')
        await pause(260)
        writeFileSync(
          path.join(path.dirname(process.env.NEKO_UI_LOG), `consent-${width}.png`),
          (await wc.capturePage()).toPNG()
        )
        wc.setZoomFactor(zoom)
        await key(custom)
      }
      await click('#ns-custom-body > .core-option input')
      assert.equal(await js(`${selector(submit)}.textContent`), '生成计划')
      await click('#ns-custom-body > .core-option input')
      await key(submit)
      await wait('window.submitted')
      const submitted = await js('window.submitted')
      assert.equal(submitted.planning.native, true)
      assert.equal(submitted.planning.test, 'main.test.mjs')
      assert.equal(submitted.planning.fileOps[0].from, 'old.ts')
      assert.equal(submitted.planning.batchReview.paths, 32)
      assert.deepEqual(submitted.memory.ids, ['note'])
      assert.match(submitted.command, /本轮结论[\s\S]*memo.txt[\s\S]*本轮附件正文/)
      assert.doesNotMatch(submitted.command, /原问题|核对意见/)
      assert.ok(hint.includes(`最多 ${submitted.budgets.maxCalls} 次`))
      assert.equal(submitted.budgets.maxWallMs, 1800000)
      assert.deepEqual(submitted.approvalPolicy, { plan: 'required', merge: 'required' })
      assert.equal(attempts.length, before + 13)
      assert.ok(
        await js(
          '[...document.querySelectorAll("form,.launch-summary,.ns-transfer")].every(el=>el.scrollWidth<=el.clientWidth+2)'
        )
      )
      log('PASS', width, 'desktop first plan, opt-out, grant limits, attachment and memory scope')
      await key(type(2))
      if (!(await js(`${selector(custom)}.ariaExpanded==="true"`))) await key(custom)
      await wait('document.body.innerText.includes("Kimi Code 可在会话中使用")')
      assert.equal(
        await js('document.querySelector("[aria-label=执行成员] option[value=kimi-code]")===null'),
        true
      )
      await fill('[aria-label=执行成员]', 'api-unknown')
      await wait('document.querySelector(".launch-summary").textContent.includes("未定价")')
      assert.equal(await js(`${selector(submit)}.textContent`), '预览计划')
      await fill('[aria-label=执行成员]', 'api-quoted')
      await wait('document.querySelector(".launch-summary").textContent.includes("费率样例最多")')
      assert.ok(await js(`${selector(submit)}.disabled`))
      await click('.ns-consent input')
      await fill('[aria-label=费率样例任务预算]', '0.39')
      assert.ok(
        await js(`${selector(submit)}.disabled && !document.querySelector(".ns-consent input").checked`)
      )
      await click('.ns-consent input')
      await key(submit)
      await wait('window.submitted?.singleAgent==="api-quoted"')
      assert.deepEqual(await js('window.submitted'), await js('window.permitted'))
      assert.deepEqual(await js('window.submitted.budgets.maxCost'), { amount: 0.39, currency: 'CNY' })
      assert.equal(attempts.length, before + 13)
      log(
        'PASS',
        width,
        'priced external member, fresh consent on budget change, manual plan for missing rates'
      )
      await fill('[aria-label=执行成员]', 'claude')
      await wait('!document.querySelector(".ns-consent input").checked')
      await click('.ns-consent input')
      await key(submit)
      const granted = await waitForSubmission(before + 13, 'ACP 授权')
      assert.equal(granted.singleAgent, 'claude')
      assert.deepEqual(await js('window.bindings'), ['b'.repeat(64)])
      assert.deepEqual(await js('JSON.parse(JSON.stringify(window.permitted))'), granted)
      assert(!JSON.stringify(granted).includes('b'.repeat(64)))
      log('PASS', width, 'one-use ACP binding travels only with explicit desktop consent')
      await win.loadURL(`http://127.0.0.1:${tcpPort(server)}/?gallery`)
      // Focus the hidden document only after it has committed. Sending this
      // debugger command before the first navigation can stall the renderer.
      await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
      await wait('document.querySelector(".scene-switch")')
      assert.equal(await js('document.querySelector("main").dataset.unknown'), 'gem')
      assert.equal(await js('document.querySelectorAll(".chibi-neko-carbon").length'), 0)
      await wait('document.querySelector(".chibi-neko-helium img")?.naturalWidth>200')
      // A decoded avatar can precede the first frame after navigation. Confirm
      // that a single Enter reaches the actual button, without retrying it.
      await js(
        'document.fonts.ready.then(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done(true)))))'
      )
      await wait('document.hasFocus()')
      await js(
        'window.galleryEnterCount=0;document.querySelector(".scene-switch").addEventListener("keydown",e=>{if(e.isTrusted&&e.key==="Enter")window.galleryEnterCount++})'
      )
      await key('.scene-switch')
      assert.equal(
        await js('window.galleryEnterCount'),
        1,
        `expected one trusted Enter on the gallery button at ${width}`
      )
      await wait('document.querySelector(".scene-gallery")?.open')
      await key('[data-option=helium]')
      await wait(
        'document.querySelectorAll(".scene-samples img").length===8&&[...document.querySelectorAll(".scene-samples img")].every(img=>img.complete&&img.naturalWidth&&img.src.endsWith("/sprites/helium-atlas.webp"))'
      )
      assert.ok(
        await js(
          'document.documentElement.scrollWidth<=innerWidth+2&&document.querySelector(".scene-gallery").scrollWidth<=innerWidth+2'
        )
      )
      assert.equal(
        await js(
          'new Set([...document.querySelectorAll(".scene-samples img")].map(img=>img.style.left+"/"+img.style.top)).size'
        ),
        8
      )
      const gallery = await captureHelium(width)
      if (process.env.NEKO_UI_LOG)
        writeFileSync(
          path.join(path.dirname(process.env.NEKO_UI_LOG), `helium-${width}.png`),
          gallery.toPNG()
        )
      await js('document.querySelector(".scene-samples img").dispatchEvent(new Event("error"))')
      await wait('document.querySelector(".scene-samples [data-missing]")?.dataset.missing==="氦"')
      await key('[data-option=neon]')
      await key('[data-option=helium]')
      await wait('!document.querySelector(".scene-samples [data-missing]")')
      log('PASS', width, 'Helium avatar and all 8 gallery states, fallback and recovery')
      await win.loadURL(`http://127.0.0.1:${tcpPort(server)}/?scope`)
      const choose = (n: number) => `.core-git details:nth-of-type(${n})`
      const scopeSubmit = '.core-git > button:last-child'
      await wait('document.querySelectorAll(".core-git details").length===4')
      assert.equal(await js('!!document.querySelector(".core-git details:last-of-type input")'), false)
      for (const n of [1, 2, 3]) {
        await key(`${choose(n)} summary`)
        await click(`${choose(n)} input`)
        assert.equal(await js(`${selector(scopeSubmit)}.disabled`), true)
        if (n === 1) await wait('document.querySelector(".core-git [role=alert]")')
      }
      await click('.scope-risk input')
      assert.equal(await js(`${selector(scopeSubmit)}.disabled`), false)
      assert.ok(
        await js(
          '[document.documentElement,document.querySelector(".core-desk"),document.querySelector(".core-git")].every(el=>el.scrollWidth<=el.clientWidth+2)'
        )
      )
      await click(`${choose(3)} input`)
      assert.equal(await js(`${selector(scopeSubmit)}.disabled`), true)
      await click(`${choose(3)} input`)
      await click('.scope-risk input')
      await key(scopeSubmit)
      assert.deepEqual(await js('window.approved'), {
        digest: 'v1',
        choices: [
          {
            callId: 'first',
            action: 'accept',
            files: ['src/old.mjs', 'src/new.mjs', 'package-lock.json'],
            confirmRisk: true,
          },
        ],
      })
      log('PASS', width, 'locked test, paired move, explicit supplements, changing selection revokes consent')
    }
    win.setContentSize(960, 620)
    noMembers = true
    const beforeSetup = attempts.length
    await win.loadURL(`http://127.0.0.1:${tcpPort(server)}/?onboarding`)
    await wait('document.querySelector(".launch-summary button")?.innerText.includes("保留草稿")')
    await fill('[aria-label=任务需求]', command)
    assert.equal(await js(`${selector(submit)}.disabled`), true)
    await click('.launch-summary button')
    await wait('window.setupRequested&&!document.querySelector(".orca-modal")')
    noMembers = false
    await js('window.dialogOpen(true)')
    await wait(
      '!document.querySelector("button[type=submit]")?.disabled&&document.querySelector(".launch-summary")?.textContent.includes("直接执行")'
    )
    assert.equal(await js(`${selector('[aria-label=任务需求]')}.value`), command)
    assert.equal(attempts.length, beforeSetup)
    log('PASS 960x620 zero members, setup dispatch, draft retained with Codex, no auto-submit')
    win.setContentSize(1100, 800)
    await win.loadURL(`http://127.0.0.1:${tcpPort(server)}/?terminal`)
    await wait('window.emitChunk && document.body.textContent.includes("fixture")')
    await pause(150)
    const t = Date.now()
    await js(
      'for(let i=0;i<50000;i+=500){const chunk=Array.from({length:500},(_,n)=>"ROW-"+String(n+i).padStart(5,"0")+"-NEKO\\r\\n").join("");window.emitChunk({id:"task",slot:0,sessionId:"x",chunk,seq:i+1})}true'
    )
    await wait('document.querySelector(".xterm-rows")?.textContent.includes("ROW-49999")')
    const elapsed = Date.now() - t
    await js('document.querySelector(".xterm-helper-textarea").focus()')
    for (const type of ['keyDown', 'keyUp'])
      await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
        type,
        code: 'KeyF',
        key: 'f',
        modifiers: 2,
        windowsVirtualKeyCode: 70,
      })
    await wait('document.querySelector("[aria-label=搜索终端]")')
    for (const value of ['ROW-00000', 'ROW-49999']) {
      await fill('[aria-label=搜索终端]', value)
      await wait(
        'document.querySelector(".xterm-rows")?.textContent.includes("' +
          value +
          '")&&document.querySelector(".ct-toolbar [aria-live=polite][aria-atomic=true]")?.textContent.includes("1 / 1")'
      )
    }
    await fill('[aria-label=搜索终端]', 'ROW-50000')
    await wait('document.body.innerText.includes("未找到")')
    log(
      'PASS terminal 50000 lines, WebGL disabled, Ctrl+F, first and last, absent, render ms',
      elapsed,
      'JS heap bytes',
      await js('performance.memory?.usedJSHeapSize')
    )
    await js(
      'window.emitChunk({id:"task",slot:0,sessionId:"x",chunk:"NEWER\\r\\n".repeat(600),seq:51000});true'
    )
    await pause(350)
    await fill('[aria-label=搜索终端]', 'ROW-00000')
    await wait('document.body.innerText.includes("未找到")')
    await fill('[aria-label=搜索终端]', 'ROW-49999')
    await wait(
      'document.querySelector(".ct-toolbar [aria-live=polite][aria-atomic=true]")?.textContent.includes("1 / 1")'
    )
    log('PASS finite scrollback, oldest row evicted, recent row retained')
    await win.loadURL(`http://127.0.0.1:${tcpPort(server)}/?terminal-gpu`)
    await wait('window.emitChunk && document.body.textContent.includes("fixture")')
    await pause(1150)
    if (await js('!!window.liveGL?.getExtension("WEBGL_lose_context")')) {
      await js('window.emitChunk({id:"task",slot:0,sessionId:"x",chunk:"GPU-BEFORE\\r\\n",seq:1});true')
      await pause(300)
      await js('window.liveGL.getExtension("WEBGL_lose_context").loseContext()')
      await wait('window.liveGL.isContextLost()')
      await js('window.emitChunk({id:"task",slot:0,sessionId:"x",chunk:"GPU-AFTER\\r\\n",seq:2});true')
      await wait('document.querySelector(".xterm-rows")?.textContent.includes("GPU-AFTER")')
      await key('[title="Ctrl+F"]')
      await fill('[aria-label=搜索终端]', 'GPU-BEFORE')
      await wait(
        'document.querySelector(".ct-toolbar [aria-live=polite][aria-atomic=true]")?.textContent.includes("1 / 1")'
      )
      log('PASS context loss, fallback and search across WebGL and DOM')
    } else log('SKIP WebGL context unavailable')
    assert.deepEqual(unexpected, [])
    log('PASS all', attempts.length, 'task bodies, no additional POST requests')
    win.destroy()
    server.close()
    app.exit(0)
  } catch (e) {
    log(e instanceof Error ? e.stack : String(e))
    if (win)
      log(
        await win.webContents
          .executeJavaScript(
            'JSON.stringify({tail:document.body.innerText.slice(-660),head:document.querySelector(".xterm-rows")?.textContent.slice(0,65),results:document.querySelector(".ct-toolbar [aria-live=polite][aria-atomic=true]")?.textContent})'
          )
          .catch(() => '')
      )
    app.exit(1)
  }
}
exercise().catch((e) => {
  log(e instanceof Error ? e.stack : String(e))
  app.exit(1)
})
