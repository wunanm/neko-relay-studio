// Run using the staged Electron runtime so missing native files fail before packaging.
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import path from 'node:path'
import assert from 'node:assert/strict'

const dir = path.dirname(process.execPath)
const app =
  process.platform === 'darwin' ? path.resolve(dir, '../Resources/app') : path.join(dir, 'resources/app')
const { terminals } = await import(pathToFileURL(path.join(app, 'desktop/terminals.mjs')).href)
let output = '',
  status: number | undefined
const sessions = terminals(
  async () => dir,
  (event: { chunk?: string; exitCode?: number }) => {
    output += event.chunk ?? ''
    if (event.exitCode != null) status = event.exitCode
  }
)
const send = (op: string, data?: string) => sessions.invoke({ id: 'smoke', op, data })
try {
  await send('start')
  await send(
    'write',
    process.platform === 'win32' ? "[Console]::WriteLine('NEKO'+(6*7))\r" : 'echo NEKO$((6*7))\r'
  )
  for (let i = 0; i < 120 && !output.includes('NEKO42'); i++) await delay(100)
  assert.ok((await send('attach')).tail.includes('NEKO42'), '未收到实际命令结果')
  await send('write', 'exit 7\r')
  for (let i = 0; i < 60 && status == null; i++) await delay(100)
  assert.equal(status, 7)
  console.log('PASS packaged shell, PTY reattach and exit')
} finally {
  sessions.close()
}
await import('./verify-flight-package.mts')
