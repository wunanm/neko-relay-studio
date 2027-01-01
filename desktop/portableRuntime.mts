import { execFile, execFileSync } from 'node:child_process'
import { createHash, createPublicKey, sign, verify } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { runtimeLimit } from './runtimeLimit.mts'
import inventory from './scripts/runtime-inventory.cts'

import type { Release, ReleaseConfig } from './updates.mts'

type RuntimeManifest = {
  product: string
  format: number
  platform: string
  version: string
  files: Record<string, string>
}

export { runtimeLimit }

const product = 'neko-relay-studio'
const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const isMac = (platform: string) => platform.startsWith('darwin-')
function layout(platform: string) {
  if (!/^(linux|darwin)-(arm64|x64)$/.test(platform)) throw Error('不支持此运行时清单平台。')
  const mac = isMac(platform)
  return {
    resources: mac ? 'Contents/Resources' : 'resources',
    exe: mac ? 'Contents/MacOS/Electron' : 'neko',
    anchor: mac ? 'Contents/Info.plist' : 'neko',
    folders: mac ? ['Contents/Resources/app'] : ['resources/app', 'locales'],
  }
}

// Inspect every component before entering a subtree, including Resources itself.
// Electron framework links are outside the managed macOS application subtree.
function ordinary(file: string, directory = false, info = fs.lstatSync(file)) {
  if (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1)
    throw Error('运行目录出现链接或特殊文件。')
  return info
}
function resolveEntry(slot: string, rel: string, directory = false) {
  ordinary(slot, true)
  const pieces = rel.split('/')
  const last = pieces.pop()
  if (!last) throw Error('运行目录包含空路径。')
  let base = slot
  for (const name of pieces) {
    base = path.join(base, name)
    ordinary(base, true)
  }
  const file = path.join(base, last)
  ordinary(file, directory)
  return file
}
function entries(slot: string, platform: string) {
  const { exe, anchor, folders } = layout(platform)
  const files = new Map()
  function visit(dir: string, prefix: string) {
    for (const name of fs.readdirSync(dir)) {
      const key = prefix + name
      const file = path.join(dir, name)
      if (name.includes('\\')) throw Error('安装路径包含无效字符。')
      const info = fs.lstatSync(file)
      if (info.isDirectory()) visit(file, `${key}/`)
      else {
        ordinary(file, false, info)
        files.set(key, file)
      }
    }
  }
  for (const folder of folders) visit(resolveEntry(slot, folder, true), `${folder}/`)
  // macOS signs the outer executable after sealing the resources. The OS
  // signature covers Mach-O and Frameworks, and the signed feed pins the exe.
  resolveEntry(slot, exe)
  files.set(anchor, resolveEntry(slot, anchor))
  if (!isMac(platform)) {
    const managed =
      /^(?:LICENSE|LICENSES\.chromium\.html|version|icudtl\.dat|chrome-sandbox|chrome_crashpad_handler|vk_swiftshader_icd\.json|[\w.-]+\.(?:bin|pak|so(?:\.\d+)*))$/
    for (const name of fs.readdirSync(slot)) if (managed.test(name)) files.set(name, resolveEntry(slot, name))
  }
  return files
}

function validate(data: RuntimeManifest, platform: string, version: string) {
  const { resources, anchor } = layout(platform)
  if (
    data?.product !== product ||
    data.format !== 1 ||
    data.platform !== platform ||
    data.version !== version ||
    typeof data.files !== 'object' ||
    !data.files?.[anchor] ||
    !data.files[`${resources}/app/desktop/main.mjs`] ||
    !data.files[`${resources}/app/package.json`] ||
    !data.files[`${resources}/app/desktop/release.json`]
  )
    throw Error('运行时清单不完整或版本、平台不匹配。')
  for (const [key, sha] of Object.entries(data.files)) {
    if (
      /[\\:\0]/.test(key) ||
      key.split('/').some((part) => !part || part === '.' || part === '..') ||
      typeof sha !== 'string' ||
      !/^[0-9a-f]{64}$/.test(sha)
    )
      throw Error('运行时清单包含无效路径或摘要。')
  }
  return data.files
}

export function sealRuntime(
  slot: string,
  platform: string,
  version: string,
  privateKey: import('node:crypto').KeyObject
) {
  const files = inventory.inventory(entries(slot, platform))
  const data = { product, platform, version, format: 1, files }
  validate(data, platform, version)
  const payload = JSON.stringify(data)
  const raw = JSON.stringify({
    payload,
    signature: sign(null, Buffer.from(payload), privateKey).toString('base64'),
  })
  if (Buffer.byteLength(raw) > runtimeLimit) throw Error('运行时清单过大。')
  fs.writeFileSync(path.join(slot, layout(platform).resources, 'neko-runtime.json'), raw, { flag: 'wx' })
  return { raw, runtimeSha256: hash(raw) }
}

export function readRuntime(
  file: string,
  config: ReleaseConfig | undefined,
  version: string,
  expected?: string
) {
  if (ordinary(file).size > runtimeLimit) throw Error('运行时清单过大。')
  const bytes = fs.readFileSync(file)
  if (expected && hash(bytes) !== expected) throw Error('运行时清单与安装包不匹配。')
  const { payload, signature } = JSON.parse(bytes.toString('utf8'))
  if (!config?.publicKey || !config.platform) throw Error('当前构建没有固定平台和更新公钥。')
  const key = createPublicKey({ key: Buffer.from(config.publicKey, 'base64'), type: 'spki', format: 'der' })
  if (
    key.asymmetricKeyType !== 'ed25519' ||
    typeof payload !== 'string' ||
    typeof signature !== 'string' ||
    !verify(null, Buffer.from(payload), key, Buffer.from(signature, 'base64'))
  )
    throw Error('运行时清单签名无效。')
  return validate(JSON.parse(payload), config.platform, version)
}

function runtimeChecks(
  exe: string,
  config: ReleaseConfig | undefined,
  version: string,
  expected?: string,
  binarySha?: string
) {
  if (!config?.platform) throw Error('缺少运行时平台。')
  const { platform } = config
  const spec = layout(platform)
  const slot = path.resolve(path.dirname(exe), isMac(platform) ? '../..' : '.')
  if (path.resolve(exe) !== path.join(slot, spec.exe)) throw Error('安装目录布局不正确。')
  const marker = resolveEntry(slot, `${spec.resources}/neko-runtime.json`)
  const expectedFiles = readRuntime(marker, config, version, expected)
  const files = entries(slot, platform)
  function finishChecks() {
    if (binarySha && inventory.digest(exe) !== binarySha) throw Error('应用入口校验失败。')
    if (files.size !== Object.keys(expectedFiles).length)
      throw Error('运行目录存在额外文件。请保留个人文件并使用系统安装器完整替换旧版本。')
    return { files, expectedFiles }
  }
  const signing =
    process.platform === 'darwin' && isMac(platform) ? ['--verify', '--deep', '--strict', slot] : undefined
  function checkFiles() {
    inventory.verifyFiles(files, expectedFiles)
    return finishChecks()
  }
  async function checkBatches() {
    // Let Chromium initialize while codesign runs. Check every signed key in
    // manifest order using the same no-follow, descriptor-based verifier.
    const entries = Object.entries(expectedFiles)
    const batch = 64
    // Leave the first batch on its own turn so Chromium can start. Then
    // share an 8 ms slice across cheap batches, yielding after slow ones.
    let deadline = 0
    for (let i = 0; i < entries.length; i += batch) {
      if (i <= batch || performance.now() >= deadline) {
        await nextTurn()
        deadline = performance.now() + 8
      }
      inventory.verifyFiles(files, Object.fromEntries(entries.slice(i, i + batch)))
    }
    return finishChecks()
  }
  return { checkFiles, checkBatches, signing }
}

export function inspectRuntime(...args: Parameters<typeof runtimeChecks>) {
  const { checkFiles, signing } = runtimeChecks(...args)
  const result = checkFiles()
  if (signing) execFileSync('/usr/bin/codesign', signing, { timeout: 120000 })
  return result
}

// Start codesign after the manifest and paths are authenticated. Neither
// success nor failure may reach recovery while the other check is in flight.
export async function inspectStartupRuntime(...args: Parameters<typeof runtimeChecks>) {
  const { checkFiles, checkBatches, signing } = runtimeChecks(...args)
  if (!signing) return checkFiles()
  const signature = new Promise<void>((resolve, reject) => {
    execFile('/usr/bin/codesign', signing, { timeout: 120000 }, (error) =>
      error ? reject(error) : resolve()
    )
  })
  const [inventoryResult, signatureResult] = await Promise.allSettled([checkBatches(), signature])
  if (inventoryResult.status === 'rejected') throw inventoryResult.reason
  if (signatureResult.status === 'rejected') throw signatureResult.reason
  return inventoryResult.value
}

// Native package managers replace protected trees. Copy future retirements to a
// private directory before opening the installer, never chmod or edit that tree.
export function archiveRuntime({
  exe,
  config,
  version,
  root,
  setup,
  release,
}: {
  exe: string
  config?: ReleaseConfig
  version: string
  root: string
  setup: string
  release: Pick<Release, 'version' | 'runtimeSha256'>
}) {
  const next = readRuntime(`${setup}.runtime.json`, config, release.version, release.runtimeSha256)
  const { files, expectedFiles } = inspectRuntime(exe, config, version)
  const retired = inventory.retired(files, expectedFiles, next, () => true)
  if (!retired.size) return 0
  ordinary(root, true)
  const archive = fs.mkdtempSync(path.join(root, 'Neko-retired-'))
  for (const [key, src] of retired) {
    const dest = path.join(archive, key)
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 })
    fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL)
    if (inventory.digest(dest) !== expectedFiles[key]) throw Error('旧版归档文件校验失败，已中止升级。')
  }
  return retired.size
}
