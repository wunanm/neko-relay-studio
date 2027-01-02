import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { ipcMain } from 'electron'
import { catVariants } from '../../backend/src/orchestration/drivers/antigravity/models.mts'
import { tcpPort } from '../../backend/src/tcpPort.mts'

export function desktopFixtures() {
  const roster = [
    { provider: 'openai', id: 'codex', model: 'gpt', name: 'Codex', enabled: true, status: 'unknown' },
    ...catVariants.map((m) => ({
      provider: 'antigravity',
      id: `neko:${m.modelId}`,
      model: m.modelId,
      name: m.displayName,
      enabled: true,
      status: 'available',
      remaining: 68,
    })),
    { provider: 'dsh', id: 'dsh', model: 'deepseek', name: '大肥鱼', enabled: true, status: 'available' },
  ]
  let checks = 0
  ipcMain.handle('desktop:members', (_event, body) => {
    if (body.action === 'environment') return { node: '22', shell: 'PowerShell', agy: true, codex: true }
    if (body.action === 'test') checks++
    if (body.action === 'toggle')
      for (const m of roster) {
        if (body.allTiers ? m.provider === 'antigravity' : m.id === body.id) m.enabled = body.enabled
      }
    return { done: true, members: roster, encryption: false }
  })
  ipcMain.handle('desktop:terminalPosition', () => null)
  ipcMain.handle('desktop:phone', () => ({ enabled: false }))
  ipcMain.handle('desktop:maintenance', () => ({ version: 'test', mode: 'test' }))
  ipcMain.handle('desktop:extensions', () => ({ plugins: [], acp: [] }))
  return () => checks
}

export type WorkspaceTools = {
  win: Electron.BrowserWindow
  check: (source: string, label: string) => Promise<void>
  js: Electron.WebContents['executeJavaScript']
  log: (msg: string) => Promise<void>
}
export async function testMembers({ win, check, js, log }: WorkspaceTools, getChecks: () => number) {
  await check("!!q('button.look-open')", 'appearance is available without opening settings')
  await js("q('.look-open').focus();q('.look-open').click()")
  await check("!!q('dialog.look-panel[open] input[name=glass]:checked')", 'material choices opened')
  await check(
    "getComputedStyle(q('.look-done')).backgroundImage==='none' && getComputedStyle(q('.look-done')).backgroundColor === 'rgb(101, 214, 193)'",
    'primary action uses the selected solid jade accent'
  )
  await js(
    "q('.look-panel [value=solid]').click();q('.look-panel [value=sky]').click();fill('.look-size input','18')"
  )
  await check(
    "!!q('html[data-glass=solid][data-accent=sky]') && getComputedStyle(q('.look-panel')).backdropFilter==='none' && getComputedStyle(q('.look-preview p')).fontSize==='18px'",
    'solid material and chat font updates take effect immediately'
  )
  await js("click('.look-panel footer button','恢复默认');q('.look-done').click()")
  await check(
    "!!q('html[data-glass=balanced][data-accent=jade]') && document.activeElement===q('.look-open') && !q('.look-panel')",
    'reset restores defaults and returns focus'
  )
  await check("all('.ext-launch').some(b=>b.textContent.includes('Agent 接入中心'))", 'member center loaded')
  await check(
    `(() => {
      const launch = all('.ext-launch').find(b => b.textContent.includes('Agent 接入中心'))
      const content = document.createRange()
      content.selectNodeContents(launch)
      const {left,right} = content.getBoundingClientRect(), box = launch.getBoundingClientRect()
      return Math.abs(left + right - box.left - box.right) < 4
    })()`,
    'member icon and text are centered together'
  )
  await js("click('.ext-launch','Agent 接入中心')")
  await check(
    "all('.mc-member').length===3 && all('.mc-antigravity img').length===1 && q('.mc-antigravity img').naturalWidth>0 && q('#mc-models').hidden && q('.mc-title small').textContent.includes('已启用 3 个连接')",
    'single Antigravity connection and avatar'
  )
  if (process.platform === 'win32')
    await check(
      "getComputedStyle(q('.ext-dialog.mc[open]'), '::backdrop').backdropFilter === 'none'",
      'Windows member dialog avoids full-window backdrop filtering'
    )
  const catAvatar = () =>
    js(
      "q('.mc-antigravity .chibi-avatar-frame').className.match(/chibi-neko-(carbon|neon|hydrogen|helium)/)[1]"
    )
  const portraits = [await catAvatar()]
  const captureMembers = async (name: string) => {
    if (!process.env.NEKO_SCENE_OUTPUT) return
    await wait(250)
    const im = await win.webContents.capturePage()
    await writeFile(path.join(process.env.NEKO_SCENE_OUTPUT, `${name}.png`), im.toPNG())
  }
  await captureMembers('members')
  await js("click('.mc-antigravity button','测试连接');q('.mc-disclose').focus()")
  await check(
    "!q('.mc-antigravity .mc-actions button').disabled && q('.mc-antigravity').textContent.includes('68%')",
    'shared connection result'
  )
  if (getChecks() !== 1) throw Error('expected a single provider test')
  await check("document.activeElement===q('.mc-disclose')", 'model settings focused')
  win.webContents.debugger.attach('1.3')
  try {
    for (const type of ['keyDown', 'keyUp'])
      await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', {
        type,
        code: 'Enter',
        key: 'Enter',
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
        ...(type === 'keyDown' && { text: '\r' }),
      })
  } finally {
    win.webContents.debugger.detach()
  }
  await check(
    "!q('#mc-models').hidden && all('.mc-tiers').length===4 && all('.mc-tiers button').length===15 && all('.mc-antigravity img').length===1",
    'keyboard expands all four models without repeated avatars'
  )
  await js("q('.mc-tiers button').click()")
  await check("all('.mc-tiers button[aria-pressed=true]').length===14", 'toggle only one tier')
  await captureMembers('members-expanded')
  win.setContentSize(390, 760)
  await check(
    "innerWidth===390 && q('.mc').scrollWidth<=q('.mc').clientWidth && all('.mc-tiers button').every(b=>b.scrollWidth<=b.clientWidth)",
    'narrow member settings fit'
  )
  await captureMembers('members-narrow')
  await js("click('.mc-tier-heading button','全部停用')")
  await check(
    "q('.mc-antigravity small').textContent==='已停用' && q('.mc-title small').textContent.includes('已启用 2 个连接')",
    'disable Antigravity without changing others'
  )
  await js("click('.mc-tier-heading button','全部启用')")
  await check("all('.mc-tiers button[aria-pressed=true]').length===15", 'all tiers restored')
  if ((await catAvatar()) !== portraits[0]) throw Error('avatar changed during connection or tier update')
  await js("click('.mc-title button','添加 API')")
  await check("!!q('.mc-form')", 'API editor opens')
  await js("click('.mc-form button','取消')")
  await check("!!q('.mc-antigravity img')", 'roster returns after editor')
  if ((await catAvatar()) !== portraits[0]) throw Error('avatar changed after returning from editor')
  await js("q('.mc [aria-label=关闭接入中心]').click()")
  win.setContentSize(1380, 860)
  await check("!q('.mc') && innerWidth===1380", 'leave member center')
  while (portraits.length < 8) {
    await js("click('.ext-launch','Agent 接入中心')")
    await check(
      "all('.mc-antigravity img').length===1 && q('.mc-antigravity img').naturalWidth>0 && !q('.mc-antigravity img').hidden",
      `loaded single portrait on opening ${portraits.length + 1}`
    )
    const portrait = await catAvatar()
    if (portrait === portraits.at(-1)) throw Error('repeated Antigravity portrait')
    portraits.push(portrait)
    if (portraits.length <= 4) await captureMembers(`members-${portrait}`)
    await js("q('.mc [aria-label=关闭接入中心]').click()")
    await check("!q('.mc')", `closed member center ${portraits.length}`)
  }
  for (const round of [portraits.slice(0, 4), portraits.slice(4)]) {
    if (new Set(round).size !== 4) throw Error(`incomplete portrait rotation: ${round.join(', ')}`)
  }
  await log(`PASS two Antigravity avatar rounds: ${portraits.join(' > ')}`)
}

export async function testExtensions({ js, check }: WorkspaceTools) {
  let mcpCalls = 0
  const mcpDemo = createServer(async (req, res) => {
    const json = (value: unknown, code = 200) => {
      res.writeHead(code, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(value))
    }
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    const reply = (result: unknown) => json({ jsonrpc: '2.0', id: body.id, result })
    if (body.method === 'initialize')
      return reply({ protocolVersion: '2025-11-25', capabilities: { tools: {} } })
    if (body.method === 'notifications/initialized') {
      res.writeHead(202)
      res.end()
      return
    }
    if (body.method === 'ping') return reply({})
    if (body.method === 'tools/list')
      return reply({
        tools: [
          {
            name: 'echo',
            description: '回显本地测试文本',
            inputSchema: { type: 'object', required: ['message'] },
          },
        ],
      })
    if (body.method === 'tools/call') {
      mcpCalls++
      return reply({ content: [{ type: 'text', text: body.params.arguments.message }] })
    }
    return json({}, 400)
  })
  await new Promise((resolve) => mcpDemo.listen(0, '127.0.0.1', () => resolve(undefined)))
  try {
    await js("q('.n-rail button[aria-label=扩展中心]').click()")
    await check(
      "q('.ext-dialog[open] article button')?.textContent.trim()==='启用'",
      'extension initially disabled'
    )
    await js("click('.ext-dialog[open] button','启用')")
    await check(
      "!!q('.ext-permission button:not(:disabled)') && !q('.ext-dialog[open] dl')",
      'enable alone cannot read counts'
    )
    await js("click('.ext-dialog[open] button','允许读取')")
    await check(
      "all('.ext-dialog[open] dd').map(x=>x.textContent).join(',')==='0,0,0,0'",
      'authorized task overview'
    )
    await js("click('.ext-dialog[open] button','撤销授权')")
    await check(
      "q('.ext-permission button:not(:disabled)')?.textContent==='允许读取' && !q('.ext-dialog[open] dl')",
      'revoke clears overview'
    )
    await js("click('.ext-dialog[open] button','停用')")
    await check("q('.ext-dialog[open] article button')?.textContent.trim()==='启用'", 'disable extension')
    await js("click('.ext-tabs button','技能')")
    await check("!!q('.skill-empty')", 'empty skill library')
    await js("click('.skills button','导入技能')")
    await check("!!q('.skills textarea')", 'skill importer')
    await js(
      "const dt=new DataTransfer();dt.items.add(new File(['# UI示例\\n测试文本'], 'SKILL.md'));const fi=q('.skills input');fi.files=dt.files;fi.dispatchEvent(new Event('change',{bubbles:true}));void 0"
    )
    await check(
      "q('.skills pre')?.textContent.includes('测试文本') && q('.skills footer button:last-child').disabled",
      'file preview requires explicit target'
    )
    await js(
      "click('.skill-models button','小克');const sel=q('.skills select');sel.value='*';sel.dispatchEvent(new Event('change',{bubbles:true}));void 0"
    )
    await check("!q('.skills footer button:last-child').disabled", 'explicit global scope')
    await js("click('.skills button','确认导入')")
    await check(
      "q('.skills article small')?.textContent.includes('已停用') && q('.skill-scope').textContent.includes('小克')",
      'imported skill stays disabled'
    )
    await js("click('.skills button','启用')")
    await check("q('.skills article small')?.textContent.includes('已启用')", 'enable scoped skill')
    await js("click('.skills button','查看与设置')")
    await check("q('.skill-models [aria-pressed=true]')?.textContent==='小克'", 'remember skill targets')
    await js("click('.skill-models button','GPT')")
    await js("click('.skills button','保存并停用')")
    await check(
      "q('.skills article small')?.textContent.includes('已停用') && q('.skill-scope').textContent.includes('GPT')",
      'skill scope change resets authorization'
    )
    await js("click('.skills button','移除')")
    await js("click('.skills button','确认移除')")
    await check("!!q('.skill-empty')", 'remove skill copy')
    await js("click('.ext-tabs button','MCP')")
    await check("!!q('.mcp .skill-empty')", 'MCP empty list')
    await js("click('.mcp button','添加服务')")
    await js(
      `fill('.mcp input','本地试验');fill('.mcp [type=url]','http://127.0.0.1:${tcpPort(mcpDemo)}/test-mcp')`
    )
    await js("click('.mcp button','保存服务')")
    await check("!!q('.mcp [data-status=offline]')", 'MCP defaults offline')
    await js("click('.mcp button','连接')")
    await check("!!q('.mcp-tool') && !q('.mcp-input')", 'MCP discovery is unprivileged')
    await js("click('.mcp button','刷新状态')")
    await check("!!q('.mcp [data-status=online] .mcp-tool button:not(:disabled)')", 'MCP live ping')
    await js("click('.mcp button','授权本次连接')")
    await check("q('.mcp-tool').innerText.includes('填写参数')", 'MCP opt-in')
    await js("click('.mcp button','填写参数')")
    await js("fill('.mcp textarea','bad')")
    await js("click('.mcp button','核对参数')")
    await check("!!q('.mcp-error')", 'MCP invalid JSON rejected')
    await js("fill('.mcp textarea',JSON.stringify({message:'本机回显'}))")
    await js("click('.mcp button','核对参数')")
    await check("q('.mcp textarea').readOnly", 'MCP preview locked')
    if (mcpCalls) throw Error('early call')
    await js("click('.mcp button','确认调用')")
    await check(
      "q('.mcp-result pre')?.textContent==='本机回显' && !q('.mcp-log').textContent.includes('本机回显')",
      'MCP result and private log'
    )
    if (mcpCalls !== 1) throw Error('MCP duplicated')
    await js("click('.mcp button','撤销授权')")
    await check("!q('.mcp-input') && !q('.mcp-result')", 'MCP revoke clears display')
    await js("click('.mcp button','停用并断开')")
    await check("!!q('.mcp [data-status=offline]') && !q('.mcp-tool')", 'MCP disable')
    await js("click('.mcp button','移除')")
    await js("click('.mcp button','确认移除')")
    await check("!!q('.mcp .skill-empty')", 'MCP remove')
    await js("click('.ext-tabs button','内置扩展')")
    await check("!!q('[data-extension=openui] button:not(:disabled)')", 'OpenUI registered')
    await js("click('[data-extension=openui] button','启用')")
    await check(
      "!!q('[data-extension=openui] .ext-permission button:not(:disabled)')",
      'OpenUI requires grant'
    )
    await js("click('[data-extension=openui] button','允许交互')")
    await check(
      "q('[data-extension=openui] .ext-permission button')?.textContent==='撤销授权'",
      'OpenUI granted'
    )
    await js("q('.ext-dialog[open] header button').click()")
  } finally {
    mcpDemo.close()
  }
}

export async function testScenes({ js, check, win }: WorkspaceTools) {
  await js("q('.scene-switch').click()")
  await check(
    "q('.scene-gallery').open && all('.scene-options [data-option]').length===7",
    'seven selectable characters'
  )
  for (const id of ['carbon', 'neon', 'hydrogen', 'helium', 'gpt', 'claude', 'fish']) {
    await js(`q('[data-option=${id}]').click()`)
    await check(
      "all('.scene-samples [data-character=" +
        id +
        "] img').length===8 && all('.scene-samples img').every(im=>im.complete && im.naturalWidth>0)",
      `all eight images ${id}`
    )
    await js("Promise.all(all('.scene-samples img').map(im=>im.decode())).then(()=>true)")
    const special = { fish: 'fish-rice.webp', claude: 'claude-tea.webp', gpt: 'gpt-books.webp' }[id]
    if (id === 'helium') {
      await check(
        "all('.scene-samples img').every(img=>img.src.endsWith('/sprites/helium-atlas.webp')&&img.complete&&img.naturalWidth>0)",
        'Gemini clip artwork'
      )
      await check(
        "new Set(all('.scene-samples img').map(img=>img.style.left+'/'+img.style.top)).size===8",
        'Gemini clip in eight distinct poses'
      )
    } else if (special) {
      await check(
        "q('.scene-samples [data-scene=loading] img').src.endsWith('/sprites/" +
          special +
          "') && all('.scene-samples .scene-cell').length===7",
        `custom loading scene only ${id}`
      )
    } else {
      await check(
        "q('.scene-samples [data-scene=loading] img').src.endsWith('/sprites/" +
          (id === 'carbon' ? 'carbon-loading-scene' : `${id}-atlas`) +
          ".webp')",
        `keep yarn scene ${id}`
      )
    }
    if (process.env.NEKO_SCENE_OUTPUT) {
      await wait(350)
      win.webContents.invalidate()
      await wait(140)
      const bounds = await js(
        "(()=>{let {x,y,width,height}=q('.scene-gallery').getBoundingClientRect();return {x:Math.floor(x),y:Math.floor(y),width:Math.ceil(width),height:Math.ceil(height)}})()"
      )
      await writeFile(
        path.join(process.env.NEKO_SCENE_OUTPUT, `gallery-${id}.png`),
        (await win.webContents.capturePage(bounds)).toPNG()
      )
    }
  }
  await js(`(() => {
    window.galleryClosed = false;
    q('.scene-gallery').addEventListener('close', () => { window.galleryClosed = true; }, { once: true });
    click('.scene-gallery footer button','取消');
  })()`)
  await check(
    "window.galleryClosed && !q('.scene-gallery').open && !q('.scene-options') && !!q('.orca-main [data-character=carbon]')",
    'cancel leaves character unchanged'
  )
  await js("q('.scene-switch').click()")
  await check("q('.scene-gallery').open && !!q('[data-option=fish]')", 'reopen gallery')
  // Let React commit the close, then reopen in the same turn before the
  // queued native close event. Back-to-back clicks can be batched into one open state.
  await js(`(() => {
      const dialog = q('.scene-gallery');
      window.gallerySettled = false;
      dialog.addEventListener('close', () => {
        const reopened = dialog.open;
        requestAnimationFrame(() => requestAnimationFrame(() => { window.gallerySettled = reopened; }));
      }, { once:true });
      q('[data-option=helium]').click();
      click('.scene-gallery footer button','取消');
      queueMicrotask(() => {
        window.galleryWasClosed = !dialog.open;
        q('.scene-switch').click();
      });
    })()`)
  await check(
    "window.galleryWasClosed && window.gallerySettled && q('.scene-gallery').open && all('.scene-options [data-option]').length===7 && q('.scene-options button')?.ariaPressed==='true' && all('.scene-samples img').length===8 && !!q('.scene-gallery footer')",
    'late close keeps reopened gallery and resets unconfirmed selection'
  )
  await js("q('[data-option=fish]').click()")
  await wait(100)
  await js("click('.scene-gallery footer button','应用')")
  await check("!!q('.orca-main [data-character=fish]')", 'pin whale maid')
  await check(
    `fetch('/api/orchestration/preferences').then(r=>r.json()).then(data=>data.values['neko.scene.character']==='fish')`,
    'stored character'
  )
  await wait(120)
  await js("q('.scene-switch').click()")
  await check("q('[data-option=fish]')?.ariaPressed==='true'", 'remember choice')
  await js("click('.scene-options button','跟随任务')")
  await wait(100)
  await js("click('.scene-gallery footer button','应用')")
  await check("!!q('.orca-main [data-character=carbon]')", 'automatic mode restored')
}
