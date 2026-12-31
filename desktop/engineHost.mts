import { X509Certificate } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dialog, net, safeStorage, utilityProcess } from 'electron'
import type { BrowserCase } from './browserAcceptance.mts'
import { rpcPeer } from './enginePort.mts'
import { watchHeartbeat } from './engineRecovery.mts'
import { forkEngine, standaloneEngine } from './engineTransport.mts'
import type { EngineSample } from './startupProbe.mts'
import { type DirectoryReply, localDirectoryTarget } from './terminalDirectories.mts'

const entry = fileURLToPath(new URL('./engineProcess.mts', import.meta.url))
let prepared: ReturnType<typeof forkEngine> | undefined

// Load the process only after the installed tree and any pending restore were
// checked. No session token, data file or start command until Electron is ready.
export function warmEngine() {
  if (process.platform !== 'win32' || prepared) return
  prepared = forkEngine(entry)
}

export function discardWarmEngine() {
  prepared?.kill()
  prepared = undefined
}

function takeEngine() {
  if (!standaloneEngine()) return utilityProcess.fork(entry, [], { serviceName: 'Neko Engine' })
  const child = prepared ?? forkEngine(entry)
  prepared = undefined
  return child
}

type Launch = {
  profile: string
  env: NodeJS.ProcessEnv
  sessionToken: string
  pythonExecutable?: string
  pickAcp: () => Promise<string | undefined>
  phoneChanged?: () => void
  stalled: () => void
  failed: () => void
}
export type StartOptions = Omit<Launch, 'pickAcp' | 'failed' | 'phoneChanged' | 'stalled'> & {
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
  phoneChanged,
  stalled,
  failed,
}: Launch) {
  // Until these queries succeed, the preloaded child must remain available
  // to discardWarmEngine on a failed Electron startup.
  let online = net.isOnline()
  const backend = safeStorage.getSelectedStorageBackend?.()
  const child = takeEngine()
  function stop() {
    child.kill()
  }
  const peer = rpcPeer<{
    phoneChanged: []
    pickAcp: []
    certificate: [string]
    encrypt: [string]
    decrypt: [Uint8Array]
    browser: [Omit<BrowserCase, 'signal'>]
  }>((message) => child.postMessage(message), {
    phoneChanged: () => phoneChanged?.(),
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
    browser: async ([options], signal) => {
      const { runBrowserCase } = await import('./browserAcceptance.mts')
      return runBrowserCase({ ...options, signal })
    },
  })
  let stopping = false,
    started = false
  child.on('message', peer.receive)
  const monitor = setInterval(() => {
    const next = net.isOnline()
    if (next === online || stopping) return
    online = next
    void peer.call('online', [online]).catch(() => {})
  }, 2500)
  monitor.unref()
  let stopHeartbeat: (() => void) | undefined
  const exited = new Promise((resolve) => {
    const onExit = (code: number) => {
      clearInterval(monitor)
      stopHeartbeat?.()
      peer.close()
      resolve(code)
      if (started && !stopping) failed()
    }
    child.once('exit', onExit)
  })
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
    stopHeartbeat = watchHeartbeat((signal) => peer.call('heartbeat', [], signal), stalled)
    async function shutdown() {
      if (stopping) return exited
      stopping = true
      stopHeartbeat?.()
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
      enginePid: child.pid,
      workingSet: () => peer.call<EngineSample>('workingSet', [], AbortSignal.timeout(2000)),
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
