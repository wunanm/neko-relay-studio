import { writeFile } from 'node:fs/promises'
import { X509Certificate } from 'node:crypto'
import { utilityProcess, net, safeStorage, dialog } from 'electron'
import { fileURLToPath } from 'node:url'
import { rpcPeer } from './enginePort.mjs'
import { runBrowserCase, type BrowserCase } from './browserAcceptance.mjs'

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
  const child = utilityProcess.fork(fileURLToPath(new URL('./engineProcess.mjs', import.meta.url)), [], {
    serviceName: 'Neko Engine',
  })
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
  child.on('message', peer.receive)
  const monitor = setInterval(() => {
    const next = net.isOnline()
    if (next === online || stopping) return
    online = next
    void peer.call('online', [online]).catch(() => {})
  }, 2500)
  monitor.unref()
  const exited = new Promise((resolve) =>
    child.once('exit', (code) => {
      clearInterval(monitor)
      peer.close()
      resolve(code)
      if (started && !stopping) failed()
    })
  )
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
        child.kill()
        await exited
      }
    }
    return {
      port,
      shutdown,
      workspaceDirectory: (id: string, callId: string) =>
        peer.call<import('./terminals.mjs').TerminalDirectory>('workspaceDirectory', [id, callId]),
      maintenanceIdle: () => peer.call('maintenanceIdle'),
      desktopExtensions: (body: unknown) => peer.call('extensions', [body]),
      desktopProject: (body: unknown) => peer.call('project', [body]),
      desktopPhone: (body: unknown) => peer.call('phone', [body]),
      members: (body: unknown) => peer.call('members', [body]),
    }
  } catch (e) {
    stopping = true
    clearInterval(monitor)
    child.kill()
    throw e
  }
}
