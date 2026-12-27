import { memoryDir } from './memoryAssets.mts'
import path from 'node:path'
import { tcpPort } from '../backend/src/tcpPort.mts'
import { createRelayServer } from '../backend/src/server.mts'
import { phoneOptions } from './phoneTls.mts'
import { memberCenter } from './memberCenter.mts'
import { rpcPeer } from './enginePort.mts'
import { directoryLeases } from './terminalDirectories.mts'

import type { StartOptions } from './engineHost.mts'
import type { BrowserCapture, BrowserRequest } from '../backend/src/orchestration/browserCases.mts'
type Server = Awaited<ReturnType<typeof createRelayServer>>
let server: Server | null,
  center: ReturnType<typeof memberCenter>,
  online = true
import { parentPort } from 'node:worker_threads'
const parent = parentPort ?? process.parentPort
function running() {
  if (!server) throw Error('后台服务尚未启动')
  return server
}
const directories = directoryLeases((id, callId) => running().workspaceDirectory(id, callId))
type Operations = {
  start: [StartOptions]
  members: [Parameters<typeof center.invoke>[0]]
  extensions: [Parameters<NonNullable<Server['desktopExtensions']>>[0]]
  project: [Parameters<Server['desktopProject']>[0]]
  phone: [Parameters<NonNullable<Server['desktopPhone']>>[0]]
  workspaceDirectory: [string, string]
  releaseDirectory: [string]
  maintenanceIdle: []
  online: [boolean]
  shutdown: []
}
const peer: ReturnType<typeof rpcPeer<Operations>> = rpcPeer<Operations>(
  (message) => parent.postMessage(message),
  {
    start: async ([options]): Promise<number> => {
      if (server) throw Error('后台服务已启动')
      const { env, profile, sessionToken, pythonExecutable, available, backend } = options
      online = options.online
      process.env.NEKO_EMBEDDING_DIR = memoryDir(profile)
      const pickAcp = async () => {
        const file = await peer.call('pickAcp')
        if (file === undefined) return
        if (typeof file !== 'string') throw Error('程序路径无效')
        return file
      }
      const encryption = {
        isEncryptionAvailable: () => available,
        getSelectedStorageBackend: () => backend,
        encryptString: async (text: string) => {
          const data = await peer.call('encrypt', [text])
          if (!(data instanceof Uint8Array)) throw Error('本机加密响应无效')
          return Buffer.from(data)
        },
        decryptString: (bytes: Buffer) => peer.call<string>('decrypt', [bytes]),
      }
      center = memberCenter(profile, encryption, { pickExecutable: pickAcp })
      const browser = async ({ signal, ...params }: BrowserRequest) => {
        const result = await peer.call<BrowserCapture>('browser', [params], signal)
        for (const key of ['jpeg', 'detail'] as const)
          if (result[key] instanceof Uint8Array) result[key] = Buffer.from(result[key])
        return result
      }
      const start = (port: number): Promise<Server> =>
        createRelayServer({
          orchestration: {
            pythonExecutable,
            pickAcp,
            phone: phoneOptions(profile, encryption, (cert: string) => peer.call('certificate', [cert])),
            memberHub: center,
            browser,
            isOnline: () => online,
          },
          host: '127.0.0.1',
          port,
          env,
          sessionToken,
          seedDemo: false,
          dataFile: path.join(profile, 'data', 'tasks.json'),
        })
      try {
        server = await start(3456)
      } catch (e) {
        if (!e || typeof e !== 'object' || !('code' in e) || e.code !== 'EADDRINUSE') throw e
        server = await start(0)
      }
      return tcpPort(server)
    },
    members: ([body]) => center.invoke(body),
    extensions: ([body]) => {
      const extensions = running().desktopExtensions
      if (!extensions) throw Error('扩展服务未启动')
      return extensions(body)
    },
    project: ([body]) => running().desktopProject(body),
    phone: ([body]) => {
      const phone = running().desktopPhone
      if (!phone) throw Error('手机服务未启动')
      return phone(body)
    },
    workspaceDirectory: ([id, callId], signal) => directories.open(id, callId, signal),
    releaseDirectory: ([token]) => directories.release(token),
    maintenanceIdle: () => running().maintenanceIdle(),
    online: ([state]) => {
      online = state
    },
    shutdown: async () => {
      await directories.close()
      await server?.shutdown()
      server = null
    },
  }
)
if (parentPort) parentPort.on('message', peer.receive)
else process.parentPort.on('message', ({ data }) => void peer.receive(data))
