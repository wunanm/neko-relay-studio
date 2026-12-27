import { randomBytes } from 'node:crypto'
import { launchEngine } from './engineHost.mts'
import { watchPreviewFailures } from './previewFailure.mts'
import { registerPicker } from './elementPicker.mts'
import { mkdirSync, existsSync, readFileSync } from 'node:fs'
import { maintenance } from './maintenance.mts'
import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { terminalPosition } from './terminalPosition.mts'
import { terminals } from './terminals.mts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ICON_PATH = path.join(__dirname, process.platform === 'win32' ? 'app.ico' : 'app-dock.png')

let mainWindow: BrowserWindow | undefined
let embeddedServer: Awaited<ReturnType<typeof launchEngine>> | null = null
function activeWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) throw Error('请在 Neko 主窗口操作')
  return mainWindow
}
function activeEngine() {
  if (!embeddedServer) throw Error('Neko 后台尚未启动')
  return embeddedServer
}
let appBaseUrl = ''

// All desktop entry points share the same profile, origin policy and instance lock.
const profile = process.env.NEKO_HOME || path.join(app.getPath('appData'), 'Neko Relay Studio')
if (!path.isAbsolute(profile)) throw new Error('NEKO_HOME 需要指定绝对路径')
mkdirSync(profile, { recursive: true, mode: 0o700 })
app.setPath('userData', profile)
app.setPath('sessionData', profile)
// Keep native crash reports local and separate across production and verification profiles.
const crashDirectory = path.join(profile, 'CrashReports')
mkdirSync(crashDirectory, { recursive: true, mode: 0o700 })
app.setPath('crashDumps', crashDirectory)
app.setName('Neko Relay Studio')
const hiddenCheck = !!process.env.NEKO_HOME && process.env.NEKO_VERIFY_WINDOW === 'hidden'
const sessionToken =
  hiddenCheck && /^[a-f0-9]{64}$/.test(process.env.NEKO_TEST_SESSION ?? '')
    ? (process.env.NEKO_TEST_SESSION ?? randomBytes(32).toString('hex'))
    : randomBytes(32).toString('hex')
delete process.env.NEKO_TEST_SESSION
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })
}

async function ensureBackendRunning() {
  const env = { NEKO_CODEX_ENABLED: '1', NEKO_BAILIAN_ENABLED: '1', NEKO_AGY_ENABLED: '1', ...process.env }
  delete process.env.NEKO_WEBHOOKS
  delete process.env.NEKO_WORKER_TOKEN
  async function pickAcp() {
    const { canceled, filePaths } = await dialog.showOpenDialog(activeWindow(), {
      title: '选择可信的本机工友程序',
      properties: ['openFile'],
      ...(process.platform === 'win32' && { filters: [{ name: '应用程序', extensions: ['exe'] }] }),
    })
    if (canceled) return
    if (process.platform === 'win32' && !/^[a-z]:[\\/].+\.exe$/i.test(filePaths[0]))
      throw Error('请选择本机 .exe 应用程序。')
    return filePaths[0]
  }
  // Opt in only via the launch environment, never a project manifest or task body.
  const python = process.env.NEKO_PYTHON_EXECUTABLE
  const pythonExecutable =
    python && path.isAbsolute(python) && (process.platform !== 'win32' || /\.exe$/i.test(python))
      ? python
      : undefined
  embeddedServer = await launchEngine({
    profile,
    env,
    sessionToken,
    pythonExecutable,
    pickAcp,
    failed() {
      if (!hiddenCheck) dialog.showErrorBox('Neko 后台已退出', '请重新打开 Neko，核对未完成的任务。')
      app.quit()
    },
  })
  appBaseUrl = `http://127.0.0.1:${activeEngine().port}`
}

function desktopOnly<T>(handler: (body: T) => unknown) {
  return (event: Electron.IpcMainInvokeEvent, body: T) => {
    if (
      !mainWindow ||
      mainWindow.isDestroyed() ||
      event.sender !== mainWindow.webContents ||
      event.senderFrame !== mainWindow.webContents.mainFrame ||
      new URL(event.senderFrame.url).origin !== appBaseUrl
    )
      throw Error('请在 Neko 主窗口操作')
    return handler(body)
  }
}

const terminal = terminals(
  (id, callId) => activeEngine().workspaceDirectory(id, callId),
  (data) => {
    if (
      mainWindow &&
      !mainWindow.isDestroyed() &&
      mainWindow.webContents.getURL().startsWith(`${appBaseUrl}/`)
    )
      mainWindow.webContents.send('desktop:terminalOutput', data)
  }
)

let care: ReturnType<typeof maintenance>
async function prepareMaintenance() {
  const releaseFile = path.join(__dirname, 'release.json')
  const config = existsSync(releaseFile) ? JSON.parse(readFileSync(releaseFile, 'utf8')) : undefined
  if (config && (config.platform ?? 'win32-x64') !== `${process.platform}-${process.arch}`)
    throw Error('更新通道与平台不匹配。')
  const receipt = path.join(path.dirname(process.execPath), 'neko-source.txt')
  const origin = existsSync(receipt) ? readFileSync(receipt, 'utf8').trim() : undefined
  care = maintenance({
    profile,
    version: app.getVersion(),
    config,
    origin,
    exe: process.execPath,
    async pick(kind) {
      const file = kind === 'package'
      const { canceled, filePaths } = await dialog.showOpenDialog(activeWindow(), {
        title: file
          ? '选择 .update.json 签名清单'
          : kind === 'model'
            ? '选择包含 model_quantized.onnx 和 ort-wasm-simd-threaded.wasm 的目录'
            : kind === 'data'
              ? '选择旧版 Neko 配置目录或 data 目录'
              : '选择包含 latest.json 的更新目录',
        properties: [file ? 'openFile' : 'openDirectory'],
        ...(file && { filters: [{ name: '更新清单', extensions: ['json'] }] }),
      })
      return !canceled && filePaths[0]
    },
    async confirm(detail) {
      const { response } = await dialog.showMessageBox(activeWindow(), {
        type: 'warning',
        message: '备份后关闭并重启 Neko？',
        detail: `${detail}\n操作前将备份当前任务。请保存草稿并结束终端操作，手机共享也会断开。`,
        buttons: ['取消', '备份并重启'],
        defaultId: 0,
        cancelId: 0,
      })
      return response === 1
    },
    openFolder: (dir) => shell.openPath(dir),
    idle: () => activeEngine().maintenanceIdle(),
    shutdown: async () => {
      terminal.close()
      await activeEngine().shutdown()
      embeddedServer = null
    },
    quit: () => app.quit(),
    relaunch: () => {
      app.relaunch()
      app.quit()
    },
  })
  await care.beforeStart()
}

function registerIpcHandlers() {
  ipcMain.handle('desktop:maintenance', desktopOnly(care.run))
  ipcMain.handle(
    'desktop:extensions',
    desktopOnly((body) => activeEngine().desktopExtensions(body))
  )
  ipcMain.handle(
    'desktop:phone',
    desktopOnly((body) => activeEngine().desktopPhone(body))
  )
  ipcMain.handle(
    'desktop:project',
    desktopOnly((body) => activeEngine().desktopProject(body))
  )
  ipcMain.handle(
    'desktop:members',
    desktopOnly((body) => activeEngine().members(body))
  )
  ipcMain.handle('desktop:terminalPosition', desktopOnly(terminalPosition(profile)))
  ipcMain.handle('desktop:terminal', desktopOnly(terminal.invoke))
  registerPicker(
    ipcMain,
    () => activeWindow(),
    () => appBaseUrl
  )
  ipcMain.handle(
    'desktop:pickDirectory',
    desktopOnly(async () => {
      const result = await dialog.showOpenDialog(activeWindow(), {
        title: '选择猫猫 × GPT小姐共用的本地项目目录',
        properties: ['openDirectory', 'createDirectory'],
      })
      if (result.canceled || !result.filePaths?.length) {
        return null
      }
      return result.filePaths[0]
    })
  )

  ipcMain.handle(
    'desktop:openExternal',
    desktopOnly(async (targetUrl) => {
      if (typeof targetUrl !== 'string') throw Error('无效链接')
      const url = new URL(targetUrl)
      if (
        (!['http:', 'https:'].includes(url.protocol) && targetUrl !== 'chatgpt://') ||
        url.username ||
        url.password
      )
        throw Error('不允许打开该链接')
      await shell.openExternal(url.href)
    })
  )
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    show: false,
    width: 1380,
    height: 860,
    minWidth: 960,
    minHeight: 620,
    title: 'neko',
    icon: ICON_PATH,
    backgroundColor: '#0f0d14',
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#120f18',
      symbolColor: '#b6acc2',
      height: 34,
    },
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
      allowRunningInsecureContent: false,
      navigateOnDragDrop: false,
      nodeIntegration: false,
    },
  })

  const wc = mainWindow.webContents
  const ses = wc.session
  ses.setPermissionCheckHandler(() => false)
  ses.setPermissionRequestHandler((_wc, _permission, reply) => reply(false))
  ses.on('will-download', (event) => event.preventDefault())
  // Add the capability in the main process, only for the trusted top frame.
  // No secret is exposed through preload, storage, URLs or preview frames.
  ses.webRequest.onBeforeSendHeaders((details, respond) => {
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
  const allowed = (target: string, main: boolean) => {
    if (!appBaseUrl) return false
    if (main) return target.startsWith(`${appBaseUrl}/`)
    if (target === 'about:srcdoc' || target === 'about:blank') return true
    try {
      const url = new URL(target)
      return (
        ['http:', 'https:'].includes(url.protocol) &&
        !url.username &&
        !url.password &&
        ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
        url.port !== new URL(appBaseUrl).port
      )
    } catch {
      return false
    }
  }
  wc.on('will-frame-navigate', (event) => {
    if (!allowed(event.url, event.isMainFrame)) event.preventDefault()
  })
  wc.on('will-redirect', (event, url, _, main) => {
    if (!allowed(url, main)) event.preventDefault()
  })
  mainWindow.on('closed', () => terminal.close())
  watchPreviewFailures(wc)
  wc.setWindowOpenHandler(() => ({ action: 'deny' }))
}

let starting: Promise<void> | undefined
if (gotLock)
  app
    .whenReady()
    .then(async () => {
      app.setAppUserModelId('com.gemineko.relay.studio')
      await prepareMaintenance()
      // Prepare Chromium and the engine concurrently. No navigation or session
      // credential is allowed until the loopback listener owns its actual port.
      starting = ensureBackendRunning()
      try {
        createMainWindow()
        await starting
      } catch (error) {
        await starting.catch(() => {})
        throw error
      } finally {
        starting = undefined
      }
      if (quitting) return
      registerIpcHandlers()
      await activeWindow().loadURL(`${appBaseUrl}/`)
      if (quitting) return
      if (!hiddenCheck) activeWindow().show()
      await care.ready()
      console.info(`[neko] ready ${appBaseUrl}`)
      if (hiddenCheck && process.env.NEKO_SIMULATION === '1' && process.env.NEKO_VERIFY_BUDGET === '1') {
        const { measureStartup } = await import('./startupProbe.mts')
        await measureStartup(app, activeWindow().webContents, appBaseUrl)
        app.quit()
      }
    })
    .catch(async (error) => {
      if (quitting) return
      if (hiddenCheck) console.error(error)
      else dialog.showErrorBox('Neko 启动失败', error.message)
      await embeddedServer?.shutdown().catch(() => {})
      await care?.failed().catch(() => {})
      app.quit()
    })

let quitting: Promise<void> | undefined
app.on('window-all-closed', () => app.quit())
app.on('before-quit', (event) => {
  if (!embeddedServer && !starting) return
  event.preventDefault()
  if (quitting) return
  quitting = Promise.resolve()
    .then(async () => {
      await starting?.catch(() => {})
      care?.close()
      terminal.close()
      await embeddedServer?.shutdown()
    })
    .catch(() => console.warn('关闭时有未完成操作'))
    .finally(() => {
      embeddedServer = null
      app.quit()
    })
})
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => app.quit())
