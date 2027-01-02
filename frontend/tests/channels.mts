const submit = (action: string, text = '', extra = {}) =>
  JSON.stringify({ action, text, to: '', question: '', options: [], ...extra })

import { strict as assert } from 'node:assert'
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
// Launch with a clean Electron runtime after building the frontend.
import { app, BrowserWindow } from 'electron'
import { createRelayServer } from '../../backend/src/server.mts'
import { tcpPort } from '../../backend/src/tcpPort.mts'

const folder = mkdtempSync(path.join(tmpdir(), 'neko-channels-'))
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
const standbys: Array<string> = []
const calls: Array<{ agentId: string; prompt: string; reasoningEffort?: string }> = [],
  finish = new Map()
function lastCall() {
  const row = calls.at(-1)
  assert(row)
  return row
}
function toolName(tool: object) {
  return 'function' in tool && tool.function && typeof tool.function === 'object' && 'name' in tool.function
    ? tool.function.name
    : undefined
}
function phaseTwoReply(
  request: Pick<import('../../backend/src/contracts.mjs').AgentRun, 'prompt' | 'signal' | 'tools'>,
  model: string
) {
  const { tools, prompt, signal } = request
  const success = (summary: string) => ({ status: 'succeeded', summary, usage: { input: 82, output: 32 } })
  if (tools?.some((item) => toolName(item) === 'project_read')) {
    const answer = prompt.includes('export const answer = 42')
    return success(
      JSON.stringify(
        answer
          ? { tool: 'answer', answer: '数字 42 定义在 demo.ts 的第一行，建议为这个常量补单测。' }
          : { tool: 'project_read', path: 'demo.ts', startLine: 1, endLine: 2 }
      )
    )
  }
  if (!tools?.length || !/圆桌第一轮|圆桌第二轮|圆桌纪要/.test(prompt)) return
  if (prompt.includes('中途停止验收'))
    return new Promise<object>((resolve) => {
      const halt = () => resolve(success(submit('done', '迟到发言')))
      if (signal.aborted) halt()
      else signal.addEventListener('abort', halt, { once: true })
    })
  if (prompt.includes('圆桌纪要'))
    return success(
      submit(
        'done',
        JSON.stringify({
          consensus: ['先保证移动端能完成核心审批流程。'],
          differences: ['是否默认展开审批详情。'],
          options: ['以误点率决定是否启用二次确认。'],
        })
      )
    )
  const challenge = prompt.includes('圆桌第二轮')
  const index = model === 'codex' ? 0 : model === 'dsh' ? 1 : 2
  const ideas = challenge
    ? ['窄屏横向滚动会遮挡确认按钮。', '只用颜色区分审批可能引起误判。', '还要让键盘能直接跳回输入区喵～']
    : ['审批入口保留在右上角。', '先统计不同入口的误点率。', '把最重要的选项放在第一屏喵～']
  return success(submit('done', ideas[index]))
}
async function exercise() {
  await app.whenReady()
  const localAgents = [
    'codex',
    'neko:gemini-4-carbon-medium',
    'dsh',
    'claude',
    'neko:gemini-4-carbon-high',
    'neko:claude-sonnet-5-5-medium',
    'neko:claude-opus-5-5-high',
  ].map((agentId, i) => ({
    agentId,
    modelId: agentId.startsWith('neko:')
      ? agentId.slice(5)
      : ['codex-demo', 'gemini-demo', 'deepseek-demo', 'claude-demo'][i],
    health: { status: 'available' },
    capabilities: { tags: ['text'] },
    prepareDirect(scope: string) {
      standbys.push(scope)
      return true
    },
    async run({
      prompt,
      signal,
      onDelta,
      reasoningEffort,
      tools,
    }: import('../../backend/src/contracts.mjs').AgentRun) {
      calls.push({ agentId, prompt, reasoningEffort })
      const phaseReply = phaseTwoReply({ prompt, tools, signal }, agentId)
      if (phaseReply) return phaseReply
      if (tools && prompt.includes('继续讨论')) {
        assert.equal(toolName(tools[0]), 'submit_relay')
        const args =
          agentId === 'codex'
            ? submit('done', '窄屏收起侧栏，保留审批入口。')
            : submit('verified', '已确认窄屏可进入审批。')
        return {
          status: 'succeeded',
          toolCalls: [{ id: 'proof', type: 'function', function: { name: 'submit_relay', arguments: args } }],
          usage: { input: 44, output: 9 },
        }
      }
      function applyPrompt() {
        const summary =
          agentId === 'codex'
            ? prompt.includes('请去掉冗词')
              ? submit('done', '小龙：修订成品')
              : submit('done', '待修正文')
            : prompt.includes('修订成品')
              ? submit('verified', '修改完成')
              : submit('revise', '请去掉冗词')
        return { status: 'succeeded', summary, usage: { input: 45, output: 5 } }
      }
      if (prompt.includes('返工验收')) {
        return applyPrompt()
      }
      if (prompt === '决定测试' || (prompt.includes('决定测试') && !prompt.includes('我的最新决定')))
        return {
          status: 'succeeded',
          summary: submit('ask', '请明确优先级', {
            question: '优先字数还是原文？',
            options: ['保留原文', '优先字数', '改用四字「请重试」'],
          }),
          usage: { input: 27, output: 7 },
        }
      async function applyPrompt2() {
        if (agentId === 'codex') await new Promise((resolve) => finish.set('review', resolve))
        return {
          status: 'succeeded',
          summary:
            agentId === 'codex'
              ? submit('done', '窄屏可用。')
              : submit('verified', '正文只有五个字符，符合上限。'),
          usage: { input: 763, output: 34, cached: 1027, reportedTotal: 797 },
        }
      }
      if (prompt.includes('独立核对测试')) {
        return await applyPrompt2()
      }
      if (prompt.includes('只读接力测试'))
        return {
          status: 'succeeded',
          summary:
            agentId === 'codex'
              ? submit('next', '草稿已好。', { to: 'dsh', question: '检查用词' })
              : submit('done', '核对完成。'),
          usage: { input: 20, output: 5 },
        }
      if (prompt.includes('并行验收')) {
        assert(onDelta)
        onDelta({ type: 'reasoning', textDelta: '不可见推理' })
        onDelta({ type: 'message_delta', textDelta: '正在核对审批入口' })
        await new Promise((resolve) => {
          finish.set(agentId, resolve)
          signal.addEventListener('abort', resolve, { once: true })
        })
      }
      return {
        status: 'succeeded',
        summary:
          [
            '建议在窄屏下收起侧栏，保留右上角的待确认入口。',
            '我会检查侧栏收起后，键盘焦点是否还能回到输入框。',
            '需要保留费用提示。',
            '已确认。',
          ][i] ?? '独立检查完成，窄屏下建议始终保留审批入口。',
        usage: { input: 68, output: 23 },
      }
    },
  }))
  const server = await createRelayServer({
    port: 0,
    projectRoot: process.env.NEKO_UI_PROJECT_ROOT || undefined,
    seedDemo: false,
    env: {},
    dataFile: path.join(folder, 'tasks.json'),
    orchestration: { localAgents, resources: { accounts: [], allowedKinds: ['unknown_quota'] } },
  })
  const origin = `http://127.0.0.1:${tcpPort(server)}`
  const preload = path.join(folder, 'preload.cjs')
  const groupRoot = mkdtempSync(path.join(folder, 'discussion-'))
  writeFileSync(path.join(groupRoot, 'demo.ts'), 'export const answer = 42\n// Local only')
  writeFileSync(path.join(groupRoot, 'other.txt'), 'second')
  writeFileSync(
    preload,
    `let connected = true
require('electron').contextBridge.exposeInMainWorld('desktopAPI', {
  isDesktop: true,
  phone: async ({ action }) => {
    if (action === 'stop') connected = false
    return connected
      ? { cooldown: 0, url: 'https://phone.invalid', devices: [{ rights: { chat: true } }] }
      : { cooldown: 0 }
  },
  maintenance: async () => ({ mode: 'test', version: '1.0.0', candidate: '12.34.56', backups: [] }),
  pickDirectory: async () => ${JSON.stringify(groupRoot)}
})`
  )
  const win = new BrowserWindow({
    show: false,
    width: 1360,
    height: 860,
    useContentSize: true,
    webPreferences: { preload, backgroundThrottling: false, offscreen: process.env.NEKO_UI_INBOX === '1' },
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
    if (output && (!process.env.NEKO_UI_FOCUS || /^v5[12]-/.test(name) || name === 'v5-failure')) {
      const [w, h] = win.getContentSize()
      win.setContentSize(w, h + 1)
      await delay(90)
      win.setContentSize(w, h)
      await js('Promise.all([...document.images].map(i=>i.decode().catch(()=>{}))).then(()=>true)')
      wc.invalidate()
      await delay(250)
      writeFileSync(path.join(path.dirname(output), `${name}.png`), (await wc.capturePage()).toPNG())
    }
  }
  try {
    const start = async () => {
      await win.loadURL(origin)
      await js(`window.q=s=>document.querySelector(s);window.all=s=>Array.from(document.querySelectorAll(s));
        window.clickText=(s,v)=>all(s).find(x=>x.innerText.includes(v)).click();
        window.fill=(s,t)=>{const e=q(s);Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e),'value').set.call(e,t);
        e.dispatchEvent(new Event(e.tagName==='SELECT'?'change':'input',{bubbles:true}))};true`)
      await until("!!q('.n-index .n-primary:enabled')")
    }
    const click = async (selector: string) => {
      await until(`!!q(${JSON.stringify(selector)})`)
      await js(`q(${JSON.stringify(selector)}).click()`)
    }
    const choose = async (s: string, t: string) => {
      if (s === '.n-approval' && !(await js("q('.n-compose-more').open")))
        await click('.n-compose-more summary')
      await until(`all('${s}').some(x=>x.innerText.includes('${t}'))`)
      await js(`clickText('${s}','${t}')`)
    }
    async function checkExperimentalGuides(width: number, height: number) {
      win.setContentSize(width, height)
      await until(
        `matchMedia('(max-width: 750px)').matches === ${width <= 750} && q('.n-index').clientWidth > 0`
      )
      const before = calls.length
      if (!(await js("q('.n-access').open"))) await click('.n-access > summary')
      for (const [name, expected] of [
        ['Kimi', '还需配置 MOONSHOT_API_KEY、KIMI_MODEL、NEKO_KIMI_ENABLED'],
        ['OpenCode', '在接入配置与系统路径中未找到客户端。'],
      ]) {
        await choose('.n-index details summary', name)
        const card = '.n-index details[open].n-guide'
        const button = `${card} button`
        const output = `${card} output`
        await until(`q('${card} summary .n-experimental')?.innerText === '实验性支持'`)
        assert.equal(await js(`q('${button}').ariaLabel`), `检测本机接入（${name}）`)
        assert.equal(
          await js(`document.getElementById(q('${button}').getAttribute('aria-describedby'))?.innerText`),
          '只检查本机配置或客户端路径，不验证账号，也不调用模型。'
        )
        assert.equal(await js(`q('${output}').ariaLive`), 'polite')
        await js(`q('${button}').focus();q('${button}').click()`)
        await until(
          `q('${output}').innerText === ${JSON.stringify(expected)} && q('${button}').ariaDisabled === 'false'`
        )
        assert.ok(await js(`document.activeElement === q('${button}')`))
        await js(`q('${output}').scrollIntoView({block:'nearest'})`)
        assert.ok(
          await js(
            `q('${card}').clientWidth > 0 && q('.n-index .n-scroll').scrollWidth <= q('.n-index .n-scroll').clientWidth + 1`
          )
        )
        await snap(`v6-guide-${name}-${width}`)
        await click(`${card} summary`)
      }
      assert.equal(calls.length, before)
      log(
        `PASS ${width}px experimental onboarding explains local detection, announces missing setup, no model call`
      )
    }
    async function phaseTwo() {
      const count = calls.length
      await js("fill('.n-compose textarea','@小龙 查一下哪里定义了 answer')")
      const toggle = '[aria-label=本次只读项目]'
      await until("!!q('[aria-label=本次只读项目]')")
      assert.equal(await js("q('[aria-label=本次只读项目]').checked"), false)
      await click(toggle)
      await until("q('.n-compose .n-primary').innerText.includes('只读提问')")
      await snap('v58-consent')
      await click('.n-compose .n-primary:enabled')
      await until(
        "!q('.n-busy')&&all('.n-read-log').length===1&&q('.n-log').innerText.includes('常量补单测')"
      )
      assert.equal(calls.length, count + 2)
      assert.ok(!(await js("q('[aria-label=本次只读项目]')?.checked")))
      assert.ok(!(await js("q('.n-read-log').open")))
      await click('.n-read-log summary')
      await until(
        "q('.n-read-log').innerText.includes('demo.ts')&&q('.n-read-log').innerText.includes('1–2')"
      )
      await snap('v58-log')
      await choose('article:has(.n-read-log) .n-links button', '转任务')
      await until(`q('input[aria-label=本地工作区目录]')?.value===${JSON.stringify(groupRoot)}`)
      await until(
        "q('.ns-transfer')?.innerText.includes('demo.ts')&&q('.ns-transfer').innerText.includes('常量补单测')"
      )
      assert.equal(await js("all('.ns-transfer input:checked').length"), 1)
      await js(
        "for(const control of all('.ns-transfer > div input[type=checkbox]:not(:checked)'))control.click();true"
      )
      await until(
        "q('.ns-transfer-preview p').textContent.includes('demo.ts')&&q('.ns-transfer-preview p').textContent.includes('常量补单测')"
      )
      await snap('v58-transfer')
      log(
        'PASS opt-in project search, read ranges, one-use consent, prefilled directory and optional files and conclusion'
      )
      await start()
      await until("!!q('.n-table-start:enabled')")
      await js("fill('.n-compose textarea','中途停止验收')")
      await click('.n-table-start:enabled')
      await until("all('.n-table-person input:checked').length===3")
      await click('.n-table-approve:enabled')
      await until("all('.n-busy').length===3")
      await snap('v58-busy')
      await choose('.n-relay button', '停止圆桌')
      await until("!q('.n-busy')&&q('.n-minutes')?.innerText.includes('已停止')")
      assert.equal(calls.length, count + 5)
      await start()
      await until("!!q('.n-table-start:enabled')")
      assert.equal(calls.length, count + 5)
      log('PASS stopped three blind answers, zero follow-up after restart')
      await js("fill('.n-compose textarea','移动端审批入口应该放在哪里？')")
      await click('.n-table-start:enabled')
      await until("all('.n-table-person input:checked').length===3")
      await snap('v58-round')
      win.setContentSize(390, 760)
      await delay(300)
      await snap('v58-round-mobile')
      assert.ok(await js("q('dialog').scrollWidth<=q('dialog').clientWidth+2"))
      win.setContentSize(1360, 860)
      await delay(240)
      await click('.n-table-approve:enabled')
      await until("!q('.n-busy')&&all('.n-minutes').at(-1)?.innerText.includes('误点率')")
      assert.equal(calls.length, count + 12)
      await snap('v58-minutes')
      win.setContentSize(390, 760)
      await delay(380)
      await snap('v58-minutes-mobile')
      assert.ok(await js("q('.n-log').scrollWidth<=q('.n-log').clientWidth+2"))
      win.setContentSize(1360, 860)
      await delay(300)
      await choose('.n-minutes button', '转任务')
      await until("q('.ns-transfer')?.innerText.includes('误点率')")
      assert.equal(await js("q('.ns-transfer input').checked"), true)
      await snap('v58-minutes-transfer')
      log(
        'PASS two parallel waves, structured minutes, narrow screens and optional minutes as task reference'
      )
    }
    const send = async (t: string, n: number) => {
      await js(`fill('.n-compose textarea','${t}')`)
      await click('.n-compose .n-primary:enabled')
      await until(`all('.n-log article').length===${n}&&!q('.n-busy')`)
    }
    const fit = async (w: number, h: number, name: string) => {
      win.setContentSize(w, h)
      await delay(350)
      await snap(`v5-${name}`)
      assert.deepEqual(
        await js(
          "all('body,.n-app,.n-compose,.n-log,.ns5-sheet').filter(x=>x.scrollWidth>x.clientWidth+1).map(x=>x.className)"
        ),
        []
      )
    }
    await start()
    async function checkInbox() {
      for (const name of ['排练厅预约', '水族馆读数', '星港票务', '周五圆桌']) {
        await click('.n-index [aria-label=发起群聊]')
        await until("all('.n-select').length===4")
        await js(`fill('dialog input',${JSON.stringify(name)})`)
        for (const person of ['猫猫', '小克', '小龙']) await choose('.n-select button.n-fill', person)
        await click('.n-actions button')
        await until(
          `!q('dialog[open]') && q('.n-index-row .n-entry[aria-current=true] b')?.innerText===${JSON.stringify(name)}`
        )
      }
      await js(
        "q('.n-index-row:last-child .n-entry').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:innerWidth-1,clientY:innerHeight-1}))"
      )
      await until("!!q('.n-context')")
      assert.ok(
        await js(
          "q('.n-context').getBoundingClientRect().right<=innerWidth && q('.n-context').getBoundingClientRect().bottom<=innerHeight && q('.n-entry[aria-current=true] b').innerText==='周五圆桌'"
        )
      )
      await js("document.body.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}))")
      await until("!q('.n-context')")
      await until("!!q('.n-index-row .n-entry[aria-current=true]')")
      const selected = '.n-index-row .n-entry[aria-current=true]'
      const title = await js("q('.n-index-row .n-entry[aria-current=true] b').innerText")
      const present = `all('.n-index-row b').some(x=>x.innerText===${JSON.stringify(title)})`
      await js(
        `q('${selected}').dispatchEvent(new KeyboardEvent('keydown',{bubbles:true,key:'F10',shiftKey:true}))`
      )
      await until("document.activeElement.getAttribute('role')==='menuitem'")
      await js(
        "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))"
      )
      await until(`!q('.n-context') && q('${selected}')===document.activeElement`)
      await js(
        `q('${selected}').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:150,clientY:176}))`
      )
      await until("!!q('.n-context .n-delete')")
      if (output) {
        wc.invalidate()
        await delay(450)
        writeFileSync(
          path.join(path.dirname(output), 'chat-menu.png'),
          (await wc.capturePage({ x: 0, y: 0, width: 312, height: 415 })).toPNG()
        )
      }
      await click('.n-context .n-delete')
      await choose('.neko-bin button', '取消')
      await until(present)
      await click('.n-index-row:has(.n-entry[aria-current=true]) .n-more')
      await click('.n-context .n-delete')
      await click('.neko-bin .bin-confirm')
      await until(`!q('.neko-bin') && !${present}`)
      await start()
      await until("!!q('[aria-label=打开回收站]')")
      assert.equal(await js(present), false)
      await click('[aria-label=打开回收站]')
      await choose('.neko-bin button', '恢复')
      await until(present)
      log('PASS conversation menu, keyboard, cancel, reload and recovery')

      await choose('.n-rail button', '工友')
      await until("!!q('.n-access') && !q('.n-access').open")
      await click('.n-access > summary')
      wc.invalidate()
      await delay(500)
      if (output)
        writeFileSync(
          path.join(path.dirname(output), 'connections.png'),
          (await wc.capturePage({ x: 0, y: 0, width: 312, height: 695 })).toPNG()
        )
      await checkExperimentalGuides(1360, 860)
      win.setContentSize(390, 750)
      await choose('.n-rail button', '工友')
      await checkExperimentalGuides(390, 750)
      await choose('.n-rail button', '消息')
      await delay(400)
      await click('.n-index-row .n-more')
      await until("!!q('.n-context .n-delete')")
      wc.invalidate()
      await delay(500)
      if (output)
        writeFileSync(path.join(path.dirname(output), 'chat-mobile.png'), (await wc.capturePage()).toPNG())
      assert.ok(
        await js(
          "q('.n-context').getBoundingClientRect().right<=innerWidth && q('.n-index .n-scroll').scrollWidth <= q('.n-index .n-scroll').clientWidth+1"
        )
      )
      assert.equal(calls.length, 0)
      log('PASS responsive inbox actions with no invocation')
    }
    if (process.env.NEKO_UI_INBOX === '1') {
      await checkInbox()
      return
    }
    // Wait for initial data and passive effects to settle before sending a single shortcut.
    await until("!!q('.n-search input') && !q('dialog[open],[role=dialog]')")
    await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))')
    await js("window.dispatchEvent(new KeyboardEvent('keydown',{key:'k',ctrlKey:true}))")
    await until("document.activeElement===q('.n-search input')")
    await choose('.n-rail button', '任务')
    await click('.n-index [aria-label=新建任务]')
    await until("!!q('dialog.ns5-sheet input')")
    await click('dialog.ns5-sheet [aria-label=关闭]')
    await click('.n-rail .n-bottom')
    await until("!!q('.n-app .n-project-index .sidebar-brand button') && !q('.orca-ide')")
    await choose('.sidebar-brand button', '新建')
    await until("all('.n-select').length===4")
    assert.equal(await js("all('.n-select').length"), 4)
    await js("fill('dialog input','云汐音乐 · 窄屏体验')")
    assert.ok(await js("q('dialog input[aria-label=默认带群历史]').checked"))
    await choose('.n-select button.n-fill', '猫猫')
    await click('[aria-label="设置小克"]')
    assert.equal(await js("q('.n-settings select').value"), 'Antigravity')
    assert.equal(await js("q('.n-settings select').options.length"), 2)
    assert.equal(await js("q('.n-select .n-experimental')"), null)
    await js("fill('.n-settings select','Claude Code')")
    await until("q('.n-select .n-experimental')?.innerText==='实验性支持'")
    assert.ok(await js("q('.n-settings select').selectedOptions[0].innerText.includes('实验性支持')"))
    await fit(390, 740, 'experimental')
    assert.ok(
      await js(
        "Math.abs(q('.ns5-sheet').getBoundingClientRect().bottom - q('.n-actions').getBoundingClientRect().bottom) <= 2"
      ),
      'no form content can scroll under the bottom edge of the action bar'
    )
    win.setContentSize(1360, 860)
    await js("fill('.n-settings select','Antigravity')")
    await until("!q('.n-select .n-experimental')")
    await js("fill('.n-settings label:nth-child(2) select','claude-opus-5-5')")
    await snap('v5-create')
    await wc.executeJavaScript("q('.n-settings label:nth-child(2) select').showPicker()", true)
    wc.invalidate()
    await delay(400)
    log(`Picker open ${await js("q('.n-settings label:nth-child(2) select').matches(':open')")}`)
    assert.equal(await js("getComputedStyle(q('.n-settings select')).appearance"), 'base-select')
    if (output)
      writeFileSync(path.join(path.dirname(output), 'v5-options.png'), (await wc.capturePage()).toPNG())
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
    await delay(200)
    await fit(390, 740, 'invite-small')
    win.setContentSize(1360, 860)
    await delay(260)
    await click('.n-actions button')
    await until("!!q('.n-compose textarea')")
    assert.equal(calls.length, 0)
    await click('.n-top button:last-child')
    await until("q('dialog')?.innerText.includes('尚未关联任务')")
    assert.equal(await js("!!q('.n-app')"), true)
    await choose('dialog button', '绑定只读目录')
    await until("q('.n-tree button[title=\"demo.ts\"]')&&!!q('.n-code .tok-2')")
    await js("fill('.n-file-filter input','demo')")
    await until("all('.n-tree button').length===1&&all('.n-line').length===2")
    await snap('v52-bound')
    await fit(390, 740, 'bound-mobile')
    assert.equal(await js("q('.n-workbench').scrollWidth<=q('.n-workbench').clientWidth+1"), true)
    win.setContentSize(1360, 860)
    await delay(200)
    await click('.n-workbench [aria-label=关闭工作区]')
    assert.equal(calls.length, 0)
    log('PASS task-free read-only project binding, filtering, numbered code and highlighting')
    const originalId = (await (await fetch(`${origin}/api/orchestration/preferences`)).json()).values[
      'neko:last-channel'
    ]
    assert.ok(originalId)
    await js(
      `localStorage.setItem('neko:channel-draft:'+JSON.stringify([${JSON.stringify(originalId)}, '']),JSON.stringify({text:'迁移测试'})); localStorage.setItem('neko:last-channel','stale')`
    )
    await start()
    await until(
      "q('.n-compose textarea')?.value==='迁移测试'&&!localStorage.getItem('neko:last-channel')&&!Object.keys(localStorage).some(k=>k.startsWith('neko:channel-draft:'))"
    )
    await js("fill('.n-compose textarea','不应丢失的本地草稿')")
    await delay(120)
    await start()
    await until("q('.n-compose textarea')?.value==='不应丢失的本地草稿'")
    await until("q('.n-modes [title^=只记]')?.getAttribute('aria-pressed')==='true'")
    await send('保留原来的角色立绘。', 1)
    await choose('.n-modes button', '讨论')
    await click('.n-side .n-add')
    for (const id of ['小龙', '大肥鱼']) {
      await click(`[aria-label="设置${id}"]`)
      assert.ok((await js("all('.n-level button').length")) >= 3)
      await js("all('.n-level button').at(-1).click()")
    }
    await click('.n-actions button')
    await until("!q('dialog.ns5-sheet')&&all('.n-side .n-entry').length===4")
    await js(
      "(()=>{const e=q('.n-compose textarea'),v='登录报错请 @ 帮忙看下';Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e),'value').set.call(e,v);const at=v.indexOf('@')+1;e.setSelectionRange(at,at);e.dispatchEvent(new Event('input',{bubbles:true}));return true})()"
    )
    await until("!!q('.n-picker')")
    await choose('.n-picker button', '小龙')
    await until("q('.n-compose textarea').value==='登录报错请 @小龙 帮忙看下'")
    if (process.env.NEKO_UI_PHASE_TWO === '1') {
      await phaseTwo()
      return
    }
    await js("fill('.n-compose textarea','@')")
    await until("!!q('.n-picker')")
    await js(
      "for(const key of ['ArrowDown','ArrowUp','Enter'])q('.n-compose textarea').dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true}));true"
    )
    await until("q('.n-tools button')?.innerText.includes('猫猫')")
    assert.equal(calls.length, 0)
    assert.ok(await js("q('.n-extra-tools label input').checked"))
    await click('.n-extra-tools label input')
    await until("!q('.n-extra-tools label input').checked")
    await send('小窗口下怎么安排审批入口？', 3)
    await until("q('.n-tools button').innerText.includes('猫猫')")
    assert.equal(await js("!!q('[aria-label=取消点名]')"), false)
    await choose('.n-links button', '交接')
    await choose('.n-picker button', '小克')
    await send('请结合建议检查键盘操作。', 5)
    await until("q('.n-tools button').innerText.includes('小克')")
    assert.equal(calls.length, 2)
    assert.equal(calls[1].agentId, 'neko:claude-opus-5-5-high')
    assert.match(calls[1].prompt, /键盘操作/)
    assert.doesNotMatch(calls[1].prompt, /保留原来/)
    await start()
    await until("all('.n-log article').length===5")
    await fit(1360, 860, 'desktop')
    await fit(960, 620, 'small')
    await fit(390, 750, 'mobile')
    win.setContentSize(1360, 860)
    await delay(320)
    await choose('.n-rail button', '工友')
    await until("!!q('.n-index .n-driver .n-experimental')")
    assert.deepEqual(
      await js(
        "all('.n-driver').filter(row=>row.querySelector('.n-experimental')).map(row=>row.firstChild.textContent)"
      ),
      ['Claude Code']
    )
    await snap('v6-experimental-directory')
    await checkExperimentalGuides(390, 750)
    await checkExperimentalGuides(1360, 860)
    log(
      'PASS experimental onboarding and per-route badge, without marking the other route for the same member'
    )
    await choose('.n-index .n-entry', '小克')
    await until("!!q('.n-compose textarea')&&all('.n-log article').length===0")
    await js("fill('.n-compose textarea','准备私聊不应发送正文')")
    await js("fill('.n-compose textarea','准备私聊不应发送正文呀')")
    for (let n = 0; n < 30 && !standbys.length; n++) await delay(100)
    assert.equal(standbys.length, 1)
    assert.equal(JSON.parse(standbys[0]).length, 3)
    assert.ok(!standbys[0].includes('准备私聊'))
    assert.equal(calls.length, 2)
    await js("fill('.n-compose textarea','')")
    log('PASS inline mention insertion and single scoped standby without sending a draft')
    await send('请说说你的意见。', 2)
    assert.equal(calls[2].agentId, 'neko:claude-sonnet-5-5-medium')
    assert.doesNotMatch(calls[2].prompt, /键盘操作/)
    await choose('.n-index .n-entry', '云汐音乐')
    await until("all('.n-log article').length===5")
    await js("all('.n-links').at(-1).querySelector('button:last-of-type').click()")
    await until("q('form')?.innerText.includes('小克 · Antigravity')")
    await until("q('textarea[aria-label=任务需求]')?.value==='请结合建议检查键盘操作。'")
    assert.equal(await js("q('.ns-transfer input').checked"), true)
    assert.equal(await js("all('.ns-transfer input:checked').length"), 1)
    await until("q('.ns-transfer-preview p').textContent.includes('独立检查完成')")
    assert.equal(await js("q('textarea[aria-label=任务需求]').value"), '请结合建议检查键盘操作。')
    await click('.ns-transfer-preview summary')
    await snap('v5-references')
    await click('.ns-transfer input')
    await until("!q('.ns-transfer-preview p').textContent.includes('独立检查完成')")
    log('PASS original question and preselected, removable answer with preview')
    await start()
    await until("all('.n-log article').length===5")
    await choose('.n-links button', '转任务')
    await until("q('textarea[aria-label=任务需求]')?.value.includes('角色立绘')")
    await snap('v5-plan')
    await fit(960, 620, 'plan-short')
    win.setContentSize(1360, 860)
    await delay(250)
    const project = mkdtempSync(path.join(folder, 'example-'))
    await choose('form button', '预览计划')
    await until("!!q('.n-workbench .pinned-approval .core-primary')&&!!q('.n-app')&&!q('.orca-ide')")
    await snap('v61-inline-task')
    await click('.n-workbench [aria-label=关闭工作区]')
    await click('.n-bottom')
    await until("!!q('.pinned-approval .core-primary')")
    await fit(960, 620, 'approval-short')
    assert.equal(
      await js("q('.pinned-approval .core-primary').getBoundingClientRect().bottom<=innerHeight"),
      true
    )
    assert.equal(await js("all('.crew-tab').length"), 1)
    await click('.approval-size')
    await until("!q('.pinned-approval .core-primary').offsetWidth")
    await click('.approval-size')
    await until("q('.pinned-approval .core-primary').offsetWidth>0")
    await until("q('.approval-routes').innerText.includes('猫猫 · Antigravity · 碳猫猫 · 中')")
    assert.equal(await js("q('.approval-routes').innerText.includes('最多')"), true)
    win.setContentSize(1360, 860)
    await delay(250)
    await choose('.n-workbench .n-desk-tools button', '项目咨询')
    await until(
      "q('.n-app[data-projects=true] .n-top')?.innerText.includes('云汐音乐')&&all('.n-log article').length===5"
    )
    assert.equal(await js("!!q('.n-app[data-projects=true] .n-compose textarea')"), true)
    await js("fill('.n-app[data-projects=true] .n-compose textarea','工作台和会话共用的草稿')")
    // The titlebar must keep a route back even with a connected phone and a pending update.
    await until("!!q('.ph-disconnect')&&!!q('.mt-launch.ready')")
    for (const connected of [true, false]) {
      if (!connected) {
        win.setContentSize(320, 790)
        await until('innerWidth===320')
        const point = await js(`(() => {
          const r=q('.ph-disconnect').getBoundingClientRect()
          return {x:Math.floor(r.left+r.width/2),y:Math.floor(r.top+r.height/2)}
        })()`)
        for (const type of ['mouseDown', 'mouseUp'] as const)
          wc.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 })
        await until("!q('.ph-disconnect')")
      }
      for (const width of [320, 380, 381, 390, 460, 461, 480, 560, 561, 660, 661, 720, 721, 960]) {
        win.setContentSize(width, 790)
        await until(`innerWidth===${width}`)
        assert.equal(await js("all('.desktop-titlebar button').length"), connected ? 4 : 3)
        const faults = await js(`(() => {
          const bar=q('.desktop-titlebar')
          const limit=bar.getBoundingClientRect().right-parseFloat(getComputedStyle(bar).paddingRight)
          let edge=0
          return all('.desktop-titlebar button').filter(btn=>{
            const r=btn.getBoundingClientRect()
            const overlap=r.left<edge
            edge=r.right
            return overlap||r.right>limit+1||r.width<24||r.height<24||
              ![.12,.5,.88].every(x=>btn.contains(document.elementFromPoint(r.left+r.width*x,r.top+r.height/2)))
          }).map(btn=>btn.className)
        })()`)
        assert.deepEqual(faults, [], `titlebar width ${width}, connected ${connected}, covered ${faults}`)
      }
    }
    win.setContentSize(390, 790)
    await until('innerWidth===390')
    await js("q('.crew-tab').focus()")
    assert.equal(await js("document.activeElement.getAttribute('aria-label')"), '回到会话')
    wc.debugger.attach('1.3')
    try {
      for (const type of ['keyDown', 'keyUp']) {
        await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
          type,
          code: 'Enter',
          key: 'Enter',
          windowsVirtualKeyCode: 13,
          text: type === 'keyDown' ? '\r' : '',
        })
      }
    } finally {
      wc.debugger.detach()
    }
    await until("!!q('.n-app .n-compose textarea')")
    log('PASS titlebar hit targets, disconnect and keyboard return with draft')
    win.setContentSize(1360, 860)
    await until('innerWidth===1360')
    await until("q('.n-app .n-compose textarea')?.value==='工作台和会话共用的草稿'")
    await js("fill('.n-compose textarea','')")
    log('PASS task consultation reuses linked channel, history and unsent draft without a model call')
    await until("!!q('.n-job')")
    await choose('.n-links button', '转任务')
    await until("q('textarea[aria-label=任务需求]')?.value.includes('角色立绘')")
    await js(`fill('form .ns-location input',${JSON.stringify(project)})`)
    await until("!!all('form button').find(x=>x.innerText.includes('预览计划')&&!x.disabled)")
    await choose('form button', '预览计划')
    await until("!!q('.n-app')&&!!q('.n-workbench .core-desk')&&!q('.orca-ide')")
    await click('.n-workbench [aria-label=关闭工作区]')
    await until("!!q('.n-job')")
    assert.equal(await js("all('.n-index .n-entry').length"), 2)
    assert.equal(calls.length, 3)
    await snap('v5-linked')
    await click('.n-job button[aria-expanded=false]')
    await until("!!q('.n-inline-progress .core-desk')&&!q('.n-workbench')&&!q('.orca-ide')")
    await snap('v52-inline-task')
    await click('.n-job button[aria-expanded=true]')
    await until("!q('.n-inline-progress')")
    log('PASS live inline task card toggles in conversation without opening the workspace')
    await js("fill('.n-compose textarea','跨页面未发送草稿')")
    await click('.n-side .n-grid button')
    await until("!!q('.n-workbench .n-desk-panel')&&!!q('.n-app')")
    await until("q('.n-desk-tools [aria-pressed=true]').innerText==='Diff'")
    await click('.n-workbench [aria-label=关闭工作区]')
    await until("!!q('.n-job')")
    await until("q('.n-compose textarea')?.value==='跨页面未发送草稿'")
    await js("fill('.n-search input','检查键盘')")
    await until("!!q('.n-index .n-sub')")
    await click('.n-index .n-sub + button')
    await until("!!q('article[data-hit=true]')")
    await choose('.n-links button', '开话题')
    await until("!!q('.n-thread')")
    await choose('.n-modes button', '备忘')
    await send('只记录在这个话题内', 1)
    await choose('.n-thread button', '返回')
    await until("all('.n-log article').length===5")
    assert.equal(calls.length, 3)
    await js("fill('.n-compose textarea','@小克 请判断')")
    if (!(await js("q('.n-compose-more').open"))) await click('.n-compose-more summary')
    await until("q('.n-tools')?.innerText.includes('固定收件人')")
    await choose('.n-tools button', '固定收件人')
    await start()
    await until("q('.n-compose textarea')?.value.includes('请判断')&&!q('.n-compose .n-primary').disabled")
    assert.ok(!(await js("q('.n-tools')?.innerText.includes('确认配置')")))
    assert.equal(calls.length, 3)
    await click('.n-compose-more summary')
    await click('[aria-label=取消点名]')
    await until("q('.n-tools button').innerText.includes('小克')&&!q('[aria-label=取消点名]')")
    await js("fill('.n-compose textarea','并行验收 A')")
    await js(
      "q('.n-compose textarea').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));true"
    )
    await until("!!q('.n-stream')")
    assert.equal(lastCall().agentId, 'neko:claude-opus-5-5-high')
    log('PASS Enter without mention follows last conversation partner and memo sends never invoke agents')
    await click('.n-tools button')
    await choose('.n-picker button', '猫猫')
    await js("fill('.n-compose textarea','并行验收 B')")
    await click('.n-compose .n-primary:enabled')
    await until("all('.n-stream').length===2")
    assert.equal(await js("q('.n-log').innerText.includes('不可见推理')"), false)
    await until("q('.n-last').innerText.includes('4 次')&&q('.n-last').innerText.includes('2 进行中')")
    await until("q('.n-side').innerText.includes('4 次 · 2 进行中')")
    await until("parseInt(q('.n-busy .n-live-time')?.textContent,10)>=1")
    await snap('v5-parallel')
    await click('.n-busy button')
    await until("all('.n-busy').length===1")
    for (const release of finish.values()) release()
    await until("!q('.n-busy')&&q('.n-log').innerText.includes('已停止等待')")
    assert.equal(calls.length, 5)
    await choose('.n-tools button', '咨询')
    await until("all('.n-receipt').length===4")
    assert.equal(await js("q('dialog').innerText.includes('neko:claude')"), false)
    await snap('v5-costs')
    await click('dialog.ns5-sheet [aria-label=关闭]')
    await click('.n-tools button')
    await choose('.n-picker button', '小龙')
    await js("fill('.n-compose textarea','只读接力测试')")
    await choose('.n-approval', '请求批准')
    await choose('label.n-route', '大肥鱼')
    await js("fill('.n-route select','2')")
    await snap('v5-approval')
    await choose('dialog button', '帮我批准')
    await choose('.n-compose .n-primary:enabled', '开始接力')
    await until("q('.n-log').innerText.includes('2/2 次')&&!q('.n-busy')")
    await until("q('.n-approval').innerText==='请求批准'")
    assert.deepEqual(
      calls.slice(5).map((c) => c.agentId),
      ['codex', 'dsh']
    )
    await snap('v5-done')
    log('PASS scoped automatic relay and approval reset')
    await until("q('.n-log').innerText.includes('尚未独立核对')")
    await click('.n-tools button')
    await choose('.n-picker button', '小龙')
    await js("fill('.n-compose textarea','独立核对测试')")
    await choose('.n-approval', '请求批准')
    await choose('label.n-route', '大肥鱼')
    await js("fill('.n-route select','2');fill('.n-criteria select','dsh');fill('.n-criteria input','10')")
    const checkFields = async () =>
      assert.equal(
        await js(
          "all('label.n-criteria').length===3&&all('label.n-criteria').every(x=>x.clientWidth>230&&x.clientHeight>=28&&x.scrollWidth<=x.clientWidth+1&&x.scrollHeight<=x.clientHeight+1)"
        ),
        true
      )
    await checkFields()
    await js("q('.n-criteria select').scrollIntoView({block:'center'})")
    await snap('v5-review')
    await fit(390, 740, 'review-small')
    assert.equal(
      await js(
        "q('select[aria-label=正文格式]').getBoundingClientRect().bottom<=q('.n-authorize').getBoundingClientRect().top"
      ),
      true
    )
    await checkFields()
    assert.equal(
      await js(
        "q('.n-authorize button').getBoundingClientRect().bottom<=q('dialog').getBoundingClientRect().bottom"
      ),
      true
    )
    await fit(960, 620, 'review-short')
    assert.equal(
      await js(
        "q('.n-criteria input').getBoundingClientRect().bottom<=q('.n-authorize').getBoundingClientRect().top"
      ),
      true
    )
    assert.equal(
      await js(
        "q('.n-authorize button').getBoundingClientRect().bottom<=q('dialog').getBoundingClientRect().bottom"
      ),
      true
    )
    win.setContentSize(1360, 860)
    await delay(300)
    await choose('dialog button', '帮我批准')
    await choose('.n-compose .n-primary:enabled', '开始接力')
    await until("q('.n-approval')?.disabled&&q('.n-relay')?.innerText.includes('1/2')")
    await choose('.n-index .n-entry', '小克')
    await until("!q('.n-relay')&&q('.n-index').innerText.includes('代批中')")
    await choose('.n-index .n-entry', '云汐音乐')
    await until("q('.n-relay')?.innerText.includes('核对人 大肥鱼')")
    await click('.n-origin')
    await until("document.activeElement?.innerText.includes('独立核对测试')")
    await fit(960, 620, 'relay')
    await fit(390, 740, 'relay-mobile')
    win.setContentSize(1360, 860)
    await delay(300)
    finish.get('review')()
    await until("q('.n-log').innerText.includes('独立核对人认可候选')&&!q('.n-relay')")
    assert.deepEqual(
      calls.slice(7).map((c) => c.agentId),
      ['codex', 'dsh']
    )
    assert.doesNotMatch(lastCall().prompt, /检查键盘操作|只读接力测试/)
    if (!(await js("q('.n-compose-more').open"))) await click('.n-compose-more summary')
    await until("!q('.n-approval').disabled&&q('.n-approval').innerText==='请求批准'")
    await js("all('.n-quote').at(-1).click()")
    await until("document.activeElement?.innerText.includes('窄屏可用。')")
    await snap('v5-reviewed')
    await until("document.activeElement?.tagName==='ARTICLE'")
    await choose('.n-tools button', '咨询')
    await until(
      "q('dialog').innerText.includes('缓存读取大于输入')&&q('dialog').innerText.includes('客户端总量 797')"
    )
    await until("q('dialog').innerText.includes('2 笔统计口径待核对')")
    await snap('v5-accounting')
    await click('dialog.ns5-sheet [aria-label=关闭]')
    log('PASS navigation, limits, independent check, candidate link and cache discrepancy')
    await choose('.n-rail button', '任务')
    await js("fill('.n-status','completed')")
    await until("q('.n-index').innerText.includes('没有匹配的任务')")
    await choose('.n-rail button', '消息')
    await choose('.n-index .n-entry', '小克')
    await until("!q('.n-job')&&q('.n-top').innerText.includes('私聊')")
    await click('.n-top button:last-child')
    await until("!!q('.n-projects summary')")
    await click('.n-projects summary')
    await click('.n-projects button')
    await until("!!q('input[aria-label=本地工作区目录]')")
    await until(`q('input[aria-label=本地工作区目录]').value===${JSON.stringify(project)}`)
    assert.equal(await js("q('form').innerText.includes('保留原来的角色立绘')"), false)
    assert.equal(calls.length, 9)
    await start()
    await choose('.n-index .n-entry', '云汐音乐')
    await click('.n-rail [aria-label=扩展中心]')
    await until("q('dialog.ext-dialog[open]')?.getBoundingClientRect().width>300")
    await snap('v5-front-extensions')
    await click('.ext-dialog [aria-label=关闭扩展中心]')
    const begin = async (goal: string, repair = false) => {
      if (!(await js("q('.n-compose-more').open"))) await click('.n-compose-more summary')
      await click('.n-tools button')
      await choose('.n-picker button', '小龙')
      await js(`fill('.n-compose textarea','${goal}')`)
      await choose('.n-approval', '请求批准')
      await choose('label.n-route', '大肥鱼')
      if (repair) {
        await js(
          "fill('.n-route select','4');fill('.n-criteria select','dsh');fill('select[aria-label=自动返工]','1')"
        )
        await snap('v5-repair-settings')
      }
      await choose('dialog button', '帮我批准')
      await choose('.n-compose .n-primary:enabled', '开始接力')
    }
    await begin('返工验收', true)
    await until("all('.n-round-cost').at(-1)?.innerText.includes('返工 1 次')")
    assert.match(await js("all('.n-round-cost').at(-1).innerText"), /200 Token/)
    assert.deepEqual(
      calls.slice(9).map((c) => c.agentId),
      ['codex', 'dsh', 'codex', 'dsh']
    )
    assert.doesNotMatch(calls[12].prompt, /请去掉冗词|待修正文/)
    assert.doesNotMatch(calls[12].prompt, /小龙：修订成品/)
    assert.match(await js("all('.n-source .n-stream').at(-1)?.textContent||''"), /小龙：修订成品/)
    assert.match(await js("all('.n-outcome').at(-1).innerText"), /正文 4 字符/)
    assert.equal(await js("all('.n-delivery').at(-1).lastChild.textContent"), '修订成品')
    assert.equal(
      await js("all('.n-outcome').every(x=>x.parentElement.scrollWidth<=x.parentElement.clientWidth+1)"),
      true
    )
    await snap('v5-repaired')
    await js("all('.n-round-cost').at(-1).click()")
    await until("all('dialog .n-receipt').length===4")
    await snap('v5-round-ledger')
    await click('dialog.ns5-sheet [aria-label=关闭]')
    await js("all('.n-links').at(-1).lastElementChild.click()")
    await until("q('form')?.innerText.includes('附带独立核对意见')")
    await snap('v5-repair-transfer')
    await start()
    await choose('.n-index .n-entry', '云汐音乐')
    await begin('决定测试')
    await choose('.n-outcome button', '答复并继续')
    assert.match(await js("q('dialog.ns5-sheet').innerText"), /「请重试」共 3 字符/)
    await choose('dialog.ns5-sheet button', '优先字数')
    await snap('v5-decision')
    await choose('dialog.ns5-sheet button', '放入输入框')
    await until(
      "q('.n-compose textarea').value.includes('优先字数')&&q('.n-approval').innerText==='请求批准'"
    )
    assert.equal(calls.length, 14)
    await click('.n-compose .n-primary:enabled')
    await until("q('.n-log').innerText.includes('已答复 · 查看后续')&&!q('.n-busy')")
    assert.equal(calls.length, 15)
    await until("all('.n-round-cost').at(-1)?.innerText.includes('125 Token')")
    await js("all('.n-round-cost').at(-1).click()")
    await until("all('dialog .n-receipt').length===2")
    await snap('v5-resume-ledger')
    await click('dialog.ns5-sheet [aria-label=关闭]')
    await start()
    await choose('.n-index .n-entry', '云汐音乐')
    await until("q('.n-log')?.innerText.includes('已答复 · 查看后续')")
    await begin('决定测试')
    await choose('.n-outcome button', '结束并留档')
    await until("q('.n-log').innerText.includes('已结束并留档')")
    log(
      'PASS review, repair, independent recheck, round cost, transfer with feedback, human decision, no automatic resumption'
    )
    await choose('.n-rail button', '任务')
    await until("all('.n-index [data-task]').length===2")
    const ids = await js("all('.n-index [data-task]').map(x=>x.dataset.task)")
    const single = `all('.n-index [data-task]').map(x=>x.dataset.task).join(',')===${JSON.stringify(ids[1])}`
    await click('.n-index [aria-label^=删除任务]')
    await click('.neko-bin .bin-confirm')
    await until(`!q('.neko-bin')&&${single}`)
    await start()
    await choose('.n-rail button', '任务')
    await until(`q('.n-index').innerText.includes('回收站 · 1')&&${single}`)
    await choose('.n-index button', '回收站')
    await snap('v5-bin')
    await choose('.neko-bin button', '恢复')
    await click('.n-index summary')
    await click('.n-index [aria-label^=删除项目]')
    await snap('v5-project')
    await click('.neko-bin .bin-confirm')
    await until(
      "!q('.neko-bin')&&all('.n-index [data-task]').length===1&&!q('.n-index [aria-label^=删除项目]')"
    )
    await choose('.n-index button', '回收站')
    await choose('.neko-bin button', '恢复')
    await until("all('.n-index [data-task]').length===2")
    assert.deepEqual(await js("all('.n-index [data-task]').map(x=>x.dataset.task)"), ids)
    assert.equal(calls.length, 16)
    await choose('.n-rail button', '消息')
    await choose('.n-index .n-entry', '云汐音乐')
    await click('.n-tools button')
    await choose('.n-picker button', '小龙')
    await click('.n-quick')
    await js("fill('.n-compose textarea','简单问题低档直答')")
    await choose('.n-compose .n-primary:enabled', '低档直答')
    await until("!q('.n-busy')&&!q('.n-quick[aria-pressed=true]')&&!q('.n-compose textarea').value")
    assert.equal(calls.length, 17)
    assert.equal(calls[16].reasoningEffort, 'low')
    assert.equal(calls[13].reasoningEffort, 'xhigh')
    await click('.n-tools button')
    await choose('.n-picker button', '小龙')
    assert.equal(await js("q('.n-quick').getAttribute('aria-pressed')"), 'false')
    await choose('.n-approval', '请求批准')
    await choose('.n-presets button', '沿用上次')
    await until("all('label.n-route input:checked').length===2")
    await click('dialog.ns5-sheet [aria-label=关闭]')
    assert.equal(await js("q('.n-approval').getAttribute('aria-pressed')"), 'false')
    await click('[aria-label=取消点名]')
    await js("fill('.n-compose textarea','请 @小龙 @小克 @大肥鱼 看看这个页面')")
    await until(
      "q('.n-compose .n-primary').innerText.includes('发送给三位')&&!q('.n-compose .n-primary').disabled"
    )
    await js("fill('.n-compose textarea','@小龙 @小克 @大肥鱼 @猫猫 测试')")
    await until(
      "q('.n-compose .n-primary').innerText.includes('发送给四位')&&!q('.n-compose .n-primary').disabled"
    )
    await js(
      "fill('.n-compose textarea','@小龙 @大肥鱼 请核对文件');const f=new DataTransfer();f.items.add(new File(['let report=71'], 'demo.ts'));q('.n-chat').dispatchEvent(new DragEvent('drop',{bubbles:true,dataTransfer:f}));true"
    )
    await until("!!q('[aria-label=移除附件]')")
    await choose('.n-compose .n-primary:enabled', '发送给两位')
    await until("!q('.n-busy')&&!q('[aria-label=移除附件]')&&!q('.n-compose textarea').value")
    assert.deepEqual(
      calls
        .slice(17)
        .map((row) => row.agentId)
        .sort(),
      ['codex', 'dsh']
    )
    for (const row of calls.slice(17)) assert.match(row.prompt, /report=71/)
    await until(
      "all('article.n-own').filter(x=>x.innerText.includes('请核对文件')).length===1&&q('article[data-also]')?.innerText.includes('@大肥鱼')"
    )
    await snap('v5-paired')
    await js(
      "all('article.n-own').find(x=>x.innerText.includes('请核对文件')).querySelector('.n-links button:last-of-type').click()"
    )
    await until("q('.ns-transfer')?.textContent.includes('demo.ts')")
    assert.equal(await js("q('.ns-transfer input').checked"), true)
    assert.match(await js("q('.ns-transfer label').textContent"), /本轮文本附件/)
    assert.match(await js("q('.ns-transfer-preview p').textContent"), /report=71/)
    await click('.ns-transfer input')
    await until("!q('.ns-transfer-preview p').textContent.includes('report=71')")
    await click('.ns-transfer input')
    await until("q('.ns-transfer-preview p').textContent.includes('report=71')")
    await start()
    await until("!!q('.n-job')")
    await click('.n-top button:last-child')
    await until("!!q('.n-workbench .core-desk')")
    assert.equal(await js("q('.n-workbench').matches(':modal')"), false)
    const initialWidth = await js("q('.n-workbench').clientWidth")
    await js(
      "q('.n-work-grip').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}));true"
    )
    await until(
      `q('.n-workbench').clientWidth<${initialWidth}&&q('.n-compose').getBoundingClientRect().right<=q('.n-workbench').getBoundingClientRect().left`
    )
    await snap('v5-drawer')
    for (const tab of ['Diff', '终端', '文件', '预览', '进度与审批']) {
      await choose('.n-desk-tools button', tab)
      await until(
        "q('.n-desk-tools [aria-pressed=true]').innerText==='" +
          tab +
          "'&&!!q('.n-app')&&!q('.n-desk-panel').innerText.includes('正在打开任务')"
      )
      await delay(300)
      assert.ok(await js("!!q('.n-workbench .n-desk-panel > *')"))
    }
    await fit(390, 740, 'drawer-mobile')
    win.setContentSize(1360, 860)
    await delay(200)
    await click('.n-workbench [aria-label=关闭工作区]')
    await until("!q('.n-workbench')&&!!q('.n-log')")
    await js("fill('.n-compose textarea','请 @小龙 @小克 和 @大肥鱼 看看这个页面')")
    await choose('.n-compose .n-primary:enabled', '发送给三位')
    await until("!q('.n-busy')&&!q('.n-compose textarea').value")
    assert.equal(calls.length, 22)
    await click('.n-extra-tools label input')
    await until("q('.n-extra-tools label input').checked")
    await js("all('.n-links button').filter(e=>e.innerText.trim()==='引用').at(-1).click()")
    await until("!!q('[aria-label=取消引用]') && q('.n-extra-tools label input')?.checked")
    await click('[aria-label=取消引用]')
    await js("fill('.n-compose textarea','@小龙 继续讨论')")
    await choose('.n-approval', '请求批准')
    await choose('.n-shortcuts button', '大肥鱼')
    await js("all('label.n-brief input').at(-1).click()")
    await choose('.n-authorize button', '保存本群默认')
    await choose('.n-compose .n-primary:enabled', '开始接力')
    await until("!q('.n-busy')&&!q('.n-compose textarea').value")
    assert.match(calls[22].prompt, /看看这个页面/)
    await until("q('.n-log').innerText.includes('已确认窄屏可进入审批。')")
    assert.equal(calls[23].agentId, 'dsh')
    log('PASS saved relay submitted two validated function calls including independent review')
    await start()
    await js("fill('.n-compose textarea','@大肥鱼 更换首位')")
    await until("q('.n-compose .n-primary').innerText.includes('开始接力')")
    await js("fill('.n-compose textarea','@小龙 另一轮')")
    await until("q('.n-compose .n-primary').innerText.includes('开始接力')")
    assert.ok(await js("q('.n-extra-tools label input').checked"))
    await choose('.n-approval', '帮我批准')
    await choose('.n-authorize button', '改为单人直答')
    await until("q('.n-compose .n-primary').innerText.trim()==='发送'")
    const linked = (await (await fetch(`${origin}/api/orchestration/channels`)).json()).channels.find(
      (row: { title: string }) => row.title.includes('云汐音乐')
    )
    writeFileSync(path.join(project, 'demo.ts'), 'export const sample = 42')
    const response = await fetch(`${origin}/api/orchestration/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'custom',
        idempotencyKey: 'source-review',
        title: '源码预览',
        command: '检查示例',
        workspacePath: project,
        channelId: linked.id,
        channelRevision: linked.revision,
        project: { strategy: 'single', members: ['codex'], files: ['demo.ts'] },
      }),
    })
    const payload = await response.json()
    assert.equal(response.status, 201, JSON.stringify(payload).slice(0, 200))
    await start()
    await until("all('.n-job option').some(x=>x.innerText.includes('源码预览'))")
    assert.equal(await js("getComputedStyle(q('.n-job select')).appearance"), 'base-select')
    assert.ok(
      await js(`(() => {
        const label = q('.n-job-choice .n-cut')
        const icon = q('.n-job-choice svg').getBoundingClientRect()
        return getComputedStyle(label).textOverflow === 'ellipsis'
          && icon.width > 0 && icon.left >= label.getBoundingClientRect().right
          && icon.right <= q('.n-job-choice').getBoundingClientRect().right
      })()`),
      'task picker keeps the arrow visible beside the truncated title'
    )
    assert.equal(
      await js("getComputedStyle(q('.n-job select'),'::picker(select)').appearance"),
      'base-select'
    )
    await js(`fill('.n-job select',${JSON.stringify(payload.task.id)})`)
    await choose('.n-grid button', '文件')
    await until('!!q(\'.n-tree button[title="demo.ts"]\')')
    await click('.n-tree button[title="demo.ts"]')
    await until("q('[aria-label=只读源码]')?.textContent.includes('sample')")
    assert.equal(await js("q('[aria-label=只读源码]').isContentEditable"), false)
    await snap('v5-source')
    await choose('.n-source-reader button', '引用到会话')
    await until("!!q('[aria-label=移除附件]')")
    await choose('.n-modes button', '执行')
    await until("!!q('.n-execution-settings') && !!q('.n-source-consent input') && !q('.orca-modal')")
    assert.equal(await js("q('.n-source-consent input').checked"), false)
    await js("fill('.n-compose textarea','@小克 仅核对这段源码')")
    await until("q('.n-tools button')?.innerText.includes('小克')")
    await click('.n-source-consent input')
    await until("q('.n-source-consent input')?.checked")
    await js("fill('.n-compose textarea','@小龙 仅核对这段源码')")
    await until(
      "q('.n-tools button')?.innerText.includes('小龙') && q('.n-source-consent input')?.checked === false"
    )
    await click('.n-source-consent input')
    await until("q('.n-source-consent input')?.checked")
    await choose('.n-modes button', '讨论')
    await choose('.n-modes button', '执行')
    await until("!!q('.n-source-consent input') && !q('.n-source-consent input').checked")
    await click('[aria-label=高级自定义编排]')
    await until("q('.ns-transfer')?.textContent.includes('demo.ts')")
    assert.equal(await js("q('.ns-transfer input').checked"), false)
    assert.match(await js("q('.ns-transfer label').textContent"), /项目源码引用/)
    assert.equal(await js("q('.ns-transfer-preview p').textContent.includes('sample')"), false)
    await click('.ns-transfer input')
    await until("q('.ns-transfer-preview p').textContent.includes('sample')")
    await click('.ns-transfer input')
    await until("!q('.ns-transfer-preview p').textContent.includes('sample')")
    log('PASS upload and project citation from identically named files use distinct defaults and previews')
    await start()
    await until("!!q('.n-job')&&!!q('.n-compose textarea')")
    await click('.n-index-row:has([aria-current=true]) .n-pin')
    await start()
    await until("q('.n-index-row .n-pin')?.getAttribute('aria-pressed')==='true'")
    await until("!!q('.n-compose textarea')")
    await js(
      "fill('.n-compose textarea','@小龙 核对多附件');const transfer=new DataTransfer();for(const n of ['a','b'])transfer.items.add(new File(['const '+n+'=627'],n+'.ts'));q('.n-chat').dispatchEvent(new DragEvent('drop',{bubbles:true,dataTransfer:transfer}));true"
    )
    await until("all('[aria-label=移除附件]').length===2")
    if (await js("!!all('.n-compose button').find(x=>x.innerText.includes('确认配置'))"))
      await choose('.n-compose button', '确认配置')
    await snap('v51-files')
    const before = calls.length
    await click('.n-compose .n-primary:enabled')
    await until("!q('.n-busy')&&all('.n-log article').at(-1).innerText.includes('重新生成')")
    assert.equal(calls.length, before + 1)
    assert.match(lastCall().prompt, /a=627/)
    assert.match(lastCall().prompt, /b=627/)
    await js(
      "all('.n-log article').at(-1).querySelectorAll('.n-links>button').forEach(x=>{if(x.innerText==='重新生成')x.click()})"
    )
    await choose('dialog button', '确认重新生成')
    await until(
      "!q('dialog[open]')&&!q('.n-busy')&&all('article.n-own').filter(x=>x.innerText.includes('核对多附件')).length===2"
    )
    assert.equal(calls.length, before + 2)
    assert.match(lastCall().prompt, /b=627/)
    await js(
      "all('article.n-own').at(-1).querySelectorAll('.n-links>button').forEach(x=>{if(x.innerText==='撤回')x.click()})"
    )
    await choose('dialog button', '确认撤回')
    await until("!!q('.n-withdrawn')")
    assert.equal(calls.length, before + 2)
    const complete = await fetch(`${origin}/api/orchestration/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: '群内交付验收',
        command: '输出检查结论',
        idempotencyKey: 'deliver-to-group',
        workspacePath: project,
        mode: 'single',
        singleAgent: 'codex',
        channelId: linked.id,
        channelRevision: linked.revision,
        approvalPolicy: { plan: 'auto', merge: 'required' },
      }),
    })
    const completed = await complete.json()
    assert.equal(complete.status, 201, JSON.stringify(completed).slice(0, 200))
    const route = `${origin}/api/orchestration/tasks/${completed.task.id}`
    let ready = completed.task
    for (
      let attempt = 0;
      attempt < 80 && ready.orchestration.status !== 'awaiting_merge_approval';
      attempt++
    ) {
      await delay(120)
      ready = (await (await fetch(route)).json()).task
    }
    assert.equal(ready.orchestration.status, 'awaiting_merge_approval', ready.orchestration.failureReason)
    assert.equal(await js("!!q('.n-delivered')"), false)
    assert.match(ready.orchestration.documents['result.md'], /审批|待确认/)
    const approval = await fetch(`${route}/approval`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        gate: 'merge',
        decision: 'approve',
        idempotencyKey: 'accept-delivery',
        expectedUpdatedAt: ready.updatedAt,
        subjectHash: ready.orchestration.subjectHash,
      }),
    })
    assert.equal(approval.status, 200, (await approval.text()).slice(0, 120))
    await until("q('.n-delivered')?.innerText.includes('群内交付验收')")
    await snap('v51-delivery')
    await click('.n-delivered button')
    await until("q('.n-workbench')?.innerText.includes('群内交付验收')")
    await start()
    await until("all('.n-delivered').length===1&&!!q('.n-withdrawn')")
    const roundtable = calls.length
    await js("fill('.n-compose textarea','请 @小龙 @小克 @大肥鱼 @猫猫 分别检查')")
    await choose('.n-compose .n-primary:enabled', '发送给四位')
    await until("!q('.n-busy')&&!q('.n-compose textarea').value")
    assert.equal(new Set(calls.slice(roundtable).map((row) => row.agentId)).size, 4)
    await choose('.n-links button', '隐藏')
    await until("q('.n-log').innerText.includes('恢复显示')")
    await choose('.n-withdrawn button', '恢复显示')
    await until("!q('.n-log').innerText.includes('恢复显示')")
    assert.equal(calls.length, roundtable + 4)
    log('PASS independent four-member replies and reversible reply hiding')
    await phaseTwo()
    log(
      'PASS group pin after restart, two attachments, single paid regeneration, withdrawal and live delivery into drawer'
    )
    log('PASS read-only linked source, optional task references before and after sending')
    log('PASS inline triple mentions, remembered relay, recent group history, in-place task tabs')
    log('PASS saved settings without automatic authorization, typed @ pair, attachment and progress drawer')
    log('PASS extensions in chat, delete, restart and restore task and project')
    log('PASS project directory is only reused after explicit selection, no cross-channel text or invocation')
    log(
      'PASS two concurrent replies, private reasoning omitted, individual cancellation, receipts and status filter'
    )
    log('PASS boundary, keyboard, draft persistence, explicit context, unchanged draft settings')
    log(
      'PASS task and desk open same group form, create, invite, efforts, directed handoff, reload, responsive, private defaults, linked task, no implicit calls'
    )
  } catch (error) {
    await snap('v5-failure')
    throw error
  } finally {
    win.destroy()
    await server.shutdown()
  }
}
const timer = setTimeout(() => {
  log('FAIL timeout')
  app.exit(1)
}, 350000)
exercise()
  .then(() => {
    clearTimeout(timer)
    app.exit(0)
  })
  .catch((e) => {
    log(`FAIL ${e.stack}`)
    app.exit(1)
  })
