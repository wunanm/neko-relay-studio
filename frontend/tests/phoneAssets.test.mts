import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { build } from 'vite'
import { phoneAssets } from '../scripts/phoneAssets.mts'

test('phone bundle under a src checkout accepts protocol imports but rejects desktop code', async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'neko-bundle-'))
  t.after(() => rm(temp, { recursive: true, force: true, maxRetries: 3 }))
  const root = path.join(temp, 'src', 'checkout', 'frontend')
  const entry = path.join(root, 'phone.html')
  const put = async (name: string, text: string) => {
    const file = path.join(root, name)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, text)
  }
  await put('phone.html', '<script type="module" src="./src/phone/entry.ts"></script>')
  await put('src/phone/shell.css', 'body{color:blue}')
  await put('../packages/protocol/values.ts', 'export const label="protocol"')
  await put('src/channels/desktop.ts', 'export const label="desktop"')
  const bundle = async (target: string) => {
    await put(
      'src/phone/entry.ts',
      `import "./shell.css";import {label} from "${target}";document.title=label`
    )
    return build({
      root,
      configFile: false,
      publicDir: false,
      logLevel: 'silent',
      plugins: [phoneAssets()],
      build: { write: false, rollupOptions: { input: { phone: entry } } },
    })
  }
  const result = await bundle('../../../packages/protocol/values')
  assert(!Array.isArray(result) && 'output' in result)
  const script = result.output.find((asset) => asset.fileName === 'phone/phone.js')
  assert(script?.type === 'asset')
  assert.match(Buffer.from(script.source).toString(), /protocol/)
  await assert.rejects(bundle('../channels/desktop'), /手机端引入桌面源文件 .*channels\/desktop\.ts/)
})
