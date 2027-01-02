import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import type { Plugin, Rollup } from 'vite'

const source = new URL('../src/phone/', import.meta.url)
const shell = ['phone.html', 'phone.css', 'phone.js', 'phone.svg', 'phone.webmanifest', 'phone.sw.js']

async function worker(version: string) {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('phone.sw.ts', source))],
    define: { __NEKO_SHELL_BUILD__: JSON.stringify(version) },
    platform: 'browser',
    format: 'iife',
    bundle: true,
    minify: true,
    write: false,
  })
  return outputFiles[0].contents
}

// The phone origin must never serve arbitrary /assets paths or desktop chunks.
// Fold only the static dependencies of the Vite phone entry into the shell.
async function packEntry(bundle: Rollup.OutputBundle, entry: string, root: string) {
  const { outputFiles } = await build({
    entryPoints: [entry],
    platform: 'browser',
    format: 'esm',
    bundle: true,
    minify: true,
    write: false,
    legalComments: 'inline',
    logLevel: 'silent',
    plugins: [
      {
        name: 'phone-graph',
        setup(api) {
          api.onResolve({ filter: /.*/ }, ({ path: requested, importer }) => ({
            namespace: 'phone',
            path: importer ? path.posix.join(path.posix.dirname(importer), requested) : requested,
          }))
          api.onLoad({ filter: /.*/, namespace: 'phone' }, ({ path: key }) => {
            const asset = bundle[key]
            if (asset?.type !== 'chunk' || asset.dynamicImports.length || (asset.isEntry && key !== entry))
              throw Error(`手机入口依赖异常 ${key}`)
            for (const file of asset.moduleIds) {
              // A parent of the checkout may itself be named src. Only the
              // frontend's source tree grants access to mobile components.
              const module = path.relative(root, file).replaceAll('\\', '/')
              if (
                /(^|\/)src\//.test(module) &&
                !/(^|\/)node_modules\//.test(module) &&
                !/^src\/(phone\/|shared\/|components\/ChatText\.tsx$|viewValues\.ts$)/.test(module)
              )
                throw Error(`手机端引入桌面源文件 ${module}`)
            }
            return { contents: asset.code, loader: 'js' }
          })
        },
      },
    ],
  })
  if (outputFiles.length !== 1) throw Error('手机脚本必须独立加载')
  return outputFiles[0].contents
}

export function phoneAssets(): Plugin {
  let root: string
  return {
    name: 'neko-phone',
    apply: 'build',
    enforce: 'post',
    configResolved(config) {
      root = config.root
    },
    generateBundle: {
      order: 'post',
      async handler(_options, bundle) {
        const html = bundle['phone.html']
        const entry = Object.values(bundle).find(
          (asset) => asset.type === 'chunk' && asset.isEntry && asset.name === 'phone'
        )
        if (html?.type !== 'asset' || typeof html.source !== 'string' || entry?.type !== 'chunk')
          throw Error('缺少 Vite 手机入口')
        const css = [...(entry.viteMetadata?.importedCss ?? [])]
        const style = bundle[css[0]]
        if (
          css.length !== 1 ||
          style?.type !== 'asset' ||
          !html.source.includes(entry.fileName) ||
          !html.source.includes(style.fileName)
        )
          throw Error('请核对手机端入口和样式')
        function emit(name: string, contents: string | Uint8Array) {
          if (!shell.includes(name)) throw Error('未知的手机静态资源')
          // emitFile is scoped to this build only.
          output({ type: 'asset', fileName: `phone/${name}`, source: contents })
        }
        const output = this.emitFile.bind(this)
        const page = html.source
          .replaceAll(/<link\b[^>]*\brel="modulepreload"[^>]*>/g, '')
          .replace(`/${entry.fileName}`, '/phone.js')
          .replace(`/${style.fileName}`, '/phone.css')
        if (page.includes('/assets/')) throw Error('手机页面包含非授权构建路径')
        const script = await packEntry(bundle, entry.fileName, root)
        const digest = createHash('sha256').update(script).update(style.source).update(page)
        emit('phone.js', script)
        emit('phone.css', style.source)
        emit('phone.html', page)
        for (const file of ['phone.svg', 'phone.webmanifest']) {
          const content = await readFile(new URL(file, source))
          digest.update(content)
          emit(file, content)
        }
        emit('phone.sw.js', await worker(digest.digest('hex').slice(0, 20)))
        delete bundle[html.fileName]
        delete bundle[entry.fileName]
        delete bundle[style.fileName]
      },
    },
  }
}

// Backend tests can run before the first build. Use the same Vite graph in
// memory and limit the fallback to the six known files, even in development.
async function buildForTests() {
  const { build } = await import('vite')
  const root = fileURLToPath(new URL('../', import.meta.url))
  const result = await build({
    configFile: false,
    root,
    publicDir: false,
    logLevel: 'error',
    esbuild: { jsx: 'automatic' },
    plugins: [phoneAssets()],
    build: { write: false, rollupOptions: { input: { phone: path.join(root, 'phone.html') } } },
  })
  if (Array.isArray(result) || !('output' in result)) throw Error('无法读取手机入口')
  return result.output
}
let built: ReturnType<typeof buildForTests> | undefined
export async function phoneAsset(name: string) {
  if (!shell.includes(name)) throw Error('未知的手机静态资源')
  built ??= buildForTests().catch((error) => {
    built = undefined
    throw error
  })
  const bundle = await built
  const file = bundle.find((item) => item.fileName === `phone/${name}`)
  if (file?.type !== 'asset') throw Error(`手机端构建缺少 ${name}`)
  return Buffer.from(file.source)
}
