import { existsSync } from 'node:fs'
import { lstat, readdir, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import {
  nativeFiles,
  nativeFolder,
  nativeSupported,
  verifyPoolBuild,
} from '../../backend/src/orchestration/workspace/nativeBinding.mts'

const { build, transform }: typeof import('../../frontend/node_modules/esbuild/lib/main.js') = createRequire(
  new URL('../../frontend/package.json', import.meta.url)
)('esbuild')

const mainEntry = 'desktop/main.mjs'
export const engineEntry = 'desktop/engineProcess.mjs'

export function isProcessEntry(file: string) {
  return file === mainEntry || file === engineEntry
}

// Trace the same entries the desktop host loads. Keep their original ESM paths
// for import.meta.url, native libraries and worker processes.
export function runtimePath(root: string, file: string) {
  const compiled =
    file === 'backend/type-libraries.json.gz' ||
    nativeFiles.some((name) => file === `${nativeFolder}/${name}`) ||
    /^(?:packages\/protocol\/index\.mjs|desktop\/(?:scripts\/)?[\w.-]+\.[mc]js|backend\/src\/(?:[\w-]+\/)*[\w.-]+\.mjs)$/.test(
      file
    )
  return compiled ? path.join(root, '.dist-node', file) : path.join(root, file)
}
export async function runtimeFiles(root: string) {
  const { metafile } = await build({
    absWorkingDir: path.join(root, '.dist-node'),
    entryPoints: [
      mainEntry,
      engineEntry,
      'desktop/preload.cjs',
      'backend/src/server.mjs',
      'backend/src/orchestration/turnWorker.mjs',
      'backend/src/orchestration/isolatedJsWorker.mjs',
      'backend/src/orchestration/semanticWorker.mjs',
    ],
    platform: 'node',
    format: 'esm',
    packages: 'external',
    bundle: true,
    metafile: true,
    write: false,
    outdir: 'desktop/build/trace',
  })
  const files = Object.keys(metafile.inputs)
  for (const file of files) {
    if (
      !/^(?:packages\/protocol\/index\.mjs|backend\/src\/(?:[\w-]+\/)*[\w.-]+\.mjs|desktop\/[\w-]+\.mjs|desktop\/preload\.cjs|desktop\/scripts\/runtime-inventory\.cjs)$/.test(
        file
      ) ||
      // Match test file boundaries and camelCase test entry points, not pytest.
      /(?:[./_-]test|Test|fixture|benchmark)\.mjs$/.test(file)
    ) {
      throw Error(`请确认新增的桌面运行依赖 ${file}`)
    }
  }
  const nativeDir = path.join(root, '.dist-node', nativeFolder)
  if (nativeSupported && nativeFiles.some((name) => existsSync(path.join(nativeDir, name)))) {
    verifyPoolBuild(nativeDir, path.join(root, nativeFolder, 'nativePool.cc'))
    files.push(...nativeFiles.map((name) => `${nativeFolder}/${name}`))
  }
  // These are loaded as data, not imported by JavaScript.
  files.push(
    'backend/type-libraries.json.gz',
    'backend/AGENTS.md',
    'docs/OSS-NOTICES.txt',
    'backend/src/orchestration/workspace/ZLIB-LICENSE.txt',
    'backend/src/bailian.yml',
    'backend/src/extract35.py',
    ...['tokenizer.json', 'tokenizer_config.json', 'LICENSE', 'ONNXRUNTIME-LICENSE', 'README.md'].map(
      (name) => `backend/models/bge-small-zh-v1.5/${name}`
    ),
    'desktop/app.ico',
    'desktop/app-dock.png'
  )
  for (const file of files) {
    if (!(await lstat(runtimePath(root, file))).isFile()) throw Error(`运行文件缺失或为链接 ${file}`)
  }
  return files.sort()
}

export const packagedSprites = [
  'sprites/carbon-approved-scene.webp',
  'sprites/carbon-diff-scene.webp',
  'sprites/carbon-error-scene.webp',
  'sprites/carbon-files-scene.webp',
  'sprites/carbon-idle.webp',
  'sprites/carbon-loading-scene.webp',
  'sprites/carbon-offline-scene.webp',
  'sprites/carbon-sleep-scene.webp',
  'sprites/carbon-welcome-scene.webp',
  'sprites/carbon-working.webp',
  'sprites/claude-atlas.webp',
  'sprites/claude-idle.webp',
  'sprites/claude-tea.webp',
  'sprites/claude-working.webp',
  'sprites/fish-atlas.webp',
  'sprites/fish-rice.webp',
  'sprites/gemini-sleep.webp',
  'sprites/gpt-atlas.webp',
  'sprites/gpt-books.webp',
  'sprites/gpt-idle.webp',
  'sprites/gpt-working.webp',
  'sprites/helium-atlas.webp',
  'sprites/helium-idle.webp',
  'sprites/hydrogen-atlas.webp',
  'sprites/hydrogen-idle.webp',
  'sprites/hydrogen-working.webp',
  'sprites/neko-idle.webp',
  'sprites/neko-working.webp',
  'sprites/neon-atlas.webp',
  'sprites/neon-idle.webp',
  'sprites/neon-working.webp',
  'sprites/star-gem.webp',
] as const

export async function frontendFiles(root: string) {
  const expected = new Set<string>(packagedSprites)
  expected.add('index.html')
  for (const filename of [
    'phone.html',
    'phone.css',
    'phone.js',
    'phone.svg',
    'phone.webmanifest',
    'phone.sw.js',
  ])
    expected.add(`phone/${filename}`)
  const web = path.join(root, 'frontend/dist')
  const files = []
  for (const entry of await readdir(web, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue
    const file = path.relative(web, path.join(entry.parentPath, entry.name)).replaceAll('\\', '/')
    if (!entry.isFile() || (!expected.delete(file) && !/^assets\/[\w.-]+\.(js|css)$/.test(file))) {
      throw Error(`请确认新增的前端资源 ${file}`)
    }
    files.push(`frontend/dist/${file}`)
  }
  if (expected.size) throw Error(`前端构建缺少 ${[...expected].join('、')}`)
  return files.sort()
}

// On Windows and macOS each static ESM dependency adds work before Electron can initialize.
// Rebuild both entries from the traced graph for installation and byte checks.
export async function runtimeContent(root: string, file: string, platform = process.platform) {
  if ((platform !== 'win32' && platform !== 'darwin') || !isProcessEntry(file))
    return readFile(runtimePath(root, file))
  root = path.join(root, '.dist-node')
  const base = path.join(root, 'desktop')
  const result = await build({
    absWorkingDir: root,
    entryPoints: [file],
    platform: 'node',
    target: 'node22',
    format: 'esm',
    packages: 'external',
    write: false,
    bundle: true,
    minifyWhitespace: true,
    plugins: [
      {
        name: 'preserve-module-location',
        setup(builder) {
          if (file === mainEntry) {
            // The host still loads probes, browser tools and recovery code on
            // demand. Native CommonJS resolution is required by the inventory.
            builder.onResolve({ filter: /^\.\.?\// }, ({ kind, path: name, resolveDir }) => {
              if (kind !== 'dynamic-import' && !name.endsWith('.cjs')) return
              const target = path.resolve(resolveDir, name)
              if (!target.startsWith(root + path.sep)) throw Error(`Unexpected host dependency ${name}`)
              const rel = path.relative(base, target).replaceAll('\\', '/')
              return { path: rel.startsWith('../') ? rel : `./${rel}`, external: true }
            })
          }
          builder.onLoad({ filter: /\.mjs$/ }, async ({ path: source }) => {
            const rel = path.relative(root, source).replaceAll('\\', '/')
            if (
              !/^(?:backend\/src\/(?:[\w-]+\/)*[\w.-]+|desktop\/[\w-]+|packages\/protocol\/index)\.mjs$/.test(
                rel
              ) ||
              !(await lstat(source)).isFile()
            )
              throw Error(`Unexpected dependency ${rel} for ${file}`)
            const text = await readFile(source, 'utf8')
            if (!text.includes('import.meta')) return { contents: text }
            // Rewrite syntax only. Source strings (including tool scripts) are data.
            const { code } = await transform(text, {
              format: 'esm',
              target: 'node22',
              define: { 'import.meta.url': 'nekoModuleURL', 'import.meta.dirname': 'nekoModuleDir' },
            })
            const original = JSON.stringify(path.relative(base, source).replaceAll('\\', '/'))
            const location =
              'import {fileURLToPath as nekoFilePath} from "node:url";' +
              'const nekoModuleURL=new URL(' +
              original +
              ',import.meta.url).href;' +
              'const nekoModuleDir=nekoFilePath(new URL(".",nekoModuleURL));'
            return { contents: location + code }
          })
        },
      },
    ],
  })
  if (result.outputFiles.length !== 1) throw Error(`Unexpected output for ${file}`)
  return Buffer.from(result.outputFiles[0].contents)
}
