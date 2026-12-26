import { BrowserWindow, nativeImage, session } from 'electron'
import { setTimeout as delay } from 'node:timers/promises'
import { inspectPage } from './visualProbe.mjs'

const origin = 'https://neko-preview.invalid'
type ServiceEndpoints = { web: string; api?: string; route: string }
type RequestLog = { target: 'api' | 'web'; method: string; status: number }
export type BrowserCase = {
  inputs: Record<string, string>
  item: { file: string; input: string[][]; expected: unknown }
  viewport: { width: number; height: number }
  signal: AbortSignal
  endpoints?: ServiceEndpoints
  inspectArtwork?: boolean
  detailTitles?: string[]
}
type Target = { x: number; y: number; error?: undefined } | { error: string; blockedByLayout?: boolean }
const types: Record<string, string> = {
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
  svg: 'image/svg+xml',
  json: 'application/json',
  txt: 'text/plain',
}

const free = [0, 1, 2, 3]
const queued: Array<(slot: number) => void> = []
async function acquire(signal: AbortSignal) {
  signal.throwIfAborted()
  const idle = free.pop()
  if (idle !== undefined) return idle
  return new Promise<number>((resolve, reject) => {
    const grant = (slot: number) => {
      signal.removeEventListener('abort', cancel)
      resolve(slot)
    }
    function cancel() {
      queued.splice(queued.indexOf(grant), 1)
      reject(signal.reason)
    }
    queued.push(grant)
    signal.addEventListener('abort', cancel, { once: true })
  })
}

function isolatedSession(
  ses: Electron.Session,
  inputs: BrowserCase['inputs'],
  loaded: Set<string>,
  report: (message: string) => void,
  endpoints: ServiceEndpoints | undefined,
  requests: RequestLog[]
) {
  ses.setPermissionRequestHandler((_wc, _kind, answer) => answer(false))
  ses.setPermissionCheckHandler(() => false)
  if (!ses.listenerCount('will-download')) ses.on('will-download', (event) => event.preventDefault())
  if (endpoints) {
    const allowed = new Set([endpoints.web, endpoints.api].filter(Boolean))
    ses.webRequest.onBeforeRequest(({ url, resourceType }, respond) => {
      const dest = new URL(url)
      const own = allowed.has(dest.origin)
      const socket = dest.protocol === 'ws:' && allowed.has(`http://${dest.host}`)
      const ok =
        url === 'about:blank' ||
        (resourceType === 'mainFrame'
          ? dest.origin === endpoints.web
          : own || socket || dest.protocol === 'data:' || (dest.protocol === 'blob:' && own))
      if (!ok && resourceType !== 'image') report('页面请求超出本轮服务范围')
      respond({ cancel: !ok })
    })
    ses.webRequest.onCompleted(({ url, method, statusCode, resourceType }) => {
      const endpoint = new URL(url)
      if (!allowed.has(endpoint.origin)) return
      const file = endpoint.pathname.slice(1)
      if (file === 'favicon.ico') return
      if (endpoint.origin === endpoints.web) loaded.add(file)
      const api = endpoint.origin === endpoints.api
      if ((api || ['xhr', 'fetch'].includes(resourceType)) && requests.length < 32)
        requests.push({ target: api ? 'api' : 'web', method, status: statusCode })
      if (statusCode >= 400) report(`${api ? '接口' : '页面资源'} HTTP ${statusCode} · ${file.slice(0, 90)}`)
    })
    return ses
  }
  ses.webRequest.onBeforeRequest(({ url, method }, respond) => {
    const allowed =
      method === 'GET' && (url === 'about:blank' || url.startsWith(`${origin}/`) || url.startsWith('data:'))
    respond({ cancel: !allowed })
  })
  // Serve the approved snapshot directly in memory. No local HTTP server, file URLs or app preload.
  ses.protocol.handle('https', (request) => {
    const url = new URL(request.url)
    if (url.origin !== origin || request.method !== 'GET') return new Response(null, { status: 403 })
    let file: string
    try {
      file = decodeURIComponent(url.pathname.slice(1))
    } catch {
      return new Response(null, { status: 400 })
    }
    const ext = file.split('.').at(-1)?.toLowerCase() ?? ''
    if (!Object.hasOwn(inputs, file) || !Object.hasOwn(types, ext)) {
      if (file !== 'favicon.ico') report(`页面资源缺失 ${file.slice(0, 90)}`)
      return new Response(null, { status: 404 })
    }
    loaded.add(file)
    return new Response(inputs[file], {
      headers: {
        'Content-Type': `${types[ext]}; charset=utf-8`,
        'Cache-Control': 'no-store',
        'Content-Security-Policy':
          "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-src 'none'; worker-src 'none'",
        'X-Content-Type-Options': 'nosniff',
      },
    })
  })
  return ses
}

function blank(jpeg: Buffer) {
  const image = nativeImage.createFromBuffer(jpeg)
  if (image.isEmpty()) return true
  const pixels = image.resize({ width: 240 }).toBitmap()
  for (let i = 4; i < pixels.length; i += 4) {
    if (Math.max(...[0, 1, 2].map((k) => Math.abs(pixels[i + k] - pixels[k]))) > 10) return false
  }
  return true
}

async function untilReady<T>(probe: () => Promise<T>, ok: (value: T) => boolean, signal: AbortSignal) {
  const end = Date.now() + 1400
  for (;;) {
    signal.throwIfAborted()
    const value = await probe()
    if (ok(value) || Date.now() >= end) return value
    await delay(75, undefined, { signal })
  }
}

async function act(
  row: string[],
  probe: (mode: string, row: string[]) => Promise<Target>,
  send: (method: string, options?: object) => Promise<unknown>,
  signal: AbortSignal,
  mobile: boolean
) {
  const [kind, , value] = row
  const target = await untilReady(
    () => probe('target', row),
    (t) => !t.error,
    signal
  )
  if (target.error !== undefined) return target
  const { x, y } = target
  if (kind === 'click') {
    if (mobile) {
      await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
      await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    } else {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
      for (const type of ['mousePressed', 'mouseReleased']) {
        await send('Input.dispatchMouseEvent', {
          type,
          x,
          y,
          button: 'left',
          buttons: type === 'mousePressed' ? 1 : 0,
          clickCount: 1,
        })
      }
    }
  } else if (kind === 'fill') {
    await send('Input.insertText', { text: value })
  } else {
    const key = { key: value, code: value, windowsVirtualKeyCode: value === 'Enter' ? 13 : 27 }
    await send('Input.dispatchKeyEvent', { ...key, type: 'keyDown', text: value === 'Enter' ? '\r' : '' })
    await send('Input.dispatchKeyEvent', { ...key, type: 'keyUp' })
  }
}

// Sessions are process-lifetime objects. Never share an active partition.
export async function runBrowserCase(options: BrowserCase) {
  const slot = await acquire(options.signal)
  try {
    const ses = session.fromPartition(`neko-test-${slot}`, { cache: false })
    await ses.clearStorageData()
    try {
      return await scenario(ses, options)
    } finally {
      ses.webRequest.onCompleted(null)
      ses.webRequest.onBeforeRequest(null)
      await Promise.allSettled([
        ses.clearStorageData(),
        ses.clearCache(),
        ses.closeAllConnections(),
        ses.clearAuthCache(),
      ])
    }
  } finally {
    const next = queued.shift()
    if (next) next(slot)
    else free.push(slot)
  }
}
async function scenario(
  ses: Electron.Session,
  { inputs, item, viewport, signal, endpoints, inspectArtwork = false, detailTitles }: BrowserCase
) {
  signal.throwIfAborted()
  const issues = new Set<string>(),
    loaded = new Set<string>()
  let unrelated = false
  const report = (issue: string) => {
    if (issues.size < 8) issues.add(issue)
  }
  const requests: RequestLog[] = []
  isolatedSession(ses, inputs, loaded, report, endpoints, requests)
  const { width, height } = viewport
  const mobile = width < 600
  const win = new BrowserWindow({
    show: false,
    width,
    height,
    useContentSize: true,
    frame: false,
    webPreferences: {
      session: ses,
      offscreen: true,
      sandbox: true,
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: true,
      disableDialogs: true,
      webviewTag: false,
      backgroundThrottling: false,
      spellcheck: false,
    },
  })
  const wc = win.webContents
  wc.setAudioMuted(true)
  wc.setWindowOpenHandler(() => ({ action: 'deny' }))
  wc.on('will-navigate', (e) => {
    e.preventDefault()
    unrelated = true
    report('页面尝试跳转，当前验收仅支持单页')
  })
  const stop = () => {
    if (!win.isDestroyed()) win.destroy()
  }
  signal.addEventListener('abort', stop, { once: true })
  const timer = setTimeout(stop, 14000)
  const probe = (mode: string, arg: unknown) =>
    wc.executeJavaScriptInIsolatedWorld(1210, [
      { code: `(${inspectPage.toString()})(${JSON.stringify(mode)},${JSON.stringify(arg)})` },
    ])
  const send = (method: string, options?: object) => wc.debugger.sendCommand(method, options)
  try {
    // A hidden window must first commit a document before the debugger can enable Runtime.
    await win.loadURL('about:blank')
    wc.debugger.attach()
    wc.debugger.on('message', (_event, method, data) => {
      if (method === 'Runtime.exceptionThrown') {
        unrelated = true
        const e = data.exceptionDetails
        report(`页面脚本异常 ${(e.exception?.description ?? e.text).split('\n')[0].slice(0, 140)}`)
      }
    })
    await send('Runtime.enable')
    await send('Page.setInterceptFileChooserDialog', { enabled: true })
    await send('Emulation.setDeviceMetricsOverride', { width, height, mobile, deviceScaleFactor: 1 })
    await send('Emulation.setTouchEmulationEnabled', { enabled: mobile })
    await win.loadURL(
      endpoints
        ? endpoints.web + endpoints.route
        : `${origin}/${item.file.split('/').map(encodeURIComponent).join('/')}`
    )
    await delay(100, undefined, { signal })
    let blockedByLayout = false
    for (const row of item.input) {
      const error = await act(row, probe, send, signal, mobile)
      if (error) {
        blockedByLayout = error.blockedByLayout === true
        report(error.error)
        break
      }
    }
    const errors = await untilReady<string[]>(
      () => probe('assert', item.expected),
      (list) => !list.length,
      signal
    )
    errors.forEach(report)
    await delay(120, undefined, { signal })
    // Hidden windows may still have the previous surface after a touch event.
    // Wait for the next paint and request a fresh compositor frame.
    await wc.executeJavaScriptInIsolatedWorld(1210, [
      {
        code: 'new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))',
      },
    ])
    const layout = await probe('layout', viewport)
    const image = await wc.capturePage(undefined, { stayHidden: true })
    const jpeg = image.toJPEG(82)
    ;(await probe('assert', item.expected)).forEach(report)
    if (blank(jpeg)) {
      unrelated = true
      report('截图为空白或整页近乎纯色')
    }
    const layoutOnly = issues.size === 0 && layout.length > 0
    layout.forEach(report)
    let detail: Buffer | undefined, inventory: { titles: string[]; overflow: boolean } | undefined
    if (Array.isArray(detailTitles) && !mobile) {
      const { bounds, titles, overflow } = (await probe('detail', detailTitles)) ?? {}
      if (titles) inventory = { titles, overflow: !!overflow }
      if (bounds) {
        const shot = await send('Page.captureScreenshot', {
          format: 'jpeg',
          quality: 90,
          clip: bounds,
          captureBeyondViewport: true,
          fromSurface: true,
        })
        if (shot.data?.length < 2500000) detail = Buffer.from(shot.data, 'base64')
      }
    }
    const artwork = inspectArtwork ? await probe('artwork', null) : undefined
    return {
      jpeg,
      blockedByLayout: blockedByLayout && !unrelated,
      layoutOnly: layoutOnly && !unrelated,
      inventory,
      ...(detail && { detail }),
      ...(artwork && { artwork }),
      issues: [...issues],
      resources: [...loaded],
      requests,
    }
  } catch (error) {
    signal.throwIfAborted()
    const reason = win.isDestroyed()
      ? '页面验收超时或渲染进程已退出'
      : (error instanceof Error ? error.message : String(error)).slice(0, 160)
    return { unavailable: true, issues: [`浏览器验收未完成 · ${reason}`] }
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
    if (!wc.isDestroyed() && wc.debugger.isAttached()) wc.debugger.detach()
    stop()
    if (!endpoints) ses.protocol.unhandle('https')
  }
}
