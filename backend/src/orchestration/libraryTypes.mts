import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'

const decompress = promisify(gunzip)

export type HostLibraries = { react: boolean; vite: boolean; icons: boolean; zod: boolean; openui: boolean }
const location = new URL(
  import.meta.url.endsWith('.mts')
    ? '../../../.dist-node/backend/type-libraries.json.gz'
    : '../../type-libraries.json.gz',
  import.meta.url
)

function enabled(name: string, p: HostLibraries) {
  if (name.startsWith('vite/')) return p.vite
  if (name.startsWith('lucide-react/')) return p.icons
  if (name.startsWith('@openuidev/')) return p.openui
  if (name.startsWith('zod/')) return p.zod || p.openui
  if (/^(?:@types\/(?:react|react-dom|prop-types)|csstype)\//.test(name))
    return p.react || p.icons || p.openui
  return false
}

// The backend reads a host-owned data resource, never a project installation.
// Only declaration files can enter the isolated compiler; licenses stay in the bundle.
export async function stageLibraries(dir: string, profile: HostLibraries, signal?: AbortSignal) {
  if (!Object.values(profile).some(Boolean)) return
  const stat = await lstat(location)
  if (!stat.isFile() || stat.size > 12 * 1024 * 1024) throw Error('声明包路径无效')
  const raw = await decompress(await readFile(location, { signal }), { maxOutputLength: 16 * 1024 * 1024 })
  signal?.throwIfAborted()
  const data = JSON.parse(raw.toString('utf8'))
  if (data?.format !== 'neko-type-libraries-v1' || !data.entries) throw Error('声明包无效')
  const folders = new Set<string>()
  for (const [name, body] of Object.entries(data.entries)) {
    signal?.throwIfAborted()
    if (!enabled(name, profile) || !name.match(/\.d\.m?ts$/)) continue
    if (!/^(?:@?[\w-]+\/)+[\w.-]+\.d\.m?ts$/.test(name) || typeof body !== 'string')
      throw Error('类型声明路径无效')
    const dest = path.join(dir, 'node_modules', name)
    const folder = path.dirname(dest)
    if (!folders.has(folder)) {
      await mkdir(folder, { recursive: true })
      folders.add(folder)
    }
    await writeFile(dest, body, { flag: 'wx', signal })
  }
}
