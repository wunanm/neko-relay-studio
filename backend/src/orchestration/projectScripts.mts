import { required } from '../required.mts'
import { createHash } from 'node:crypto'
import { constants, copyFile, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { validateWorkspaceFile } from '../handoffBuilder.mts'

function fail(message: string, code = 'INVALID_PROJECT_SCRIPTS'): never {
  throw Object.assign(Error(message), { code, status: code === 'WORKSPACE_CHANGED' ? 409 : 400 })
}
const skip =
  /^(?:\.|node_modules$|dist$|build$|coverage$|out$|target$|__pycache__$|secrets?\b|credentials?\b|id_rsa\b|id_ed25519\b)|\.(?:pem|key|p12|pfx|sqlite|db|log|tsbuildinfo)$/i
const localRoot = async (root: string, options: { protectedPaths?: string[] }) => {
  if (
    typeof root !== 'string' ||
    !path.isAbsolute(root) ||
    /^[/\\]{2}/.test(root) ||
    path.resolve(root) === path.parse(root).root
  )
    fail('请选择具体的本地项目目录。')
  await validateWorkspaceFile(root, 'neko-check', options)
}
const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
const rel = (dir: string, name: string) => (dir ? `${dir}/${name}` : name)

export async function scriptCatalog(root: string, options: { protectedPaths?: string[] } = {}) {
  await localRoot(root, options)
  const queue = [''],
    scripts = []
  for (let i = 0; i < 150 && queue.length; i++) {
    const dir = required(queue.shift(), '项目目录')
    const entries = await readdir(path.join(root, dir), { withFileTypes: true })
    if (entries.some((e) => e.name === 'package.json' && e.isFile())) {
      const file = rel(dir, 'package.json')
      const { absolute } = await validateWorkspaceFile(root, file, options)
      if ((await lstat(absolute)).size > 1024 * 1024) fail(`${file} 过大`)
      const data = await readFile(absolute, 'utf8')
      let pkg: { scripts?: Record<string, string> } | undefined
      try {
        pkg = JSON.parse(data.replace(/^\uFEFF/, ''))
      } catch {
        fail(`${file} 无法解析。`)
      }
      const map = pkg?.scripts ?? {}
      for (const [name, command] of Object.entries(map ?? {})) {
        if (!/^[\w][\w:.-]{0,79}$/.test(name) || typeof command !== 'string' || !command.trim()) continue
        scripts.push({
          key: `${rel(dir, 'package.json')}#${name}`,
          dir,
          name,
          command,
          hash: digest(data),
          hooks: ['pre', 'post'].flatMap((p) =>
            typeof map[p + name] === 'string' ? [`${p + name} · ${map[p + name]}`] : []
          ),
        })
      }
    }
    if (!dir || dir.split('/').length < 3) {
      for (const e of entries)
        if (e.isDirectory() && !e.isSymbolicLink() && !skip.test(e.name)) queue.push(rel(dir, e.name))
    }
  }
  return scripts
}

function route(value: string) {
  if (typeof value !== 'string' || !/^\/(?!\/)(?:(?![\s\\#])[\x20-\uffff]){0,299}$/.test(value))
    fail('页面入口和健康检查需填写站内路径，例如 /dashboard。')
  return value
}
function port(n: number) {
  if (n !== 0 && (!Number.isInteger(n) || n < 1024 || n > 65535))
    fail('端口填 0 自动分配，或指定 1024 至 65535。')
  return n
}

function servicePort(script: { command: string; key: string } | undefined, requested?: number) {
  const fixed = script?.command.match(/(?:^|\s)--port(?:=|\s+)(\d+)(?=\s|$)/)
  const n = port(requested ?? 0)
  if (!fixed) return n
  const declared = port(Number(fixed[1]))
  if (!declared || (n && declared !== n)) fail(`${script?.key} 的 --port 与所选端口不符，请检查启动脚本。`)
  return declared
}

export async function resolveScripts(
  root: string,
  choice: {
    web: string
    api?: string
    webPort?: number
    apiPort?: number
    route?: string
    health?: string
    build?: string[]
    test?: string[]
  },
  options: { includeOutputs?: string[]; protectedPaths?: string[] } = {}
) {
  const scripts = await scriptCatalog(root, options)
  function find(key: string) {
    const script = scripts.find((s) => s.key === key)
    if (!script) fail('所选 npm 脚本不存在，请重新检测项目。')
    return script
  }
  const selected = (keys: string[]) => {
    if (!Array.isArray(keys) || keys.length > 8 || new Set(keys).size !== keys.length)
      fail('请检查要执行的项目脚本。')
    return keys.map(find)
  }
  const web = find(choice.web),
    api = choice.api ? find(choice.api) : undefined
  const webPort = servicePort(web, choice.webPort),
    apiPort = servicePort(api, choice.apiPort)
  if (api && (api.key === web.key || (apiPort && apiPort === webPort)))
    fail('前后端需使用不同脚本与端口，单服务应留空后端。')
  return {
    web,
    api,
    webPort,
    apiPort,
    route: route(choice.route ?? '/'),
    health: api && choice.health ? route(choice.health) : '',
    build: selected(choice.build ?? []),
    test: selected(choice.test ?? []),
  }
}

export type LiveScripts = Awaited<ReturnType<typeof resolveScripts>>
export function runs(config: LiveScripts) {
  return [...config.build, ...config.test, config.web, ...(config.api ? [config.api] : [])]
}
export function reservedFile(file: string) {
  return (
    file.split('/').some((p) => skip.test(p)) ||
    /(^|\/)(package(?:-lock)?\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock)$|(^|\/)(__tests__|tests?|specs?)\/|\.(test|spec)\./i.test(
      file
    )
  )
}

// The project fingerprint excludes generated output and installed dependencies.
// Only the local verifier receives this tree. Member prompts still use approved paths.
export async function projectTree(
  root: string,
  config: LiveScripts,
  options: { protectedPaths?: string[] },
  { stage, signal }: { stage?: string; signal?: AbortSignal } = {}
) {
  await localRoot(root, options)
  const hash = createHash('sha256')
  const manifests = new Map(runs(config).map((s) => [rel(s.dir, 'package.json'), s.hash]))
  const protectedFiles = new Set(
    options.protectedPaths?.filter(Boolean).map((p) => path.resolve(p).toLowerCase())
  )
  const packages: string[] = []
  let bytes = 0,
    count = 0
  async function visit(dir: string) {
    signal?.throwIfAborted()
    const entries = await readdir(path.join(root, dir), { withFileTypes: true })
    for (const item of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const file = rel(dir, item.name)
      if (item.isSymbolicLink() || skip.test(item.name)) continue
      if (item.isDirectory()) {
        await visit(file)
        continue
      }
      if (!item.isFile()) continue
      const src = path.join(root, file)
      if (protectedFiles.has(src.toLowerCase())) continue
      const info = await lstat(src)
      if (!info.isFile() || info.nlink > 1) continue
      bytes += info.size
      if (++count > 16000 || bytes > 256 * 1024 * 1024)
        fail('项目副本超过 16000 个文件或 256 MiB，请选择子项目。')
      const data = await readFile(src, { signal })
      const sha = digest(data)
      if (item.name === 'package.json') {
        if (manifests.has(file) && sha !== manifests.get(file))
          fail('脚本已更改，请重新检测并确认。', 'WORKSPACE_CHANGED')
        manifests.delete(file)
        packages.push(dir)
      }
      hash.update(JSON.stringify([file, sha]))
      if (stage) {
        await mkdir(path.dirname(path.join(stage, file)), { recursive: true })
        await writeFile(path.join(stage, file), data, { flag: 'wx' })
      }
    }
  }
  await visit('')
  if (manifests.size) fail('找不到批准的 package.json。', 'WORKSPACE_CHANGED')
  return { fingerprint: hash.digest('hex'), count, bytes, packages }
}

export async function copyDependencies(root: string, stage: string, packages: string[], signal: AbortSignal) {
  const pending = []
  for (const dir of new Set(['', ...packages])) {
    const name = path.join(dir, 'node_modules')
    const info = await lstat(path.join(root, name)).catch((e) => {
      if (e.code !== 'ENOENT') throw e
      return null
    })
    if (info?.isDirectory() && !info.isSymbolicLink()) pending.push({ name, folder: true })
  }
  async function copy({ name, folder }: { name: string; folder: unknown }) {
    signal.throwIfAborted()
    const from = path.join(root, name),
      to = path.join(stage, name)
    if (!folder) return copyFile(from, to, constants.COPYFILE_EXCL)
    await mkdir(to)
    for (const entry of await readdir(from, { withFileTypes: true })) {
      if (entry.name === '.vite' || entry.name === '.cache' || entry.isSymbolicLink()) continue
      if (entry.isFile() || entry.isDirectory())
        pending.push({ name: path.join(name, entry.name), folder: entry.isDirectory() })
    }
  }
  // Drain the entire batch before cleanup, even when a copy fails or the task is cancelled.
  while (pending.length) {
    signal.throwIfAborted()
    const results = await Promise.allSettled(pending.splice(-12).map(copy))
    const failure = results.find((r) => r.status === 'rejected')
    if (failure) throw failure.reason
  }
}
