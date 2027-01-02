import assert from 'node:assert/strict'
import { X509Certificate } from 'node:crypto'
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow, ipcMain, session } from 'electron'
import { type RememberedPhone, trustedPhones } from '../../backend/src/orchestration/trustedPhones.mts'
import { createRelayServer } from '../../backend/src/server.mts'
import { tcpPort } from '../../backend/src/tcpPort.mts'
import { phoneTls } from '../../desktop/phoneTls.mts'
import { desktopPush } from '../../packages/protocol/index.mts'

const folder = mkdtempSync(path.join(os.tmpdir(), 'neko-pwa-'))
app.setPath('userData', folder)
const log = (...args: unknown[]) => {
  console.log(...args)
  if (process.env.NEKO_UI_LOG) appendFileSync(process.env.NEKO_UI_LOG, `${args.join(' ')}\n`)
}
if (process.env.NEKO_UI_LOG) writeFileSync(process.env.NEKO_UI_LOG, '')
setTimeout(() => {
  log('FAIL mobile acceptance exceeded 120 seconds')
  app.exit(1)
}, 120000)
const ip = '127.0.0.1'

async function makeChannels(origin: string) {
  const url = `${origin}/api/orchestration/channels`
  const { people } = await (await fetch(url)).json()
  const { id, defaultKey: key } = people.find((person: { id: string }) => person.id === 'codex')
  async function create(title: string, kind = 'group') {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'create', title, kind, members: [{ id, key }] }),
    })
    assert.equal(response.status, 200)
    return (await response.json()).channel
  }
  return {
    group: await create('研发讨论'),
    direct: await create('小龙', 'direct'),
    work: await create('交付审批'),
  }
}

type PhoneLink = import('../src/types/phone.js').PhoneStatus
type PhoneDesk = (input: import('../src/types/phone.js').PhoneRequest) => Promise<PhoneLink>
function desktopPanel(origin: string, desk: PhoneDesk) {
  const desktop = new BrowserWindow({
    show: false,
    width: 1280,
    height: 840,
    useContentSize: true,
    webPreferences: {
      preload: fileURLToPath(new URL('../../desktop/preload.cjs', import.meta.url)),
      sandbox: true,
      contextIsolation: true,
      offscreen: true,
      backgroundThrottling: false,
      session: session.fromPartition('neko-mobile-desktop'),
    },
  })
  const contents = desktop.webContents
  let statusVersion = 0
  let failOnce = false
  ipcMain.handle('desktop:phone', (event, input: Parameters<PhoneDesk>[0]) => {
    assert.equal(event.sender, contents)
    assert(event.senderFrame)
    assert.equal(new URL(event.senderFrame.url).origin, origin)
    if (failOnce && input.action === 'start') {
      failOnce = false
      return Promise.reject(new Error('测试网卡不可用'))
    }
    return desk(input)
  })
  ipcMain.handle('desktop:terminalPosition', () => null)
  ipcMain.handle('desktop:members', () => ({ done: true, members: [] }))
  const { version } = JSON.parse(readFileSync(new URL('../../desktop/package.json', import.meta.url), 'utf8'))
  ipcMain.handle('desktop:maintenance', () => ({ mode: 'test', version }))
  ipcMain.handle('desktop:extensions', () => ({ plugins: [], acp: [] }))
  const js = (script: string) => contents.executeJavaScript(script)
  const wait = async (condition: string) => {
    for (let index = 0; index < 150; index++) {
      if (await js(`Boolean(${condition})`)) return
      await pause(70)
    }
    const state = await js(`({
      open:q('.ph-link')?.open, ready:!!q('.ph-scope'),
      choices:all('.ph-list input').map(input=>input.value), error:q('.ph-link [role=alert]')?.innerText
    })`)
    throw Error(`Desktop timeout ${condition} ${JSON.stringify(state)}`)
  }
  const click = async (selector: string) => {
    const control = `q(${JSON.stringify(selector)})`
    await wait(control)
    await js(`${control}.click()`)
    await pause(60)
  }
  const open = async (channel: { title: string; id: string }) => {
    const title = JSON.stringify(channel.title)
    const match = `all('.n-index-row .n-entry').find(button=>button.querySelector('b').textContent===${title})`
    await wait(match)
    await js(`${match}.click()`)
    await wait(`${match}.ariaCurrent==="true"`)
    await click('.ph-trigger:enabled')
    await wait('q(".ph-scope")')
    assert.equal(await js('q(".ph-list input").value'), channel.id)
  }
  const start = async () => {
    await click('.ph-link .ph-action:enabled')
    await wait('q(".ph-code b")')
    const link = await desk({ action: 'status' })
    assert.equal(await js('q(".ph-code b").textContent'), link.code)
    return link
  }
  const stop = async () => {
    await click('.ph-stop:enabled')
    await wait('q(".ph-scope")')
    assert.equal((await desk({ action: 'status' })).url, undefined)
  }
  const pending = async () => {
    await wait('q(".ph-device .ph-action:enabled")')
    const { devices: [device] = [] } = await desk({ action: 'status' })
    assert.equal(await js('q(".ph-device b").textContent'), device.check)
    assert.equal(await js('all(".ph-device input:checked").length'), 0)
    assert.equal(await js('q(".ph-device .ph-action").innerText'), '仅查看')
  }
  const grant = async (chat = false, approve = false) => {
    await click('.ph-device .ph-action:enabled')
    await wait('q(".ph-device")&&!q(".ph-device .ph-action")')
    const { devices: [device] = [] } = await desk({ action: 'status' })
    assert.deepEqual(device.rights, { chat, approve, write: false, amend: false, member: null })
  }
  return {
    js,
    wait,
    async changed() {
      const version = ++statusVersion
      const status = await desk({ action: 'status' })
      if (version === statusVersion && !contents.isDestroyed() && contents.getURL().startsWith(`${origin}/`))
        contents.send('desktop:phoneChanged', desktopPush('phoneChanged', status))
    },
    click,
    open,
    start,
    stop,
    pending,
    grant,
    async verifyRetry() {
      failOnce = true
      await click('.ph-link .ph-action:enabled')
      await wait('q(".ph-link [role=alert]")?.innerText.includes("测试网卡不可用")')
      await wait('q(".ph-link .ph-action:enabled")')
      assert.equal(await js('all(".ph-scope input:checked").length'), 2)
      assert.equal((await desk({ action: 'status' })).url, undefined)
      log('PASS failed sharing reports its error and preserves the selected channels')
    },
    async load() {
      await desktop.loadURL(origin)
      await js(
        'window.q=s=>document.querySelector(s);window.all=s=>Array.from(document.querySelectorAll(s));true'
      )
    },
    async verifyDisconnect() {
      for (const width of [320, 355, 356, 390, 470, 520, 640, 1280]) {
        desktop.setContentSize(width, 840)
        await wait(`innerWidth===${width}`)
        const layout = await js(`(()=>{
          const pill=q('.ph-disconnect')
          const label=document.createRange()
          label.selectNodeContents(pill.lastChild)
          const button=pill.getBoundingClientRect()
          const version=q('.mt-launch').getBoundingClientRect()
          const look=q('.look-open').getBoundingClientRect()
          const bar=q('.desktop-titlebar')
          const toolbar=bar.getBoundingClientRect()
          const safeRight=toolbar.right-parseFloat(getComputedStyle(bar).paddingRight)
          return {gap:button.right-label.getBoundingClientRect().right,
            inBounds:button.left>=q('.ph-trigger').getBoundingClientRect().right&&
              button.right<=version.left &&
              version.right<=look.left && look.width>0 && look.right<=safeRight+1,
            lookRight:look.right,safeRight,
            height:button.height}
        })()`)
        assert.ok(
          layout.gap >= 8 && layout.inBounds && layout.height <= 34,
          `width ${width} ${JSON.stringify(layout)}`
        )
      }
      log('PASS desktop disconnect, version and appearance controls fit at eight widths from 320 to 1280px')
    },
    async pressEnter() {
      contents.debugger.attach('1.3')
      try {
        for (const type of ['keyDown', 'keyUp']) {
          await contents.debugger.sendCommand('Input.dispatchKeyEvent', {
            type,
            code: 'Enter',
            key: 'Enter',
            windowsVirtualKeyCode: 13,
            text: type === 'keyDown' ? '\r' : '',
          })
        }
      } finally {
        contents.debugger.detach()
      }
    },
    async snapshot(name: string) {
      assert.equal(await js('q(".ph-link").scrollWidth<=q(".ph-link").clientWidth+1'), true)
      if (!process.env.NEKO_UI_LOG) return
      // Publication previews never include pairing codes, even from a closed fixture.
      const mask = await contents.insertCSS(
        '.ph-link .ph-device b{font-size:0!important}.ph-link .ph-device b::after{content:"••• •••";font-size:23px}'
      )
      try {
        contents.invalidate()
        await pause(210)
        writeFileSync(
          path.join(path.dirname(process.env.NEKO_UI_LOG), `${name}.png`),
          (await contents.capturePage()).toPNG()
        )
      } finally {
        await contents.removeInsertedCSS(mask)
      }
    },
    destroy() {
      for (const op of ['phone', 'terminalPosition', 'members', 'maintenance', 'extensions'])
        ipcMain.removeHandler(`desktop:${op}`)
      desktop.destroy()
    },
  }
}

async function desktopGrants(
  panel: ReturnType<typeof desktopPanel>,
  { direct, group, work }: Awaited<ReturnType<typeof makeChannels>>,
  task: { id: string },
  pair: (link: PhoneLink) => Promise<void>
) {
  const { js, click, wait, open, start, stop, pending, grant, snapshot } = panel
  const close = async () => {
    await click('.ph-link [aria-label=关闭面板]')
    await wait('!q(".ph-link").open&&!q(".ph-scope")&&!q(".ph-stop")')
  }
  const toggle = (id: string) => click(`.ph-list [value="${id}"]`)
  await panel.load()
  await open(direct)
  assert.equal(await js('q(".ph-link .ph-action").disabled'), true)
  assert.equal(await js('all(".ph-scope input:checked").length'), 0)
  await toggle(direct.id)
  await close()
  await open(group)
  assert.equal(await js('q(".ph-scope [name=task]")'), null)
  assert.deepEqual(await js('all(".ph-list input:checked").map(input=>input.value)'), [group.id])
  await toggle(group.id)
  assert.equal(await js('q(".ph-link .ph-action").disabled'), true)
  await toggle(group.id)
  await toggle(direct.id)
  await snapshot('phone-scope')
  await panel.verifyRetry()
  const channelsOnly = await start()
  assert.deepEqual(channelsOnly.channels, [group.id, direct.id])
  assert.ok(!channelsOnly.task)
  await close()
  await wait('q(".ph-trigger").classList.contains("on")')
  await click('.ph-trigger')
  await wait('all(".ph-shared span").length===2')
  await pair(channelsOnly)
  await pending()
  assert.equal(await js('all(".ph-device input").map(input=>input.name).join()'), 'chat')
  await grant()
  await stop()
  await close()
  log(
    'PASS current group only by default, explicit private opt-in, group-only read-only pairing without a task'
  )

  await open(work)
  assert.equal(await js('q(".ph-task input").checked'), false)
  await click('.ph-task input')
  const combined = await start()
  assert.equal(combined.task, task.id)
  assert.deepEqual(combined.channels, [work.id])
  await pair(combined)
  await pending()
  await click('.ph-device [name=chat]')
  await click('.ph-device [name=approve]')
  await click('.ph-device [name=write]')
  await click('.ph-device [name=approve]')
  assert.equal(await js('q(".ph-device [name=write]")'), null)
  await click('.ph-device [name=approve]')
  assert.equal(await js('q(".ph-device [name=write]").checked'), false)
  await click('.ph-device [name=approve]')
  await grant(true)
  await stop()
  log('PASS desktop chat grant independent of task approval and write, write reset when approval cleared')
  await toggle(work.id)
  await click('.ph-task input')
  const taskOnly = await start()
  assert.equal(taskOnly.task, task.id)
  assert.deepEqual(taskOnly.channels, [])
  return taskOnly
}

async function main() {
  await app.whenReady()
  const workspacePath = await mkdtemp(path.join(folder, 'workspace-'))
  let ca: string,
    calls = 0
  let records: RememberedPhone[] = []
  let win: BrowserWindow | undefined, panel: ReturnType<typeof desktopPanel> | undefined
  const phone = {
    // The desktop receives pairing and revocation events even with its panel closed.
    onChange() {
      void panel?.changed()
    },
    trusted: trustedPhones({
      read: () => records,
      write: (items) => {
        records = items
      },
    }),
    addresses: () => [{ name: '测试网卡', address: ip }],
    tls: async (address: string) => {
      const tls = await phoneTls(address)
      ca = tls.fingerprint
      return tls
    },
  }
  const server = await createRelayServer({
    port: 0,
    env: {},
    dataFile: path.join(folder, 'tasks.json'),
    seedDemo: false,
    orchestration: {
      phone,
      checks: { delivery: (_command: string, out: string) => out === 'OK' },
      localAgents: [
        {
          agentId: 'codex',
          modelId: 'test',
          health: { status: 'available' },
          capabilities: { tags: ['text'] },
          run: async () => {
            calls++
            return { status: 'succeeded', summary: 'OK', usage: { input: 15, output: 3 } }
          },
        },
      ],
    },
  })
  const desk = server.desktopPhone
  if (!desk) throw Error('Missing desktop phone controls')
  try {
    const origin = `http://127.0.0.1:${tcpPort(server)}`
    const api = `${origin}/api/orchestration/tasks`
    const channels = await makeChannels(origin)
    const response = await fetch(api, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspacePath,
        idempotencyKey: 'mobile',
        command: '回答 OK',
        title: '核对今日交付',
        mode: 'single',
        singleAgent: 'codex',
        channelId: channels.work.id,
        channelRevision: channels.work.revision,
        approvalPolicy: { plan: 'required', merge: 'required' },
      }),
    })
    assert.equal(response.status, 201)
    const { task } = await response.json()
    const current = async () => (await (await fetch(`${api}/${task.id}`)).json()).task
    panel = desktopPanel(origin, desk)
    let allowedOrigin: string
    // Pin the exact one-use certificate solely in this isolated memory partition.
    const ses = session.fromPartition('neko-mobile-test')
    ses.setCertificateVerifyProc(({ hostname, certificate }, cb) => {
      cb(hostname === ip && new X509Certificate(certificate.data).fingerprint256 === ca ? 0 : -2)
    })
    let posts = 0
    ses.webRequest.onBeforeRequest((d, cb) => {
      const allowed = new URL(d.url).origin === allowedOrigin
      if (new URL(d.url).pathname === '/approve') posts++
      cb({ cancel: !allowed })
    })
    win = new BrowserWindow({
      show: false,
      useContentSize: true,
      width: 390,
      height: 844,
      webPreferences: {
        session: ses,
        offscreen: true,
        contextIsolation: true,
        sandbox: true,
        backgroundThrottling: false,
      },
    })
    const wc = win.webContents
    wc.on('console-message', (e) => {
      if (e.level === 'error') log('browser', e.message.split('#')[0].slice(0, 180))
    })
    log('Isolated window created')
    const network = async (offline: boolean) => {
      const limits = { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }
      await wc.debugger.sendCommand('Network.emulateNetworkConditions', limits)
      await wc.debugger.sendCommand('Network.overrideNetworkState', limits)
    }
    const js = (str: string) => wc.executeJavaScript(str)
    const wait = async (condition: string) => {
      for (let i = 0; i < 175; i++) {
        if (await js(`Boolean(${condition})`).catch(() => false)) return
        await pause(80)
      }
      throw Error(
        'Timeout ' +
          condition +
          '; ' +
          (await js(
            'document.querySelector("#link")?.textContent+" "+document.querySelector("#message")?.textContent'
          ))
      )
    }
    const click = async (selector: string) => {
      await js(`document.querySelector(${JSON.stringify(selector)}).click()`)
      await pause(70)
    }
    const checkLayout = async () =>
      assert.equal(await js('document.documentElement.scrollWidth<=innerWidth+1'), true)
    const offline = async () => {
      await network(true)
      await wait('!navigator.onLine&&!document.querySelector("#offline").hidden')
      assert.equal(
        await js(
          '!document.querySelector("#work").hidden&&!document.querySelector("#confirm").open&&document.querySelector("#offline").classList.contains("retained")&&![...document.querySelectorAll("#approval button, #order button, #leave, #tasks")].some(el=>!el.disabled)'
        ),
        true
      )
    }
    const pair = async (link: PhoneLink) => {
      assert(link.url && win)
      allowedOrigin = link.url
      await win.loadURL(`${link.url}/#${link.code}`)
      await wait('document.querySelector("#check")?.textContent.length===6')
      assert.equal(await js('location.hash'), '')
      const { devices: [device] = [] } = await desk({ action: 'status' })
      assert.equal(device.check, await js('document.querySelector("#check").textContent'))
    }
    const link = await desktopGrants(panel, channels, task, pair)
    await pair(link)
    const { devices: [device] = [] } = await desk({ action: 'status' })
    await panel.pending()
    assert.equal(await panel.js('q(".ph-device [name=chat]")'), null)
    await panel.click('.ph-device [name=approve]')
    await panel.grant(false, true)
    await wait('document.querySelector("#approval button.primary")')
    await wait('navigator.serviceWorker?.controller')
    log('PASS paired mobile session and active service worker')
    wc.debugger.attach('1.3')
    await wc.debugger.sendCommand('Network.enable')
    const manifest = await wc.debugger.sendCommand('Page.getAppManifest')
    assert.deepEqual(
      manifest.errors.filter((e: { critical?: boolean }) => e.critical),
      []
    )
    assert.equal(JSON.parse(manifest.data).display, 'standalone')
    const install = await wc.debugger.sendCommand('Page.getInstallabilityErrors')
    assert.deepEqual(install.installabilityErrors, [])
    log('Manifest checked, installability', JSON.stringify(install.installabilityErrors))
    const cached = await js(
      'caches.keys().then(async names=>(await Promise.all(names.map(async name=>(await (await caches.open(name)).keys()).map(r=>new URL(r.url).pathname)))).flat().sort())'
    )
    assert.deepEqual(cached, ['/', '/phone.css', '/phone.js', '/phone.svg', '/phone.webmanifest'])
    assert.equal(await js('localStorage.length'), 0)
    await click('[data-page=approval]')
    await checkLayout()
    assert.ok(await js('document.querySelector("#approval").textContent.includes("计划摘要")'))
    for (const width of [320, 390, 768]) {
      win.setContentSize(width, 680)
      await wait(`innerWidth===${width}`)
      await checkLayout()
      const targets = await js(`Array.from(document.querySelectorAll(
        "#alerts,#approval button,#approval summary,#leave,nav button"
      )).filter(e=>e.getClientRects().length&&e.getBoundingClientRect().height<44)
        .map(e=>e.id||e.innerText)`)
      assert.deepEqual(targets, [], `mobile touch targets at ${width}px`)
    }
    win.setContentSize(390, 844)
    await wait('innerWidth===390&&innerHeight===844')
    log('PASS mobile approval controls fit 320, 390 and 768px with 44px touch targets')
    try {
      await wc.debugger.sendCommand('Emulation.setEmulatedMedia', {
        features: [{ name: 'forced-colors', value: 'active' }],
      })
      await wait('matchMedia("(forced-colors: active)").matches')
      assert(
        await js(`
        document.querySelectorAll('nav [aria-current=page]').length===1 &&
        getComputedStyle(document.querySelector('nav [data-page=approval]')).textDecorationLine.includes('underline') &&
        getComputedStyle(document.querySelector('nav [data-page=progress]')).textDecorationLine==='none' &&
        getComputedStyle(document.querySelector('#approval button.primary')).borderBottomStyle==='solid'
      `)
      )
    } finally {
      await wc.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [] })
    }
    await click('#approval button.primary')
    await wait('document.querySelector("#confirm").open')
    await offline()
    await click('#yes')
    assert.equal((await current()).orchestration.status, 'awaiting_approval')
    assert.equal(posts, 0)
    log('PASS real TLS, paired session, shell-only cache, offline dismissal and no queued approval')
    await win.loadURL(`${link.url}/`)
    log('Offline page loaded')
    await wait('!navigator.onLine&&!document.querySelector("#offline").hidden')
    assert.equal(await js('document.body.innerText.includes("核对今日交付")'), false)
    await checkLayout()
    await network(false)
    await wait(
      'document.querySelector("#offline").hidden && getComputedStyle(document.querySelector("#offline")).display==="none" && document.querySelector("#approval button.primary:enabled")'
    )
    assert.equal(posts, 0)
    assert.equal(calls, 0)
    await click('[data-page=approval]')
    await click('#approval button.primary')
    await click('#yes')
    await wait('document.querySelector("#approval").textContent.includes("候选摘要")')
    assert.equal(calls, 1)
    assert.equal(posts, 1)
    await click('[data-page=approval]')
    await checkLayout()
    assert.equal(await js('document.querySelector(".approval-checks").textContent'), '交付检查 · 通过')
    await click('.approval-meta summary')
    await wait('document.querySelector(".approval-digest").getBoundingClientRect().height>0')
    assert.ok(
      await js(
        'document.querySelector(".approval-digest").getBoundingClientRect().bottom<document.querySelector(".approval-checks").getBoundingClientRect().top'
      )
    )
    win.webContents.invalidate()
    await pause(240)
    if (process.env.NEKO_UI_LOG)
      writeFileSync(
        path.join(path.dirname(process.env.NEKO_UI_LOG), 'phone-390.png'),
        (await wc.capturePage()).toPNG()
      )
    await click('#approval button.primary')
    await click('#yes')
    await wait('document.querySelector("#approval").textContent.includes("已完成")')
    assert.equal((await current()).orchestration.status, 'completed')
    assert.equal(calls, 1)
    assert.equal(posts, 2)
    log(
      'PASS cold offline reload, revalidated plan and candidate, two explicit approvals and one local reply'
    )
    await offline()
    await panel.click('.ph-device button:enabled')
    await network(false)
    await wait('!document.querySelector("#login").hidden&&!sessionStorage.getItem("nekoProof")')
    assert.equal(await js('document.body.textContent.includes("核对今日交付")'), false)
    assert.equal(calls, 1)
    assert.equal(posts, 2)
    assert.equal(await js('document.querySelector("#pair button").disabled'), false)
    const renewed = await desk({ action: 'renew' })
    await js(`document.querySelector("#code").value=${JSON.stringify(renewed.code)}`)
    await click('#pair button')
    await wait('document.querySelector("#check").textContent.length===6')
    const { devices: [next] = [] } = await desk({ action: 'status' })
    assert.notEqual(next.id, device.id)
    assert.equal(next.check, await js('document.querySelector("#check").textContent'))
    await panel.pending()
    await panel.grant()
    await wait('!document.querySelector("#work").hidden')
    await desk({ action: 'revoke', id: next.id })
    await wait('!document.querySelector("#login").hidden&&!sessionStorage.getItem("nekoProof")')
    assert.equal(calls, 1)
    assert.equal(posts, 2)
    log('PASS pair again without reloading, read-only grant and second revocation')
    log('PASS revoked while offline, cleared task, no additional calls, 390x844')
    const desktop = panel
    const closePanel = async () => {
      await desktop.click('.ph-link [aria-label=关闭面板]')
      await desktop.wait('!q(".ph-link").open&&!q(".ph-scope")')
    }
    const startRemembered = async () => {
      await desktop.open(channels.work)
      await desktop.click('.ph-task input')
      await desktop.click('.ph-link details summary')
      await desktop.click('.ph-link input[name=stable]')
      return desktop.start()
    }
    await desktop.stop()
    await closePanel()
    const remembered = await startRemembered()
    await pair(remembered)
    await desktop.pending()
    await desktop.click('.ph-device [name=remember]')
    assert.equal(await desktop.js('q("[name=rememberAccess]").disabled'), true)
    await desktop.click('.ph-device [name=chat]')
    await desktop.click('.ph-device [name=rememberAccess]')
    await desktop.click('.ph-device [name=approve]')
    assert.equal(await desktop.js('q("[name=rememberAccess]").checked'), false)
    await desktop.click('.ph-device [name=rememberAccess]')
    await desktop.snapshot('phone-permissions')
    await desktop.grant(true, true)
    await wait('!document.querySelector("#work").hidden')
    assert.equal(
      await js(`new Promise((resolve,reject)=>{
      const db=indexedDB.open("neko-phone-v1",1)
      db.onsuccess=()=>{
        const read=db.result.transaction("device","readonly").objectStore("device").get("identity")
        read.onsuccess=()=>{db.result.close();resolve(read.result.privateKey.extractable)}
        read.onerror=()=>reject(read.error)
      }
      db.onerror=()=>reject(db.error)
    })`),
      false
    )
    await closePanel()
    await desktop.wait('q(".desktop-titlebar .ph-disconnect:enabled")')
    await desktop.verifyDisconnect()
    await desktop.snapshot('phone-connected')
    assert.equal(
      await desktop.js('q(".ph-disconnect").focus();document.activeElement === q(".ph-disconnect")'),
      true
    )
    await desktop.pressEnter()
    await desktop.wait('!q(".ph-disconnect")')
    const stopped = await desk({ action: 'status' })
    assert.equal(stopped.url, undefined)
    assert.equal(stopped.remembered, 1)
    const reopened = await startRemembered()
    assert.equal(reopened.url, remembered.url)
    assert.ok(reopened.url)
    await win.loadURL(reopened.url)
    await wait(
      '!document.querySelector("#work").hidden&&document.querySelector("#link").classList.contains("ok")'
    )
    await desktop.wait('q(".ph-device")?.innerText.includes("已重连")')
    const resumed = (await desk({ action: 'status' })).devices?.[0]
    assert.equal(resumed?.resumed, true)
    assert.deepEqual(resumed?.rights, {
      chat: true,
      approve: true,
      planOnly: true,
      write: false,
      amend: false,
      member: null,
    })
    assert.equal(calls, 1)
    assert.equal(posts, 2)
    await desktop.click('.ph-device button:enabled')
    assert.equal((await desk({ action: 'status' })).remembered, 0)
    await desktop.stop()
    log(
      'PASS non-exportable WebCrypto device, explicit scoped grant, disconnect, reconnect, restricted rights, revoke'
    )
  } finally {
    win?.destroy()
    panel?.destroy()
    await server.shutdown()
  }
}
main()
  .then(() => app.exit(0))
  .catch((e) => {
    log(e.stack)
    app.exit(1)
  })
