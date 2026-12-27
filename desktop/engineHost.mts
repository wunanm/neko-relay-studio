import { writeFile } from 'node:fs/promises'
import { X509Certificate } from 'node:crypto'
import { Worker } from 'node:worker_threads'
import { utilityProcess, net, safeStorage, dialog } from 'electron'
import { fileURLToPath } from 'node:url'
import { rpcPeer } from './enginePort.mts'
import { localDirectoryTarget, type DirectoryReply } from './terminalDirectories.mts'
import { runBrowserCase, type BrowserCase } from './browserAcceptance.mts'

type Launch = {
  profile: string
  env: NodeJS.ProcessEnv
  sessionToken: string
  pythonExecutable?: string
  pickAcp: () => Promise<string | undefined>
  failed: () => void
}
export type StartOptions = Omit<Launch, 'pickAcp' | 'failed'> & {
  available: boolean
  backend?: string
  online: boolean
}
export async function launchEngine({
  profile,
  env,
  sessionToken,
  pythonExecutable,
  pickAcp,
  failed,
}: Launch) {
  // Only the trusted host engine moves. Untrusted code, renderers, CLI and tool
  // processes retain their own isolation. Keep the process host for diagnostics.
  const entry = new URL('./engineProcess.mts', import.meta.url)
  const workerEnv = { ...process.env }
  if (process.platform === 'win32') {
    // Worker copies on Windows use case-sensitive keys, unlike the main process.
    for (const name of [
      'PATH',
      'SystemRoot',
      'WINDIR',
      'COMSPEC',
      'USERPROFILE',
      'APPDATA',
      'LOCALAPPDATA',
      'TEMP',
      'TMP',
    ]) {
      const value = process.env[name]
      if (value !== undefined) workerEnv[name] = env[name] = value
    }
  }
  const child =
    process.platform === 'win32' && process.env.NEKO_ENGINE_PROCESS !== '1'
      ? new Worker(entry, { env: workerEnv, execArgv: [], name: 'Neko Engine' })
      : utilityProcess.fork(fileURLToPath(entry), [], { serviceName: 'Neko Engine' })
  function stop() {
    if (child instanceof Worker) void child.terminate()
    else child.kill()
  }
  const peer = rpcPeer<{
    pickAcp: []
    certificate: [string]
    encrypt: [string]
    decrypt: [Uint8Array]
    browser: [Omit<BrowserCase, 'signal'>]
  }>((message) => child.postMessage(message), {
    pickAcp,
    certificate: async ([cert]) => {
      const parsed = new X509Certificate(cert)
      if (!parsed.ca || !parsed.subject.startsWith('CN=Neko LAN ')) throw Error('无效的本机证书')
      const result = await dialog.showSaveDialog({
        title: '导出 Neko 本机公有证书',
        defaultPath: 'Neko-LAN.crt',
        filters: [{ name: '证书', extensions: ['crt'] }],
      })
      if (!result.canceled && result.filePath) await writeFile(result.filePath, parsed.raw, { flag: 'wx' })
    },
    encrypt: ([text]) => safeStorage.encryptString(text),
    decrypt: ([cipher]) => safeStorage.decryptString(Buffer.from(cipher)),
    browser: ([options], signal) => runBrowserCase({ ...options, signal }),
  })
  let stopping = false,
    started = false,
    online = net.isOnline()
  if (child instanceof Worker) {
    child.on('message', peer.receive)
    child.once('error', () => peer.close())
  } else child.on('message', peer.receive)
  const monitor = setInterval(() => {
    const next = net.isOnline()
    if (next === online || stopping) return
    online = next
    void peer.call('online', [online]).catch(() => {})
  }, 2500)
  monitor.unref()
  const exited = new Promise((resolve) => {
    const onExit = (code: number) => {
      clearInterval(monitor)
      peer.close()
      resolve(code)
      if (started && !stopping) failed()
    }
    if (child instanceof Worker) child.once('exit', onExit)
    else child.once('exit', onExit)
  })
  const backend = safeStorage.getSelectedStorageBackend?.()
  try {
    const token = AbortSignal.timeout(60000)
    const port = await peer.call<number>(
      'start',
      [
        {
          profile,
          env,
          sessionToken,
          pythonExecutable,
          online,
          backend,
          available: safeStorage.isEncryptionAvailable(),
        },
      ],
      token
    )
    started = true
    async function shutdown() {
      if (stopping) return exited
      stopping = true
      clearInterval(monitor)
      try {
        await peer.call('shutdown', [], AbortSignal.timeout(30000))
      } finally {
        stop()
        await exited
      }
    }
    return {
      port,
      shutdown,
      workspaceDirectory: async (id: string, callId: string) =>
        localDirectoryTarget(await peer.call<DirectoryReply>('workspaceDirectory', [id, callId]), (token) =>
          peer.call<void>('releaseDirectory', [token])
        ),
      maintenanceIdle: () => peer.call('maintenanceIdle'),
      desktopExtensions: (body: unknown) => peer.call('extensions', [body]),
      desktopProject: (body: unknown) => peer.call('project', [body]),
      desktopPhone: (body: unknown) => peer.call('phone', [body]),
      members: (body: unknown) => peer.call('members', [body]),
    }
  } catch (e) {
    stopping = true
    clearInterval(monitor)
    stop()
    await exited
    throw e
  }
}
