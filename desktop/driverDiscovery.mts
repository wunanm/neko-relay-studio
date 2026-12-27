import { randomUUID } from 'node:crypto'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { managedModels } from '../backend/src/orchestration/drivers/kimi/profile.mts'
import { hash } from '../backend/src/orchestration/drivers/shared/cliResult.mts'

export type DiscoveryRoots = {
  home: string
  local?: string
  roaming?: string
  programFiles?: string
  npm?: string
}
type Candidate = { file: string; entry?: string; stamp: string; label: string }
export type DriverTarget = {
  id: 'kimi-code' | 'claude'
  executable: string
  adapter?: { file: string; entry?: string }
  profile?: string
  fingerprint: string
}
type Match = { target: DriverTarget; label: string; models: string[] }
const defaults = (): DiscoveryRoots => ({
  home: homedir(),
  local: process.env.LOCALAPPDATA,
  roaming: process.env.APPDATA,
  programFiles: process.env.ProgramFiles,
  npm: process.env.npm_config_prefix,
})
const inside = (base: string, file: string) => {
  const rel = path.relative(base, file)
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel))
}
function local(file: string) {
  return (
    path.isAbsolute(file) &&
    !file.startsWith('\\\\') &&
    !file.startsWith('//') &&
    !/[\0\r\n]/.test(file) &&
    !inside(process.cwd(), file) &&
    (process.platform !== 'win32' || /^[A-Za-z]:\\[^:]+$/.test(file))
  )
}
// Inspect only known names. Ignore PATH, project-local bins, shell shims,
// alternate streams, inherited symlinks and directory junctions.
async function stamp(file: string, max = 1024 * 1024 * 1024) {
  if (!local(file)) return
  try {
    const info = await lstat(file, { bigint: true })
    if (
      !info.isFile() ||
      info.nlink !== 1n ||
      info.size <= 0 ||
      info.size > max ||
      (await realpath(file)) !== file
    )
      return
    return hash([file, info.dev, info.ino, info.nlink, info.size, info.mtimeNs, info.ctimeNs].join('\n'))
  } catch {
    return
  }
}
async function firstFiles(paths: Map<string, string>) {
  const hits: Candidate[] = []
  for (const [file, label] of paths) {
    const version = await stamp(file)
    if (version) hits.push({ file, label, stamp: version })
  }
  return hits
}
function folders(roots: DiscoveryRoots) {
  const userBin = path.join(roots.home, '.local', 'bin')
  const localData = roots.local ?? path.join(roots.home, 'AppData', 'Local')
  const roaming = roots.roaming ?? path.join(roots.home, 'AppData', 'Roaming')
  const programs = path.join(localData, 'Programs')
  const node = roots.programFiles && path.join(roots.programFiles, 'nodejs')
  const npm = [path.join(roaming, 'npm'), path.join(roots.home, '.npm-global'), node, roots.npm].filter(
    (d): d is string => !!d && local(d)
  )
  const bins = new Map<string, string>([
    [userBin, '.local/bin'],
    [localData, '%LOCALAPPDATA%'],
    [programs, 'Programs'],
    [path.join(localData, 'bin'), 'Local/bin'],
  ])
  for (const bin of npm) bins.set(bin, 'npm global')
  return { userBin, localData, roaming, programs, node, npm: [...new Set(npm)], bins }
}
const exe = (name: string) => (process.platform === 'win32' ? `${name}.exe` : name)
function locate(roots: DiscoveryRoots, name: string, subdirs: string[]) {
  const { localData, programs, bins } = folders(roots)
  for (const dir of subdirs) {
    bins.set(path.join(localData, dir), dir)
    bins.set(path.join(programs, dir), `Programs/${dir}`)
  }
  const paths = new Map<string, string>()
  for (const [bin, label] of bins) paths.set(path.join(bin, exe(name)), label)
  return paths
}
async function kimiTargets(roots: DiscoveryRoots) {
  const { home } = roots
  const { localData, roaming } = folders(roots)
  const paths = locate(roots, 'kimi', ['kimi', 'Kimi Code', 'Kimi/bin', 'KimiCode'])
  paths.set(path.join(roaming, 'uv', 'tools', 'kimi-cli', 'Scripts', exe('kimi')), 'uv · kimi-cli')
  const programs = await firstFiles(paths)
  const profiles = new Map<string, string>([
    [path.join(home, '.kimi'), '~/.kimi'],
    [path.join(localData, 'KimiCode'), 'Local/KimiCode'],
    [path.join(roaming, 'KimiCode'), 'Roaming/KimiCode'],
  ])
  const matches: Match[] = []
  for (const [profile, name] of profiles) {
    const file = path.join(profile, 'config.toml')
    const config = await stamp(file, 262144)
    const login = await stamp(path.join(profile, 'credentials', 'kimi-code.json'), 1048576)
    // No access to the OAuth payload. The sealed binding also changes when
    // either the login file or the login-generated model configuration changes.
    if (!config || !login) continue
    const models = managedModels(await readFile(file, 'utf8').catch(() => ''))
    if (!models.length) continue
    for (const program of programs)
      matches.push({
        label: `${program.label} · ${name}`,
        models,
        target: {
          id: 'kimi-code',
          profile,
          executable: program.file,
          fingerprint: hash(program.stamp + config + login),
        },
      })
  }
  const hint = !programs.length
    ? '未找到 Kimi CLI，请先安装官方客户端。'
    : !matches.length
      ? '请使用 Kimi Code 登录，确认官方配置中有可用型号。'
      : ''
  return { matches, hint }
}
async function npmAdapter(prefix: string, node: Candidate) {
  const dir = path.join(prefix, 'node_modules', '@agentclientprotocol', 'claude-agent-acp')
  const manifest = path.join(dir, 'package.json'),
    entry = path.join(dir, 'dist', 'index.js')
  const meta = await stamp(manifest, 262144)
  const script = await stamp(entry, 16777216)
  if (!meta || !script) return
  try {
    const pkg = JSON.parse(await readFile(manifest, 'utf8'))
    if (
      pkg.name !== '@agentclientprotocol/claude-agent-acp' ||
      !['dist/index.js', './dist/index.js'].includes(pkg.bin?.['claude-agent-acp'])
    )
      return
    return {
      file: node.file,
      entry,
      stamp: hash(node.stamp + meta + script),
      label: 'npm · claude-agent-acp',
    }
  } catch {
    return
  }
}
async function claudeTargets(roots: DiscoveryRoots) {
  const { node, npm, programs, userBin } = folders(roots)
  const bins = locate(roots, 'claude', ['Claude', 'ClaudeCode', 'claude-agent-acp'])
  for (const dir of npm)
    bins.set(
      path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', exe('claude')),
      'npm · Claude Code'
    )
  const clients = await firstFiles(bins)
  const adapters = await firstFiles(
    locate(roots, 'claude-agent-acp', ['Claude', 'ClaudeCode', 'claude-agent-acp'])
  )
  const nodes = new Map<string, string>()
  for (const dir of [node, path.join(programs, 'nodejs'), userBin, ...npm])
    if (dir) nodes.set(path.join(dir, exe('node')), 'Node.js')
  const [runtime] = await firstFiles(nodes)
  if (runtime)
    for (const dir of npm) {
      const candidate = await npmAdapter(dir, runtime)
      if (candidate) adapters.push(candidate)
    }
  const matches: Match[] = []
  for (const cli of clients)
    for (const adapter of adapters) {
      if (matches.length >= 24) break
      matches.push({
        label: `${cli.label} · ${adapter.label}`,
        models: ['sonnet', 'opus', 'haiku'],
        target: {
          id: 'claude',
          executable: cli.file,
          adapter: { file: adapter.file, entry: adapter.entry },
          fingerprint: hash(cli.stamp + adapter.stamp),
        },
      })
    }
  const hint = !clients.length
    ? '未找到 Claude Code，请先安装并登录。'
    : !matches.length
      ? '已发现 Claude Code，还需官方 ACP 适配器。npm 版需本机 Node.js 22 或更高版本。'
      : ''
  return { matches, hint }
}
export function acpDiscovery(roots: DiscoveryRoots = defaults()) {
  let version = 0
  const tickets = new Map<string, Match & { deadline: number }>()
  const list = (id: string) =>
    id === 'kimi-code' ? kimiTargets(roots) : id === 'claude' ? claudeTargets(roots) : undefined
  async function scan(id: string) {
    const epoch = ++version
    tickets.clear()
    const result = await list(id)
    if (!result || epoch !== version) throw Error('探测已过期，请重试。')
    const choices = result.matches.map((match) => {
      const ticket = randomUUID()
      tickets.set(ticket, { ...match, deadline: Date.now() + 300000 })
      return { id, label: match.label, models: match.models, ticket }
    })
    return { choices, hint: result.hint }
  }
  async function verify(target: DriverTarget, model: string) {
    const result = await list(target.id)
    const found = result?.matches.find((m) => JSON.stringify(m.target) === JSON.stringify(target))
    if (!found || (target.id === 'kimi-code' && !found.models.includes(model)))
      throw Error('本机程序、登录或型号已变化，请重新探测并保存。')
  }
  async function take(id: string, ticket: string, model: string) {
    const choice = tickets.get(ticket)
    tickets.delete(ticket)
    if (!choice || choice.target.id !== id || Date.now() >= choice.deadline)
      throw Error('探测结果已过期，请重新探测。')
    await verify(choice.target, model)
    return choice.target
  }
  return {
    scan,
    take,
    verify,
    reset() {
      version++
      tickets.clear()
    },
  }
}
