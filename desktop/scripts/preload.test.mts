import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

type Preload = {
  isDesktop: boolean
  onPhoneChanged: (callback: (message: unknown) => void) => () => void
  onMaintenanceChanged: (callback: (message: unknown) => void) => () => void
  onTerminal: (callback: (message: unknown) => void) => () => void
}

test('compiled sandbox preload works with Electron require alone and hides the IPC event', async () => {
  const source = await readFile(new URL('../../.dist-node/desktop/preload.cjs', import.meta.url), 'utf8')
  const ipcRenderer = new EventEmitter()
  const bindings = new Map<string, Preload>()
  // A plain CommonJS require() in this test would implicitly add exports and module.
  runInNewContext(source, {
    require(name: string) {
      assert.equal(name, 'electron')
      return {
        ipcRenderer,
        contextBridge: {
          exposeInMainWorld(key: string, value: Preload) {
            bindings.set(key, value)
          },
        },
      }
    },
  })
  assert.deepEqual([...bindings.keys()], ['desktopAPI'])
  const api = bindings.get('desktopAPI')
  assert(api)
  assert.equal(api.isDesktop, true)
  const received: unknown[][] = []
  const unsubscribe = api.onTerminal((...args) => received.push(args))
  const frame = { text: 'hello' }
  ipcRenderer.emit('desktop:terminalOutput', { sender: 'private' }, frame)
  unsubscribe()
  ipcRenderer.emit('desktop:terminalOutput', {}, { text: 'after unsubscribe' })
  assert.deepEqual(received, [[frame]])
  for (const [topic, subscribe] of [
    ['phoneChanged', api.onPhoneChanged],
    ['maintenanceChanged', api.onMaintenanceChanged],
  ] as const) {
    const events: unknown[][] = []
    const off = subscribe((...args) => events.push(args))
    ipcRenderer.emit(`desktop:${topic}`, { sender: 'private' }, frame)
    off()
    ipcRenderer.emit(`desktop:${topic}`, {}, frame)
    assert.deepEqual(events, [[frame]])
    assert.equal(ipcRenderer.listenerCount(`desktop:${topic}`), 0)
  }
})
