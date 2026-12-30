import { lstat, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'

// A closed list of declarations from the application's locked dependencies.
// The target workspace never supplies packages, resolver settings or plugins.
type HostLibraries = { react: boolean; vite: boolean; icons: boolean; zod: boolean; openui: boolean }
const all: HostLibraries = { react: true, vite: true, icons: true, zod: true, openui: true }
export async function libraryFiles(root: string, profile: HostLibraries = all) {
  const files = new Map<string, string>()
  const front = 'frontend/node_modules/'
  const folders = new Set<string>()
  async function directory(relative: string) {
    if (folders.has(relative)) return
    const parent = path.posix.dirname(relative)
    if (parent !== '.') await directory(parent)
    if (!(await lstat(path.join(root, relative))).isDirectory()) throw Error('类型库目录无效')
    folders.add(relative)
  }
  function add(relative: string, dest = relative) {
    files.set(front + relative, dest)
  }
  if (profile.react || profile.icons || profile.openui) {
    for (const p of ['@types/react', '@types/react-dom', '@types/prop-types', 'csstype']) {
      add(`${p}/index.d.ts`)
      add(`${p}/LICENSE`)
    }
    for (const file of ['global', 'jsx-runtime', 'jsx-dev-runtime']) add(`@types/react/${file}.d.ts`)
  }
  if (profile.icons) {
    add('lucide-react/dist/lucide-react.d.ts', 'lucide-react/index.d.ts')
    add('lucide-react/LICENSE')
  }
  if (profile.vite) {
    add('vite/LICENSE.md')
    add('vite/client.d.ts')
    for (const name of ['importMeta', 'importGlob', 'hot', 'customEvent', 'hmrPayload'])
      add(`vite/types/${name}.d.ts`)
  }
  if (profile.openui) {
    for (const mod of ['@openuidev/react-lang', '@openuidev/lang-core']) {
      add(`${mod}/LICENSE`)
      add(`${mod}/dist/index.d.mts`, `${mod}/index.d.ts`)
    }
    const library = '@openuidev/lang-core'
    const dist = `${front}${library}/dist`
    await directory(dist)
    const chunks = (await readdir(path.join(root, dist))).filter((n) => /^validation-[\w-]+\.d\.mts$/.test(n))
    if (chunks.length !== 1) throw Error('缺少组件库声明')
    add(`${library}/dist/${chunks[0]}`, `${library}/${chunks[0]}`)
  }
  if (profile.zod || profile.openui) {
    for (const name of ['LICENSE', 'index.d.ts', 'v4/index.d.ts'])
      files.set(`node_modules/zod/${name}`, `zod/${name}`)
    for (const group of ['core', 'classic', 'mini', 'locales']) {
      const folder = `zod/v4/${group}`
      const mod = `node_modules/${folder}`
      await directory(mod)
      const names = await readdir(path.join(root, mod))
      if (!names.includes('index.d.ts')) throw Error('缺少校验库声明')
      for (const name of names.sort())
        if (/^[\w-]+\.d\.ts$/.test(name)) files.set(`${mod}/${name}`, `${folder}/${name}`)
    }
  }
  let bytes = 0
  for (const file of files.keys()) {
    await directory(path.posix.dirname(file))
    const stat = await lstat(path.join(root, file))
    bytes += stat.size
    if (!stat.isFile() || !stat.size || bytes > 10 * 1024 * 1024) throw Error('宿主类型库文件无效')
  }
  return files
}

const format = 'neko-type-libraries-v1'
// Generate a deterministic resource at build time. Keep packages and their
// executable code out of the deployed type checker.
export async function buildTypeLibraries(root: string, dist: string, check: boolean) {
  const entries: Record<string, string> = {}
  for (const [file, target] of await libraryFiles(root)) {
    if (Object.hasOwn(entries, target)) throw Error('重复的声明路径')
    entries[target] = await readFile(path.join(root, file), 'utf8')
  }
  const data = gzipSync(Buffer.from(JSON.stringify({ format, entries })))
  const dest = path.join(dist, 'backend/type-libraries.json.gz')
  const previous = await lstat(dest).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  if (previous) {
    if (!previous.isFile() || previous.nlink !== 1 || previous.size > 12 * 1024 * 1024)
      throw Error('无效声明包路径')
    const old = await readFile(dest)
    if (data.equals(old)) return false
    if (JSON.parse(gunzipSync(old, { maxOutputLength: 16 * 1024 * 1024 }).toString()).format !== format)
      throw Error('拒绝覆盖未知资源')
  }
  if (check) throw Error('宿主声明包缺失或过期')
  const tmp = path.join(dist, 'backend', `.types-${process.pid}.new`)
  await writeFile(tmp, data, { flag: 'wx' })
  await rename(tmp, dest)
  return true
}
