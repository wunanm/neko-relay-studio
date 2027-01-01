import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow, dialog, ipcMain, protocol, shell } from 'electron'
import { type DesktopAction, desktopInvoke, desktopPush } from '../packages/protocol/index.mts'
import { registerPicker } from './elementPicker.mts'
import { discardWarmEngine, launchEngine, warmEngine } from './engineHost.mts'
import { engineEnvironment, offlinePage, recoveryPolicy } from './engineRecovery.mts'
import { maintenance } from './maintenance.mts'
import { watchPreviewFailures } from './previewFailure.mts'
import { desktopProfile, desktopStartup } from './startupPolicy.mts'
import { terminalPosition } from './terminalPosition.mts'
import { terminals } from './terminals.mts'

import { confirmExternal, installStudioPolicy, previewScheme, previewStore } from './windowPolicy.mts'

const { ready, markBoot, milestonesMs } = desktopStartup(app)

protocol.registerSchemesAsPrivileged([
  { scheme: previewScheme, privileges: { standard: true, secure: true } },
])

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
const previews = previewStore(() => appBaseUrl)

// All desktop entry points share the same profile, origin policy and instance lock.
const configuredProfile = process.env.NEKO_HOME || path.join(app.getPath('appData'), 'Neko Relay Studio')
const profile = desktopProfile(configuredProfile)
app.setPath('userData', profile)
app.setPath('sessionData', profile)
// Keep native crash reports local and separate across production and verification profiles.
const crashDirectory = path.join(profile, 'CrashReports')
mkdirSync(crashDirectory, { recursive: true, mode: 0o700 })
app.setPath('crashDumps', crashDirectory)
app.setName('Neko Relay Studio')
const hiddenCheck = !!process.env.NEKO_HOME && process.env.NEKO_VERIFY_WINDOW === 'hidden'
if (process.platform === 'win32' && configuredProfile !== profile) process.env.NEKO_HOME = profile
let sessionToken =
  hiddenCheck && /^[a-f0-9]{64}$/.test(process.env.NEKO_TEST_SESSION ?? '')
    ? (process.env.NEKO_TEST_SESSION ?? randomBytes(32).toString('hex'))
    : randomBytes(32).toString('hex')
delete process.env.NEKO_TEST_SESSION
const engineEnv = engineEnvironment(process.env)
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

const pushVersion = { phoneChanged: 0, maintenanceChanged: 0 }
async function pushStatus(name: keyof typeof pushVersion) {
  const seq = ++pushVersion[name]
  const target = mainWindow?.webContents,
    origin = appBaseUrl
  if (!target || target.isDestroyed() || !origin || !target.getURL().startsWith(`${origin}/`)) return
  try {
    const result =
      name === 'phoneChanged'
        ? await activeEngine().desktopPhone({ action: 'status' })
        : await care.run({ action: 'status' })
    if (
      seq !== pushVersion[name] ||
      target.isDestroyed() ||
      target !== mainWindow?.webContents ||
      origin !== appBaseUrl ||
      !target.getURL().startsWith(`${origin}/`)
    )
      return
    target.send(`desktop:${name}`, desktopPush(name, result))
  } catch {
    /* Closing or restarting. A newly mounted panel reads its own snapshot. */
  }
}
const recovery = recoveryPolicy()
let protection = ''
async function protect(restarting: boolean) {
  if (quitting || !mainWindow || mainWindow.isDestroyed()) return
  appBaseUrl = ''
  protection = offlinePage(restarting)
  await mainWindow.loadURL(protection)
  if (!hiddenCheck) mainWindow.show()
}
async function stopRecoveredEngine() {
  const engine = embeddedServer
  embeddedServer = null
  await engine?.shutdown().catch(() => {})
}
let maintenanceReady: Promise<unknown> | undefined
async function openEnginePage() {
  const origin = appBaseUrl
  const engine = embeddedServer
  if (!origin || !engine || quitting) return false
  try {
    await activeWindow().loadURL(`${origin}/`)
  } catch (error) {
    if (quitting || engine !== embeddedServer || appBaseUrl !== origin) return false
    throw error
  }
  if (quitting || engine !== embeddedServer || appBaseUrl !== origin) return false
  if (!hiddenCheck) activeWindow().show()
  maintenanceReady ??= Promise.resolve(care.ready())
  await maintenanceReady
  return !quitting && engine === embeddedServer && appBaseUrl === origin
}
async function recover(instance: number) {
  if (quitting) return
  const action = recovery.lost(instance)
  if (action === 'ignore') return
  // Revoke the stale origin synchronously, including the HTTP session header.
  previews.clear()
  appBaseUrl = ''
  embeddedServer = null
  terminal.close()
  sessionToken = randomBytes(32).toString('hex')
  try {
    await protect(action === 'restart')
    if (quitting) return
    if (action === 'protect') {
      if (hiddenCheck || !mainWindow || mainWindow.isDestroyed()) return
      const owner = mainWindow
      const { response } = await dialog.showMessageBox(owner, {
        type: 'warning',
        message: '任务引擎再次断开，已暂停任务操作',
        detail: '安全重连只会启动引擎，不会重发操作。请先核对写回记录和费用，再决定是否继续任务。',
        buttons: ['保持暂停', '安全重连'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      })
      if (
        quitting ||
        owner.isDestroyed() ||
        owner !== mainWindow ||
        embeddedServer ||
        appBaseUrl ||
        !recovery.reconnect(instance, response === 1)
      )
        return
      await protect(true)
      if (quitting || owner.isDestroyed()) return
    }
    const pending = ensureBackendRunning()
    starting = pending
    try {
      await pending
    } finally {
      if (starting === pending) starting = undefined
    }
    if (!(await openEnginePage())) return
    if (hiddenCheck) console.info(`[neko] recovered ${appBaseUrl}`)
  } catch {
    if (quitting) return
    await protect(false).catch(() => {})
    await stopRecoveredEngine()
  }
}
async function ensureBackendRunning() {
  const instance = recovery.begin()
  const env = engineEnv()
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
  let warningVisible = false
  const engine = await launchEngine({
    profile,
    env,
    sessionToken,
    pythonExecutable,
    pickAcp,
    phoneChanged() {
      void pushStatus('phoneChanged')
    },
    stalled() {
      if (
        hiddenCheck ||
        quitting ||
        warningVisible ||
        !mainWindow ||
        mainWindow.isDestroyed() ||
        !recovery.available(instance)
      )
        return
      warningVisible = true
      void dialog
        .showMessageBox(mainWindow, {
          type: 'warning',
          message: '任务引擎暂时没有响应',
          detail: '操作可能仍在执行。请先等待连接恢复，再核对任务进度和费用，避免重复提交。',
          buttons: ['知道了'],
        })
        .catch(() => {})
        .finally(() => {
          warningVisible = false
        })
    },
    failed() {
      void recover(instance)
    },
  })
  if (!recovery.available(instance)) return
  embeddedServer = engine
  protection = ''
  if (hiddenCheck && process.env.NEKO_SIMULATION === '1')
    console.info(`[neko] engine pid ${engine.enginePid}`)
  appBaseUrl = `http://127.0.0.1:${activeEngine().port}`
}

function desktopOnly<T>(name: DesktopAction, handler: (body: T) => unknown) {
  return (event: Electron.IpcMainInvokeEvent, body: T) => {
    if (
      !appBaseUrl ||
      !mainWindow ||
      mainWindow.isDestroyed() ||
      event.sender !== mainWindow.webContents ||
      event.senderFrame !== mainWindow.webContents.mainFrame ||
      new URL(event.senderFrame.url).origin !== appBaseUrl
    )
      throw Error('请在 Neko 主窗口操作')
    return desktopInvoke(name, body, () => handler(body))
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
      mainWindow.webContents.send('desktop:terminalOutput', desktopPush('terminalOutput', data))
  }
)

let care: ReturnType<typeof maintenance>
async function prepareMaintenance(waitForReady?: () => Promise<void>) {
  const releaseFile = path.join(__dirname, 'release.json')
  const config = existsSync(releaseFile) ? JSON.parse(readFileSync(releaseFile, 'utf8')) : undefined
  if (config && (config.platform ?? 'win32-x64') !== `${process.platform}-${process.arch}`)
    throw Error('更新通道与平台不匹配。')
  const receipt = path.join(path.dirname(process.execPath), 'neko-source.txt')
  const origin = existsSync(receipt) ? readFileSync(receipt, 'utf8').trim() : undefined
  care = maintenance({
    onChange() {
      void pushStatus('maintenanceChanged')
    },
    profile,
    configuredProfile,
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
  await care.beforeStart(waitForReady)
}

function registerIpcHandlers() {
  ipcMain.handle('desktop:maintenance', desktopOnly('maintenance', care.run))
  ipcMain.handle(
    'desktop:extensions',
    desktopOnly('extensions', (body) => activeEngine().desktopExtensions(body))
  )
  ipcMain.handle(
    'desktop:phone',
    desktopOnly('phone', (body) => activeEngine().desktopPhone(body))
  )
  ipcMain.handle(
    'desktop:project',
    desktopOnly('project', (body) => activeEngine().desktopProject(body))
  )
  ipcMain.handle(
    'desktop:members',
    desktopOnly('members', (body) => activeEngine().members(body))
  )
  ipcMain.handle('desktop:terminalPosition', desktopOnly('terminalPosition', terminalPosition(profile)))
  ipcMain.handle('desktop:terminal', desktopOnly('terminal', terminal.invoke))
  registerPicker(
    ipcMain,
    () => activeWindow(),
    () => appBaseUrl
  )
  ipcMain.handle(
    'desktop:pickDirectory',
    desktopOnly('pickDirectory', async () => {
      const result = await dialog.showOpenDialog(activeWindow(), {
        title: '选择 Neko 项目目录',
        properties: ['openDirectory', 'createDirectory'],
      })
      if (result.canceled || !result.filePaths?.length) {
        return null
      }
      return result.filePaths[0]
    })
  )

  ipcMain.handle('desktop:previewDocument', desktopOnly('previewDocument', previews.issue))
  ipcMain.handle(
    'desktop:openExternal',
    desktopOnly('openExternal', async (targetUrl) => {
      const owner = activeWindow(),
        engine = embeddedServer,
        origin = appBaseUrl
      await confirmExternal(
        targetUrl,
        (options) => dialog.showMessageBox(owner, options),
        (href) => shell.openExternal(href),
        () =>
          !quitting &&
          !owner.isDestroyed() &&
          mainWindow === owner &&
          engine === embeddedServer &&
          origin === appBaseUrl &&
          owner.webContents.getURL().startsWith(`${origin}/`)
      )
    })
  )
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    show: false,
    width: 1380,
    height: 860,
    minWidth: 760,
    minHeight: 620,
    title: 'neko',
    icon: ICON_PATH,
    backgroundColor: '#0f0d14',
    autoHideMenuBar: true,
    ...(process.platform === 'darwin'
      ? { titleBarStyle: 'hiddenInset' as const }
      : process.platform === 'win32'
        ? {
            titleBarStyle: 'hidden' as const,
            titleBarOverlay: { color: '#120f18', symbolColor: '#b6acc2', height: 34 },
          }
        : {}),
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
  installStudioPolicy(wc, previews, () => ({ appBaseUrl, protection, sessionToken }))
  mainWindow.on('closed', () => terminal.close())
  watchPreviewFailures(wc)
}

let starting: Promise<void> | undefined
app.once('will-quit', discardWarmEngine)
if (gotLock)
  ready(prepareMaintenance, warmEngine)
    .then(async () => {
      app.setAppUserModelId('com.gemineko.relay.studio')
      // Prepare Chromium and the engine concurrently. No navigation or session
      // credential is allowed until the loopback listener owns its actual port.
      starting = ensureBackendRunning()
      try {
        createMainWindow()
        markBoot('window')
        await starting
        markBoot('engine')
      } catch (error) {
        await starting.catch(() => {})
        throw error
      } finally {
        starting = undefined
      }
      if (quitting) return
      registerIpcHandlers()
      markBoot('navigation')
      if (!(await openEnginePage())) return
      markBoot('loaded')
      console.info(`[neko] ready ${appBaseUrl}`)
      if (hiddenCheck && process.env.NEKO_SIMULATION === '1' && process.env.NEKO_VERIFY_BUDGET === '1') {
        const { measureStartup } = await import('./startupProbe.mts')
        await measureStartup(
          app,
          activeWindow().webContents,
          appBaseUrl,
          activeEngine(),
          milestonesMs,
          markBoot
        )
        app.quit()
      }
    })
    .catch(async (error) => {
      discardWarmEngine()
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
