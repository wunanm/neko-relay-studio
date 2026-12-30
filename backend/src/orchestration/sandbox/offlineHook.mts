import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

// Installed inside the snapshot child only. This is defense in depth for
// explicitly approved native tests. Untrusted exploration still uses QuickJS.
function install(register: typeof import('node:module').registerHooks) {
  const blocked = new Set(
    'net tls http https http2 dgram dns dns/promises inspector inspector/promises v8 worker_threads child_process cluster repl'.split(
      ' '
    )
  )
  function deny(): never {
    throw Object.assign(new Error('NETWORK_BLOCKED'), { code: 'NETWORK_BLOCKED' })
  }
  function guard(id: string) {
    if (blocked.has(id.replace(/^node:/, ''))) deny()
  }
  const get = process.getBuiltinModule.bind(process)
  register({
    resolve(id, ctx, next) {
      guard(id)
      const r = next(id, ctx)
      if (r.url.startsWith('node:')) guard(r.url)
      return r
    },
  })
  const lock = (obj: object, key: string, value: unknown) =>
    Object.defineProperty(obj, key, { value, writable: false, configurable: false })
  lock(process, 'getBuiltinModule', (id: string) => {
    guard(id)
    return get(id)
  })
  for (const k of ['binding', '_linkedBinding']) lock(process, k, deny)
  for (const k of ['fetch', 'WebSocket', 'EventSource']) lock(globalThis, k, deny)
}
export const offlineTest =
  'data:text/javascript;base64,' +
  Buffer.from(`import {registerHooks} from 'node:module';(${install.toString()})(registerHooks)`).toString(
    'base64'
  )
let namespace: Promise<boolean> | undefined
export async function offlineCommand(args: string[]) {
  const unshare = '/usr/bin/unshare'
  if (process.platform === 'linux') {
    namespace ??= promisify(execFile)(unshare, ['-rn', '--', '/bin/true'], { timeout: 2000, env: {} }).then(
      () => true,
      () => false
    )
    if (await namespace) return { exe: unshare, args: ['-rn', '--', process.execPath, ...args] }
  }
  return { exe: process.execPath, args }
}
