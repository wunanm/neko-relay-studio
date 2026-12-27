import { scratch } from './verification-temp.mts'
import {
  readFile,
  writeFile,
  mkdir,
  copyFile,
  rename,
  mkdtemp,
  realpath,
  readdir,
  rm,
} from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import path from 'node:path'

export function verificationBrowser(root: string) {
  let bin: string | undefined,
    child: ReturnType<typeof spawn>,
    seq = 0,
    ui: string,
    started: Promise<void>
  async function prepare() {
    bin = await mkdtemp(path.join(scratch, 'electron-'))
    const app = path.join(bin, 'resources', 'app')
    ui = path.join(bin, 'profile')
    await mkdir(ui)
    const dist = path.join(root, 'desktop/node_modules/electron/dist')
    await mkdir(app, { recursive: true })
    await mkdir(path.join(bin, 'locales'), { recursive: true })
    for (const name of await readdir(dist)) {
      if (/^(?:electron\.exe|icudtl.dat|vk_swiftshader_icd\.json)$|\.(?:dll|bin|pak)$/i.test(name))
        await copyFile(path.join(dist, name), path.join(bin, name))
    }
    for (const lang of ['en-US.pak', 'zh-CN.pak'])
      await copyFile(path.join(dist, 'locales', lang), path.join(bin, 'locales', lang))
    await copyFile(
      path.join(root, '.dist-node/desktop/scripts/cloudwave-browser.mjs'),
      path.join(app, 'main.mjs')
    )
    await writeFile(
      path.join(app, 'package.json'),
      JSON.stringify({ name: 'neko-live', main: 'main.mjs', type: 'module' })
    )
  }
  async function browser({
    inputs,
    item,
    viewport,
    signal,
    detailTitles = undefined,
    endpoints = undefined,
  }: {
    inputs: Record<string, string>
    item: { id?: string; file: string; input: unknown; expected: unknown }
    viewport: { width: number; height: number }
    signal: AbortSignal
    detailTitles?: unknown
    endpoints?: unknown
  }) {
    signal.throwIfAborted()
    started ??= prepare()
    await started
    if (!bin) throw Error('Browser already closed')
    child ??= spawn(path.join(bin, 'electron.exe'), ['--no-first-run', root, ui], {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'inherit'],
    })
    const file = path.join(ui, String(seq++))
    await writeFile(`${file}.temp`, JSON.stringify({ inputs, item, viewport, detailTitles, endpoints }))
    await rename(`${file}.temp`, `${file}.in`)
    for (let i = 0; i < 700; i++) {
      if (child.exitCode != null) throw Error(`Electron exited ${child.exitCode}`)
      const text = await readFile(`${file}.out`, 'utf8').catch(() => null)
      if (text) {
        const r = JSON.parse(text)
        console.log('view', item.id, viewport.width, r.issues.slice(0, 2))
        return {
          ...r,
          detail: r.detail && Buffer.from(r.detail, 'base64'),
          jpeg: r.jpeg && Buffer.from(r.jpeg, 'base64'),
        }
      }
      await delay(50, undefined, { signal })
    }
    throw Error('Browser timeout')
  }

  return {
    browser,
    async close() {
      if (child && child.exitCode === null && child.signalCode === null) {
        await new Promise((resolve) => {
          child.once('close', resolve)
          child.kill()
        })
      }
      if (!bin) return
      const resolved = await realpath(bin)
      if (
        path.dirname(resolved) !== (await realpath(scratch)) ||
        !/^electron-[\w-]{6}$/.test(path.basename(resolved))
      )
        throw Error('Unexpected temporary directory')
      await rm(resolved, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 })
      bin = undefined
    },
  }
}
