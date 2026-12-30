import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, readdir, readFile } from 'node:fs/promises'
import path from 'node:path'

// Use the application's lockfile and packaged declarations. Never discover
// packages in a user project, follow links, or stage JS and package scripts.
const packages = ['@types/node', 'undici-types']
const subdirs = new Set([
  'assert',
  'compatibility',
  'dns',
  'fs',
  'readline',
  'stream',
  'timers',
  'web-globals',
])
const prefix = 'desktop/node_modules/'

export async function nodeTypeFiles(root: string) {
  const files: string[] = []
  async function visit(folder: string, descend: boolean) {
    const dir = path.join(root, prefix, folder)
    if (!(await lstat(dir)).isDirectory()) throw Error('无效的宿主声明目录')
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const name = entry.name
      if (descend && subdirs.has(name)) await visit(`${folder}/${name}`, false)
      else if (/^[\w.-]+\.d\.ts$/.test(name) || name === 'LICENSE') {
        if (!entry.isFile()) throw Error('宿主类型声明不是普通文件')
        files.push(`${prefix + folder}/${name}`)
      }
    }
  }
  for (const pkg of packages) {
    await visit(pkg, pkg === '@types/node')
    for (const name of ['index.d.ts', 'LICENSE'])
      if (!files.includes(`${prefix + pkg}/${name}`)) throw Error('缺少宿主类型声明或许可')
  }
  return files.sort()
}

// Keep the compiler's filesystem permissions confined to its own standard
// library and fresh scratch tree. The companion runner uses a different tree.
export async function stageNodeTypes(root: string, dir: string, signal?: AbortSignal) {
  const files = await nodeTypeFiles(root)
  const created = new Set<string>()
  for (const file of files) {
    if (!file.endsWith('.d.ts')) continue
    signal?.throwIfAborted()
    const dest = path.join(dir, 'node_modules', file.slice(prefix.length))
    const parent = path.dirname(dest)
    if (!created.has(parent)) {
      await mkdir(parent, { recursive: true })
      created.add(parent)
    }
    await copyFile(path.join(root, file), dest, constants.COPYFILE_EXCL)
  }
}

export const compilerDeclaration = 'backend/node_modules/esbuild/lib/main.d.ts'
export async function compilerApi(root: string) {
  const file = path.join(root, compilerDeclaration)
  const info = await lstat(file)
  if (!info.isFile() || info.size > 256 * 1024 || !info.size) throw Error('无效的编译器声明')
  return readFile(file, 'utf8')
}
