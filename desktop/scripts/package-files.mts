import { copyFile, lstat, mkdir, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { nodeTypeFiles } from '../../backend/src/orchestration/hostTypes.mts'
import {
  nativeFiles,
  nativeFolder,
  nativeSupported,
} from '../../backend/src/orchestration/workspace/nativeBinding.mts'
import { frontendFiles, isProcessEntry, runtimeContent, runtimeFiles, runtimePath } from './runtimeFiles.mts'

export function platformTarget(platform: string = process.platform, arch: string = process.arch) {
  if (!['x64', 'arm64'].includes(arch) || !['linux', 'darwin', 'win32'].includes(platform))
    throw Error('当前平台或架构尚无安装包规则。')
  const windows = platform === 'win32'
  return {
    id: `${platform}-${arch}`,
    format: windows ? 'exe' : platform === 'darwin' ? 'dmg' : 'deb',
    esbuild: `@esbuild/${platform}-${arch}`,
    compiler: windows ? 'esbuild.exe' : 'bin/esbuild',
    pty: `prebuilds/${platform}-${arch}/`,
    debArch: arch === 'x64' ? 'amd64' : 'arm64',
  }
}

// Only the compiled app, audited runtime entries and the target's native dependencies
// belong in the installer. Never copy the whole checkout or development node_modules.
export async function stageApplication(root: string, app: string, version: string) {
  const target = platformTarget()
  const copied: Array<string> = []
  async function copy(rel: string) {
    const src = runtimePath(root, rel),
      dest = path.join(app, rel)
    if (!(await lstat(src)).isFile()) throw Error(`运行时文件缺失或为链接 ${rel}`)
    await mkdir(path.dirname(dest), { recursive: true })
    if (isProcessEntry(rel)) await writeFile(dest, await runtimeContent(root, rel), { flag: 'wx' })
    else await copyFile(src, dest)
    copied.push(rel)
  }
  const runtime = await runtimeFiles(root)
  if (nativeSupported && nativeFiles.some((name) => !runtime.includes([nativeFolder, name].join('/'))))
    throw Error('请先运行 npm run build:workspace 构建并校验原生工作区助手。')
  for (const file of [...runtime, ...(await frontendFiles(root))]) await copy(file)
  for (const file of await nodeTypeFiles(root)) await copy(file)
  const compilerDir = 'node_modules/typescript/'
  await copy(`${compilerDir}LICENSE.txt`)
  await copy(`${compilerDir}lib/_tsc.js`)
  for (const name of await readdir(path.join(root, compilerDir, 'lib')))
    if (/^lib[.\w-]*\.d\.ts$/.test(name)) await copy(`${compilerDir}lib/${name}`)
  for (const file of [
    'backend/node_modules/@vue/compiler-sfc/LICENSE',
    'backend/node_modules/@vue/compiler-sfc/dist/compiler-sfc.esm-browser.js',
    'desktop/node_modules/playwright-core/LICENSE',
    'desktop/node_modules/playwright-core/ThirdPartyNotices.txt',
    'desktop/node_modules/playwright-core/lib/utilsBundleImpl/index.js',
  ])
    await copy(file)
  const backendDeps = 'backend/node_modules/'
  for (const name of ['onnxruntime-web', 'onnxruntime-common', '@huggingface/tokenizers'])
    await copy(`${backendDeps + name}/package.json`)
  for (const name of ['ort.node.min.mjs', 'ort-wasm-simd-threaded.mjs'])
    await copy(`${backendDeps}onnxruntime-web/dist/${name}`)
  const common = `${backendDeps}onnxruntime-common/dist/esm/`
  for (const name of await readdir(path.join(root, common)))
    if (name === 'package.json' || /^[\w-]+\.js$/.test(name)) await copy(common + name)
  for (const name of ['LICENSE', 'dist/tokenizers.mjs'])
    await copy(`${backendDeps}@huggingface/tokenizers/${name}`)
  const forge = 'desktop/node_modules/node-forge/'
  for (const file of [
    'package.json',
    'LICENSE',
    ...(await readdir(path.join(root, forge, 'lib')))
      .filter((f) => /^[\w.-]+\.js$/.test(f))
      .map((f) => `lib/${f}`),
  ])
    await copy(forge + file)
  const ptyRoot = 'desktop/node_modules/node-pty/'
  const pty = path.join(root, ptyRoot)
  let native = false
  for (const entry of await readdir(pty, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const rel = path.relative(pty, path.join(entry.parentPath, entry.name)).replaceAll('\\', '/')
    const binary =
      (rel.startsWith(target.pty) &&
        /^(?:conpty\/)?(?:[\w.-]+\.(?:node|dll|exe)|spawn-helper)$/.test(rel.slice(target.pty.length))) ||
      (process.platform !== 'win32' && /^build\/Release\/(?:pty\.node|spawn-helper)$/.test(rel))
    if (binary && rel.endsWith('.node')) native = true
    if (
      /^(LICENSE|package\.json)$/.test(rel) ||
      (/^lib\/.+\.js$/.test(rel) && !rel.endsWith('.test.js')) ||
      binary
    )
      await copy(ptyRoot + rel)
  }
  if (!native) throw Error('请在目标平台编译 node-pty 后打包。')
  for (const pkg of [
    'quickjs-emscripten-core',
    '@jitl/quickjs-ffi-types',
    '@jitl/quickjs-wasmfile-release-sync',
  ]) {
    for (const file of ['package.json', 'LICENSE', 'dist/index.js'])
      await copy(`backend/node_modules/${pkg}/${file}`)
  }
  for (const file of ['emscripten-module.mjs', 'emscripten-module.wasm', 'emscripten-module.cjs'])
    await copy(`backend/node_modules/@jitl/quickjs-wasmfile-release-sync/dist/${file}`)
  for (const rel of [
    'smol-toml/package.json',
    'smol-toml/LICENSE',
    'smol-toml/dist/index.cjs',
    'semver/package.json',
    'semver/LICENSE',
    'semver/semver.js',
    'esbuild/package.json',
    'esbuild/LICENSE.md',
    'esbuild/lib/main.js',
    'esbuild/lib/main.d.ts',
    `${target.esbuild}/package.json`,
    `${target.esbuild}/${target.compiler}`,
  ])
    await copy(`backend/node_modules/${rel}`)
  await writeFile(
    path.join(app, 'package.json'),
    JSON.stringify(
      {
        name: 'neko-relay-studio',
        productName: 'Neko Relay Studio',
        version,
        type: 'module',
        main: 'desktop/main.mjs',
      },
      null,
      2
    )
  )
  console.log('Validated runtime files:', copied.length)
  return copied
}
