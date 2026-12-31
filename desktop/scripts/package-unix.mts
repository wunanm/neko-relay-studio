import { execFileSync } from 'node:child_process'
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import {
  chmod,
  copyFile,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
// Native preview builds only. This script never publishes, elevates, disables the
// Chromium sandbox or treats an ad-hoc signature as formal release evidence.
import path from 'node:path'
import { checkBudgets } from '../../scripts/check-budgets.mts'
import { verifyGraphicsModes } from '../../scripts/sample-desktop.mts'
import { inspectRuntime, sealRuntime } from '../portableRuntime.mts'
import { sha } from '../profileStore.mts'
import { checkSetup, parseManifest } from '../updates.mts'
import { version } from './branding.mts'
import { platformTarget, stageApplication } from './package-files.mts'

const target = platformTarget()
if (!['linux', 'darwin'].includes(process.platform) || process.env.NEKO_RELEASE === '1')
  throw Error('此命令只能在 Linux 或 macOS 构建本地预览。')
const desktop = path.resolve(import.meta.dirname, '..'),
  root = path.dirname(desktop)
const runtime = path.join(desktop, 'node_modules/electron/dist')
const out = path.join(desktop, 'build')
await mkdir(out, { recursive: true })
const dest = await mkdtemp(path.join(out, `preview-${process.platform}-`))
const stage = await mkdtemp(path.join(out, 'payload-'))
const artifact = path.join(dest, `Neko-Relay-Studio-${version}-${target.id}.${target.format}`)
const mac = process.platform === 'darwin'
const appName = 'Neko Relay Studio'
const slot = path.join(stage, mac ? `${appName}.app` : 'opt/neko-relay-studio')
const resources = path.join(slot, mac ? 'Contents/Resources' : 'resources')
const exe = path.join(slot, mac ? 'Contents/MacOS/Electron' : 'neko')
const execute = (file: string, args: string[], opts = {}) =>
  execFileSync(file, args, { stdio: 'inherit', timeout: 300000, ...opts })
const file = async (name: string, body: string | Buffer, mode = 0o644) => {
  const p = path.join(stage, name)
  await mkdir(path.dirname(p), { recursive: true })
  await writeFile(p, body, { flag: 'wx', mode })
}
// An optional, owner-only external preview key lets a builder test upgrades.
// By default its private half exists only for this process.
async function identity() {
  const identityFile = process.env.NEKO_PREVIEW_KEY
  if (!identityFile) return generateKeyPairSync('ed25519').privateKey
  if (!path.isAbsolute(identityFile)) throw Error('预览签名文件必须是绝对路径。')
  const stat = await lstat(identityFile)
  if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
    throw Error('预览签名文件须仅当前账户可读。')
  const key = createPrivateKey(await readFile(identityFile))
  if (key.asymmetricKeyType !== 'ed25519') throw Error('请使用独立 Ed25519 预览签名文件。')
  return key
}
async function linuxBundle() {
  await mkdir(resources, { recursive: true })
  const allowed = new Set([
    'LICENSE',
    'LICENSES.chromium.html',
    'version',
    'icudtl.dat',
    'chrome-sandbox',
    'chrome_crashpad_handler',
    'vk_swiftshader_icd.json',
    'electron',
  ])
  for (const item of await readdir(runtime, { withFileTypes: true })) {
    if (item.name === 'locales') {
      const dir = path.join(slot, 'locales')
      await mkdir(dir)
      for (const name of await readdir(path.join(runtime, 'locales'))) {
        if (!/^[\w-]+\.pak$/.test(name)) continue
        const source = path.join(runtime, 'locales', name)
        if (!(await lstat(source)).isFile()) throw Error('语言资源必须是普通文件。')
        await copyFile(source, path.join(dir, name))
      }
    } else if (
      item.isFile() &&
      (allowed.has(item.name) || /^[\w.-]+\.(?:bin|pak|so(?:\.\d+)*)$/.test(item.name))
    ) {
      await copyFile(
        path.join(runtime, item.name),
        path.join(slot, item.name === 'electron' ? 'neko' : item.name)
      )
    }
  }
  await chmod(exe, 0o755)
  await chmod(path.join(slot, 'chrome-sandbox'), 0o755)
  await file(
    'DEBIAN/control',
    [
      'Package: neko-relay-studio',
      `Version: ${version}`,
      `Architecture: ${target.debArch}`,
      'Section: devel',
      'Priority: optional',
      'Maintainer: Neko Relay Studio',
      'Depends: libgtk-3-0 | libgtk-3-0t64, libnss3, libxss1, libasound2 | libasound2t64, libgbm1, libx11-6, libxtst6, libxkbcommon0, libdrm2, libnotify4, libsecret-1-0, xdg-utils',
      'Description: Neko Relay Studio local preview',
      ' Local-only test build. A working Chromium user namespace sandbox is required.',
      '',
    ].join('\n')
  )
  await file('usr/bin/neko-relay-studio', '#!/bin/sh\nexec /opt/neko-relay-studio/neko "$@"\n', 0o755)
  await file(
    'usr/share/applications/neko-relay-studio.desktop',
    [
      '[Desktop Entry]',
      'Type=Application',
      `Name=${appName}`,
      'Exec=/usr/bin/neko-relay-studio',
      'Icon=neko-relay-studio',
      'Terminal=false',
      'Categories=Development;',
      '',
    ].join('\n')
  )
  await file('usr/share/pixmaps/neko-relay-studio.png', await readFile(path.join(desktop, 'app-dock.png')))
}
async function macBundle() {
  const bundle = path.join(runtime, 'Electron.app')
  // Never copy a previous development app, even if it is a symlink.
  const excluded = new Set(
    ['app', 'app.asar', 'default_app.asar'].map((n) => path.join(bundle, 'Contents/Resources', n))
  )
  await cp(bundle, slot, { recursive: true, verbatimSymlinks: true, filter: (src) => !excluded.has(src) })
  // Electron's distribution keeps license notices next to the original .app.
  for (const dir of [slot, path.join(slot, 'Contents'), resources]) {
    if (!(await lstat(dir)).isDirectory()) throw Error('应用资源目录不能包含链接。')
  }
  const notices = path.join(resources, 'electron-notices')
  await mkdir(notices)
  for (const name of ['LICENSE', 'LICENSES.chromium.html']) {
    const source = path.join(runtime, name)
    const info = await lstat(source)
    if (!info.isFile() || !info.size) throw Error('Electron 许可文件缺失或不是普通文件。')
    await copyFile(source, path.join(notices, name))
  }
  const plist = path.join(slot, 'Contents/Info.plist')
  for (const [key, value] of Object.entries({
    CFBundleName: appName,
    CFBundleDisplayName: appName,
    CFBundleIdentifier: 'studio.neko.relay.preview',
    CFBundleVersion: version,
    CFBundleShortVersionString: version,
  }))
    execute('/usr/bin/plutil', ['-replace', key, '-string', value, plist])
  await symlink('/Applications', path.join(stage, 'Applications'))
}

try {
  const key = await identity()
  const config = {
    platform: target.id,
    runtimeFormat: 1,
    mode: 'test',
    feed: '',
    publicKey: createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64'),
  }
  await (mac ? macBundle() : linuxBundle())
  const app = path.join(resources, 'app')
  const copied = await stageApplication(root, app, version)
  if (mac) {
    // The helper is launched directly by node-pty. npm may unpack it as
    // ordinary data. Set the mode on the staged copy before signing.
    for (const file of copied.filter((name) => name.endsWith('/pty.node'))) {
      const helper = path.join(app, path.dirname(file), 'spawn-helper')
      if (!(await lstat(helper)).isFile()) throw Error('缺少终端启动助手。')
      await chmod(helper, 0o755)
    }
  }
  await writeFile(path.join(app, 'desktop', 'release.json'), JSON.stringify(config), { flag: 'wx' })
  // Sign nested native helpers first. The second, outer-only signature seals
  // their final bytes and the signed inventory without rewriting the helpers.
  if (mac) execute('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', slot])
  const runtime = sealRuntime(slot, target.id, version, key)
  if (mac) execute('/usr/bin/codesign', ['--force', '--sign', '-', slot])
  const executableSha256 = await sha(exe)
  inspectRuntime(exe, config, version, runtime.runtimeSha256, executableSha256)
  if (process.env.NEKO_VERIFY_PACKAGE === '1') {
    execute(exe, [path.join(desktop, '../.dist-node/desktop/scripts/verify-terminal.mjs')], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    })
    execute(process.execPath, [path.join(desktop, 'scripts/verify-win.mts'), exe])
  }
  if (mac) {
    execute('/usr/bin/hdiutil', [
      'create',
      '-volname',
      appName,
      '-srcfolder',
      stage,
      '-format',
      'UDZO',
      artifact,
    ])
    execute('/usr/bin/hdiutil', ['verify', artifact])
    // Let macOS finish background disk image work before the first cold
    // launch. No application launch, cache priming or sample retry here.
    console.log('Allowing 30 seconds after DMG creation and verification')
    await new Promise((resolve) => setTimeout(resolve, 30000))
  } else {
    await chmod(stage, 0o755)
    // Keep xz for compatibility. A lab building for recent Ubuntu may opt into
    // zstd to reduce compression time under whole-system CPU emulation.
    const codec = process.env.NEKO_DEB_COMPRESSION ?? 'xz'
    if (!['xz', 'zstd'].includes(codec)) throw Error('请为 deb 选择 xz 或 zstd 压缩。')
    const help = execFileSync('/usr/bin/dpkg-deb', ['--help'], { encoding: 'utf8' })
    const threads = help.includes('--threads-max') ? ['--threads-max=2'] : []
    execute(
      '/usr/bin/dpkg-deb',
      [`-Z${codec}`, '-z3', ...threads, '--root-owner-group', '--build', stage, artifact],
      { timeout: 1800000 }
    )
    execute('/usr/bin/dpkg-deb', ['--info', artifact])
  }
  await checkBudgets({ exe, artifact })
  if (mac && process.env.NEKO_VERIFY_PACKAGE === '1') await verifyGraphicsModes(exe, version)
  const sha256 = await sha(artifact),
    name = path.basename(artifact)
  inspectRuntime(exe, config, version, runtime.runtimeSha256, executableSha256)
  await writeFile(`${artifact}.runtime.json`, runtime.raw, { flag: 'wx' })
  const payload = JSON.stringify({
    product: 'neko-relay-studio',
    platform: target.id,
    mode: config.mode,
    version,
    name,
    sha256,
    runtimeSha256: runtime.runtimeSha256,
    executableSha256,
    size: (await lstat(artifact)).size,
  })
  const raw = { payload, signature: sign(null, Buffer.from(payload), key).toString('base64') }
  await checkSetup(artifact, parseManifest(raw, config))
  for (const filename of [`${artifact}.update.json`, path.join(dest, 'latest.json')])
    await writeFile(filename, JSON.stringify(raw))
  await writeFile(`${artifact}.sha256`, `${sha256}  ${name}\n`)
  await writeFile(path.join(dest, 'preview-public.json'), JSON.stringify(config))
  console.log('Local preview:', artifact, sha256)
} finally {
  await cleanupStage()
}
async function cleanupStage() {
  if (
    path.dirname(await realpath(stage)) !== (await realpath(out)) ||
    !path.basename(stage).startsWith('payload-')
  )
    throw Error('临时目录已改变。')
  await rm(stage, { recursive: true, force: true, maxRetries: 3 })
}
