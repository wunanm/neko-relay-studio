import { randomBytes } from 'node:crypto'

export const previewScheme = 'neko-preview'
export const previewAddress = /^neko-preview:\/\/document\/[a-f0-9]{64}$/
const lifetime = 30_000
const limit = 8 * 1024 * 1024

// The desktop uses its own response policy. srcdoc and data: documents inherit
// their embedder's script policy, so local HTML is served as a separate document.
export const studioPolicy = [
  "default-src 'self'",
  "script-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'none'",
  "connect-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' blob: data:",
  "font-src 'self' data:",
  "media-src 'self' blob: data:",
  'frame-src neko-preview: http://127.0.0.1:* http://localhost:* https://127.0.0.1:* https://localhost:*',
].join('; ')

export function studioHeaders(
  response: Pick<
    Electron.OnHeadersReceivedListenerDetails,
    'webContentsId' | 'resourceType' | 'url' | 'responseHeaders'
  >,
  main: number,
  origin: string
) {
  if (
    !origin ||
    response.resourceType !== 'mainFrame' ||
    response.webContentsId !== main ||
    !response.url.startsWith(`${origin}/`)
  )
    return {}
  const headers = { ...response.responseHeaders }
  const key =
    Object.keys(headers).find((k) => k.toLowerCase() === 'content-security-policy') ??
    'Content-Security-Policy'
  headers[key] = [...(headers[key] ?? []), studioPolicy]
  return { responseHeaders: headers }
}

export function previewStore(origin: () => string) {
  let pending: { url: string; html: string; origin: string } | undefined
  let expiry: ReturnType<typeof setTimeout> | undefined
  function clear() {
    clearTimeout(expiry)
    expiry = undefined
    pending = undefined
  }
  function issue(html: unknown) {
    const owner = origin()
    if (
      !/^http:\/\/127\.0\.0\.1:\d+$/.test(owner) ||
      typeof html !== 'string' ||
      !html.startsWith('<!doctype html>') ||
      Buffer.byteLength(html) > limit
    )
      throw Error('静态预览不可用，请检查 HTML 内容或缩小文件。')
    clear()
    const url = `${previewScheme}://document/${randomBytes(32).toString('hex')}`
    pending = { url, html, origin: owner }
    expiry = setTimeout(clear, lifetime)
    expiry.unref()
    return url
  }
  function take(request: Pick<Request, 'method' | 'url'>) {
    const page = pending
    if (!page || request.method !== 'GET' || request.url !== page.url || origin() !== page.origin)
      return new Response(null, { status: 404 })
    clear()
    return new Response(page.html, {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': [
          "default-src 'none'",
          "base-uri 'none'",
          "form-action 'none'",
          "connect-src 'none'",
          `frame-ancestors ${page.origin}`,
          'sandbox allow-scripts',
          "script-src data: 'unsafe-inline'",
          "style-src data: 'unsafe-inline'",
          'img-src data: blob:',
          'font-src data:',
          'media-src data: blob:',
        ].join('; '),
      },
    })
  }
  return { issue, take, clear }
}

export async function confirmExternal(
  target: unknown,
  confirm: (options: Electron.MessageBoxOptions) => Promise<{ response: number }>,
  open: (href: string) => Promise<void>,
  valid: () => boolean
) {
  if (typeof target !== 'string' || target.length > 4096 || /[\p{Cc}\p{Cf}\\]/u.test(target))
    throw Error('无效链接')
  const url = new URL(target)
  const appLink = target === 'chatgpt://'
  if ((!appLink && !['http:', 'https:'].includes(url.protocol)) || url.username || url.password)
    throw Error('不允许打开该链接')
  const { response } = await confirm({
    type: 'question',
    message: appLink ? '打开 ChatGPT 应用？' : `在外部浏览器打开 ${url.host}？`,
    detail: url.href,
    buttons: ['取消', '打开'],
    cancelId: 0,
    defaultId: 0,
    noLink: true,
  })
  if (response === 1 && valid()) await open(url.href)
}

type WindowContext = { appBaseUrl: string; protection: string; sessionToken: string }
export function allowedNavigation(
  target: string,
  main: boolean,
  { appBaseUrl, protection }: Pick<WindowContext, 'appBaseUrl' | 'protection'>
) {
  if (!appBaseUrl) return main && !!protection && target === protection
  if (main) return target.startsWith(`${appBaseUrl}/`)
  if (previewAddress.test(target) || target === 'about:blank') return true
  try {
    const url = new URL(target)
    return (
      ['http:', 'https:'].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      ['127.0.0.1', 'localhost'].includes(url.hostname) &&
      url.port !== new URL(appBaseUrl).port
    )
  } catch {
    return false
  }
}

// Electron webRequest handlers are session-wide. Do not silently replace
// the active window's policy if another Studio window is ever introduced.
const studioSessions = new WeakSet<Electron.Session>()
export function installStudioPolicy(
  wc: Electron.WebContents,
  previews: ReturnType<typeof previewStore>,
  context: () => WindowContext
) {
  const ses = wc.session
  if (studioSessions.has(ses)) throw Error('当前会话已绑定工作台窗口')
  ses.protocol.handle(previewScheme, previews.take)
  studioSessions.add(ses)
  const denyDownload = (event: { preventDefault: () => void }) => event.preventDefault()
  ses.webRequest.onHeadersReceived((response, reply) =>
    reply(studioHeaders(response, wc.id, context().appBaseUrl))
  )
  wc.on('did-start-navigation', (event) => {
    if (event.isMainFrame) previews.clear()
  })
  wc.once('destroyed', () => {
    previews.clear()
    ses.webRequest.onHeadersReceived(null)
    ses.webRequest.onBeforeSendHeaders(null)
    ses.protocol.unhandle(previewScheme)
    ses.removeListener('will-download', denyDownload)
    studioSessions.delete(ses)
  })
  ses.setPermissionCheckHandler(() => false)
  ses.setPermissionRequestHandler((_wc, _permission, reply) => reply(false))
  ses.on('will-download', denyDownload)
  // Add the capability in the main process, only for the trusted top frame.
  // No secret is exposed through preload, storage, URLs or preview frames.
  ses.webRequest.onBeforeSendHeaders((details, respond) => {
    const { appBaseUrl, sessionToken } = context()
    const headers = details.requestHeaders
    for (const key in headers) if (key.toLowerCase() === 'x-neko-session') delete headers[key]
    if (
      appBaseUrl &&
      details.url.startsWith(`${appBaseUrl}/api/`) &&
      details.webContentsId === wc.id &&
      details.frame === wc.mainFrame &&
      wc.getURL().startsWith(`${appBaseUrl}/`) &&
      (!details.initiatorOrigin || details.initiatorOrigin === appBaseUrl)
    )
      headers['X-Neko-Session'] = sessionToken
    respond({ requestHeaders: headers })
  })
  function guard(event: Electron.WebContentsWillFrameNavigateEventParams & { preventDefault: () => void }) {
    const source = event.initiator
    const destination = previewAddress.test(event.url)
    // A static preview may run its own local scripts, but may never turn
    // itself into a network client by navigating to a development server.
    if (
      source?.url.startsWith(`${previewScheme}:`) ||
      event.frame?.url.startsWith(`${previewScheme}:`) ||
      (destination &&
        ((source && source !== wc.mainFrame) || (event.frame && event.frame.parent !== wc.mainFrame))) ||
      !allowedNavigation(event.url, event.isMainFrame, context())
    )
      event.preventDefault()
  }
  wc.on('will-frame-navigate', guard)
  wc.on('will-redirect', guard)
  wc.setWindowOpenHandler(() => ({ action: 'deny' }))
}
