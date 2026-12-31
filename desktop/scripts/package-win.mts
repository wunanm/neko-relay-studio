import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkBudgets } from '../../scripts/check-budgets.mts'
import { sampleDesktop } from '../../scripts/sample-desktop.mts'
import { brand, version } from './branding.mts'
import cleanup from './installer-cleanup.cts'
import { stageApplication } from './package-files.mts'
import { releaseSigner } from './releaseSigning.mts'
import { createStage, retireStage, sweepStages } from './staging-cleanup.mts'
import { checkWindowsSeries } from './verify-stability.mts'
import { verifyTerminal } from './verifyCrashpad.mts'

if (process.platform !== 'win32' || !['x64', 'arm64'].includes(process.arch))
  throw Error('请使用 Windows x64 或 ARM64 原生构建')
const desktop = fileURLToPath(new URL('../', import.meta.url))
const root = path.dirname(path.resolve(desktop))
const dist = path.join(desktop, 'node_modules/electron/dist')
const compiler = [
  process.env.ISCC,
  ...[
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs'),
    process.env['ProgramFiles(x86)'],
    process.env.ProgramFiles,
  ]
    .filter(Boolean)
    .filter((dir): dir is string => !!dir)
    .map((dir) => path.join(dir, 'Inno Setup 6/ISCC.exe')),
].find((f) => f && path.isAbsolute(f) && existsSync(f))
if (!compiler) throw Error('需要 Inno Setup 6。可用 ISCC 环境变量指定 ISCC.exe 的完整路径。')
const preview = process.env.NEKO_ISOLATED_PREVIEW === '1'
if (
  preview &&
  (process.env.NEKO_SIGN_CERT || process.env.NEKO_RELEASE === '1' || process.env.NEKO_UPDATE_URL)
)
  throw Error('本地预览不能使用发行证书或更新地址。')
const output = path.join(desktop, preview ? 'build' : 'dist')
await mkdir(output, { recursive: true })
const target = preview ? await mkdtemp(path.join(output, 'preview-win-')) : output
if (preview) console.log('Local preview:', target)
const setupName = `Neko-Relay-Studio-${version}-win-${process.arch}`
const build = path.join(desktop, 'build')
await mkdir(target, { recursive: true })
await mkdir(build, { recursive: true })
await sweepStages(desktop)
const payload = await createStage(desktop)
const stage = payload.dir
const app = path.join(stage, 'resources/app')
async function copy(src: string, dest: string) {
  await mkdir(path.dirname(dest), { recursive: true })
  await copyFile(src, dest)
}

let signer: Awaited<ReturnType<typeof releaseSigner>> | undefined
try {
  // Never package a developer's existing resources/app, sibling tools, task stores or CLI binaries.
  const runtime = new Set([
    'icudtl.dat',
    'LICENSE',
    'LICENSES.chromium.html',
    'vk_swiftshader_icd.json',
    'version',
  ])
  for (const name of await readdir(dist)) {
    if (runtime.has(name) || /\.(dll|bin|pak)$/.test(name))
      await copy(path.join(dist, name), path.join(stage, name))
  }
  for (const name of await readdir(path.join(dist, 'locales'))) {
    if (name.endsWith('.pak')) await copy(path.join(dist, 'locales', name), path.join(stage, 'locales', name))
  }
  await brand(path.join(dist, 'electron.exe'), path.join(stage, 'neko.exe'))
  signer = await releaseSigner()
  signer.sign?.(path.join(stage, 'neko.exe'))
  signer.verify?.(path.join(stage, 'neko.exe'))
  console.log('Signing mode:', signer.mode)
  await stageApplication(root, app, version)
  if (signer.config) await writeFile(path.join(app, 'desktop', 'release.json'), JSON.stringify(signer.config))
  if (process.env.NEKO_VERIFY_PACKAGE === '1') {
    execFileSync(process.execPath, [path.join(desktop, 'scripts/check-project.mts'), app, build], {
      stdio: 'inherit',
      windowsHide: true,
    })
    const exe = path.join(stage, 'neko.exe')
    const foreignPipe = !!process.env.CHROME_CRASHPAD_PIPE_NAME
    console.error(`[verify-terminal] Starting isolated PTY check (external Crashpad pipe: ${foreignPipe})`)
    await verifyTerminal(exe, path.join(desktop, '../.dist-node/desktop/scripts/verify-terminal.mjs'))
    execFileSync(process.execPath, [path.join(desktop, 'scripts/verify-win.mts'), exe], {
      stdio: 'inherit',
      windowsHide: true,
    })
  }
  await writeFile(path.join(stage, 'neko-next.json'), JSON.stringify(cleanup.manifest(stage)))
  execFileSync(
    compiler,
    [
      '/Q',
      ...signer.flags,
      ...(process.arch === 'arm64' ? ['/DNativeArm64'] : []),
      `/DPayload=${stage}`,
      `/DAppVersion=${version}`,
      `/O${target}`,
      `/F${setupName}`,
      path.join(desktop, 'scripts/installer.iss'),
    ],
    { stdio: 'inherit', windowsHide: true }
  )
  await rm(path.join(stage, 'neko-next.json'))
  const setup = path.join(target, `${setupName}.exe`)
  const candidate = { exe: path.join(stage, 'neko.exe'), artifact: setup }
  if (preview && process.env.NEKO_VERIFY_STABILITY === '1') await checkWindowsSeries(candidate)
  else await checkBudgets(candidate)
  // Check the opt-out against the staged application, outside the three
  // default-mode measurements. A development Electron binary is not a package.
  if (process.env.NEKO_VERIFY_PACKAGE === '1') {
    const separate = await sampleDesktop(candidate.exe, version, [], true)
    if (!separate.workingSetsKiB.every((sample) => sample.gpu > 0)) throw Error('独立图形进程未启动')
    console.log('PASS packaged separate GPU mode')
  }
  signer.verify?.(setup)
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(setup)) digest.update(chunk)
  const hash = digest.digest('hex')
  const checksum = `${hash}  ${path.basename(setup)}`
  await signer.manifest?.(setup, version, hash, (await stat(setup)).size)
  await writeFile(`${setup}.sha256`, `${checksum}\n`)
  if (preview && signer.config)
    await writeFile(path.join(target, 'preview-public.json'), JSON.stringify(signer.config))
  console.log(setup, checksum)
  if (preview && process.env.NEKO_PORTABLE_PREVIEW === '1') {
    const portable = path.join(target, `${setupName}-portable.zip`)
    const launcher = [
      '@echo off',
      'setlocal',
      `set "NEKO_HOME=%LOCALAPPDATA%\\Neko Relay Studio Preview\\${version}"`,
      'start "" "%~dp0neko.exe"',
      'endlocal',
      '',
    ].join('\r\n')
    await writeFile(path.join(stage, 'Open-Neko-Preview.cmd'), launcher)
    execFileSync(
      path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe'),
      ['-a', '-cf', portable, '-C', stage, '.'],
      { windowsHide: true }
    )
    const digest = createHash('sha256')
    for await (const chunk of createReadStream(portable)) digest.update(chunk)
    await writeFile(`${portable}.sha256`, `${digest.digest('hex')}  ${path.basename(portable)}\n`)
    console.log('Portable preview:', portable)
  }
} finally {
  try {
    await signer?.close()
  } finally {
    await retireStage(desktop, payload)
    await sweepStages(desktop)
  }
}
