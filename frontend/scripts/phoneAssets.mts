import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

// Keep the HTTPS surface fixed. Both views use one copy of React,
// bundled locally so no device proof or conversation needs a CDN.
const source = new URL('../src/phone/', import.meta.url)
const assets = [
  'phone.html',
  'phone.css',
  'phone.js',
  'phoneChat.js',
  'phoneStream.js',
  'phoneTask.js',
  'phone.svg',
  'phone.webmanifest',
  'phone.sw.js',
]
export async function phoneAsset(name: string) {
  if (!assets.includes(name)) throw Error('未知的手机静态资源')
  if (!name.endsWith('.js')) return readFile(new URL(name, source))
  const entry = name === 'phoneChat.js' ? 'phoneChat.tsx' : name.replace(/\.js$/, '.ts')
  const location = new URL(entry, source)
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(location)],
    platform: 'browser',
    format: name === 'phone.sw.js' ? 'iife' : 'esm',
    external: ['./phoneStream.js', './phoneTask.js', './phoneChat.js'],
    bundle: true,
    jsx: 'automatic',
    minify: true,
    legalComments: 'inline',
    define: { 'process.env.NODE_ENV': '"production"' },
    write: false,
  })
  if (outputFiles.length !== 1) throw Error('请核对手机端消息视图构建产物')
  return outputFiles[0].contents
}
export function phoneAssets(): import('vite').Plugin {
  return {
    name: 'neko-phone',
    async generateBundle() {
      for (const name of assets)
        this.emitFile({ type: 'asset', fileName: `phone/${name}`, source: await phoneAsset(name) })
    },
  }
}
