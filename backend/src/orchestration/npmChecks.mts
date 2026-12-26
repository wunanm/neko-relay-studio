import type { EnvironmentContext } from './environment.mjs'
type CommandStatus = { code: string; status: string; detail: string; fix?: string }
import { required } from '../required.mjs'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import path from 'node:path'
import { validateWorkspaceFile, normalizeRelativePath } from '../handoffBuilder.mjs'
import { exclusion } from './workspace/policy.mjs'
import { runs } from './projectScripts.mjs'

const semver = createRequire(import.meta.url)('semver')
const windows = process.platform === 'win32'
const join = path.posix.join
const namePattern = /^(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*$/
const shortList = (items: unknown[]) =>
  items.slice(0, 4).join('、') + (items.length > 4 ? ` 等 ${items.length} 项` : '')
const limits = { entries: 256, dirs: 64 }
const modules = 'node_modules'
const fileAt = (dir: string, file: string) => (dir ? `${dir}/${file}` : file)
const issue = '请在可信项目中按锁文件安装依赖，完成后复查。'

function compatible(version: string, spec: string) {
  if (typeof spec !== 'string' || spec.length > 160 || typeof version !== 'string' || version.length > 80)
    return
  try {
    if (semver.valid(version) && semver.validRange(spec)) return semver.satisfies(version, spec)
  } catch {}
}

// The live verifier copies only regular files from node_modules at the
// root and at package boundaries. Follow the same rules for hoisted modules.
async function ordinary(root: string, relative: string, options: EnvironmentContext['options']) {
  try {
    const { absolute } = await validateWorkspaceFile(root, relative, options)
    const info = await lstat(absolute)
    return info.isFile() && !info.isSymbolicLink() ? { absolute, size: info.size } : undefined
  } catch {
    return
  }
}

async function manifest(root: string, relative: string, options: EnvironmentContext['options']) {
  const file = await ordinary(root, relative, options)
  if (!file || file.size > 1024 * 1024) return
  try {
    const bytes = await readFile(file.absolute)
    if (bytes.length > 1024 * 1024) return
    const pkg = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''))
    if (pkg && typeof pkg === 'object' && !Array.isArray(pkg))
      return { pkg, hash: createHash('sha256').update(bytes).digest('hex') }
  } catch {}
}

async function lookupDirs(root: string, dir: string, options: EnvironmentContext['options']) {
  const list = []
  for (let current = dir; current && current !== '.'; current = path.posix.dirname(current)) {
    if (current === dir || (await ordinary(root, join(current, 'package.json'), options))) list.push(current)
  }
  return [...list, '']
}

async function checkDependencies(
  ctx: EnvironmentContext,
  pkg: Record<string, Record<string, unknown> | undefined>,
  dirs: string[],
  label: string
) {
  const { root, options, add, signal } = ctx
  const required = new Map(),
    optional = new Set(Object.keys(pkg.optionalDependencies ?? {}))
  let uncertain = false
  function processGroup(group: string) {
    const deps = pkg[group]
    if (deps == null) return
    if (typeof deps !== 'object' || Array.isArray(deps)) {
      uncertain = true
      return
    }
    for (const [name, spec] of Object.entries(deps)) {
      if (optional.has(name) || required.has(name)) continue
      if (!namePattern.test(name) || name.length > 214 || required.size >= limits.entries) {
        uncertain = true
        continue
      }
      required.set(name, { spec, dev: group === 'devDependencies' })
    }
  }
  for (const group of ['dependencies', 'devDependencies']) {
    processGroup(group)
  }
  const missing: unknown[] = [],
    different = [],
    dev: unknown[] = []
  let checked = 0
  for (const [name, { spec, dev: isDev }] of required) {
    signal?.throwIfAborted()
    let found: Awaited<ReturnType<typeof manifest>>
    for (const dir of dirs) {
      const relative = join(dir, modules, name, 'package.json')
      found = await manifest(root, relative, options)
      if (found) break
    }
    if (!found) {
      ;(isDev ? dev : missing).push(name)
      continue
    }
    const ok = compatible(found.pkg.version, spec)
    if (ok === false) different.push(name)
    else if (ok === undefined) uncertain = true
    else checked++
  }
  if (missing.length)
    add(
      'dependencies',
      'MISSING_DEPENDENCY',
      'blocked',
      label,
      `缺少可复制的直接依赖 · ${shortList(missing)}`,
      issue
    )
  if (different.length)
    add(
      'dependencies',
      'VERSION_MISMATCH',
      'warning',
      label,
      `依赖版本与声明不符 · ${shortList(different)}`,
      issue
    )
  if (dev.length)
    add(
      'dependencies',
      'MISSING_DEV_DEPENDENCY',
      'warning',
      label,
      `开发依赖未就绪 · ${shortList(dev)}`,
      issue
    )
  if (uncertain)
    add(
      'dependencies',
      'DEPENDENCY_UNCERTAIN',
      'warning',
      label,
      '部分声明超出检查范围或无法静态核对版本。',
      '请核对本地路径、工作区依赖及锁文件。'
    )
  if (checked || (!required.size && !uncertain))
    add(
      'dependencies',
      'DEPENDENCIES',
      'ready',
      label,
      checked ? `已核对 ${checked} 个直接依赖版本。` : '未声明必需的直接依赖。'
    )
}

async function commandStatus(
  ctx: EnvironmentContext,
  pkg: { scripts?: Record<string, unknown> },
  cmd: { dir: string; name: string },
  dirs: string[]
) {
  const { root, tools, options, project } = ctx
  const seen = new Set()
  let remaining = 64
  const missing = (what: string) => ({
    code: 'COMMAND_MISSING',
    status: 'blocked',
    detail: what,
    fix: '请检查脚本入口、本机工具或本地依赖后复查。',
  })
  const uncertain = {
    code: 'COMMAND_UNCERTAIN',
    status: 'warning',
    detail: '动态命令或复杂参数需要在授权后验证。',
  }
  const good = { code: 'COMMAND_READY', status: 'ready', detail: '已找到命令及可静态核对的入口。' }
  async function inspect(text: unknown): Promise<CommandStatus> {
    if (--remaining < 0 || typeof text !== 'string' || !text.trim() || text.length > 2048) return uncertain
    async function applyTextX60R(text: string) {
      for (const command of text.split('&&')) {
        const result = await inspect(command)
        if (result.status !== 'ready') return result
      }
      return good
    }
    if (text.includes('&&') && !/["'\x60$%()\r\n]/.test(text)) {
      return await applyTextX60R(text)
    }
    if (/[|&;<>\x60$%()\r\n]/.test(text)) return uncertain
    const parts = text.trim().split(/\s+/)
    const bin = parts.shift() ?? ''
    function applyBinNpmRun() {
      const name = ['test', 'start'].includes(parts[0]) ? parts[0] : parts[1]
      if (!/^[\w][\w:.-]{0,79}$/.test(name ?? '')) return uncertain
      return script(name)
    }
    if (bin === 'npm' && ['run', 'run-script', 'test', 'start'].includes(parts[0])) {
      return applyBinNpmRun()
    }
    async function applyBinNode() {
      if (parts.length === 0) return uncertain
      if (parts[0] === '--test') parts.shift()
      if (!parts.length) return good
      if (parts[0].startsWith('-')) return uncertain
      const entry = parts[0].replace(/^(['"])([^'"]+)\1$/, '$2')
      if (!/^[\w./-]+\.[cm]?[jt]s$/i.test(entry) || path.posix.isAbsolute(entry)) return uncertain
      const file = join(cmd.dir, entry)
      try {
        normalizeRelativePath(file)
      } catch {
        return missing('入口超出项目副本。')
      }
      if (file.split('/').some((p, i, a) => p.startsWith('.') || exclusion(p, i < a.length - 1, [])))
        return uncertain
      if (project.files?.includes(file)) return uncertain
      if (await ordinary(root, file, options)) return good
      return missing(`未找到脚本入口 · ${file}`)
    }
    if (bin === 'node') {
      return await applyBinNode()
    }
    if (
      [
        'npm',
        'npx',
        'pnpm',
        'yarn',
        'echo',
        'exit',
        'cd',
        'set',
        'copy',
        'del',
        'mkdir',
        'rmdir',
        'start',
        'call',
      ].includes(bin ?? '') ||
      !/^[\w][\w.-]{0,90}$/.test(bin)
    )
      return uncertain
    for (const dir of dirs) {
      function resolveWindowsCmdExe() {
        return windows ? ['.cmd', '.exe', '.bat', '.com'] : ['']
      }
      for (const ext of resolveWindowsCmdExe()) {
        if (await ordinary(root, join(dir, modules, '.bin', bin + ext), options)) return good
      }
    }
    if (tools.find(bin, true)) return good
    return missing(`找不到可执行命令 · ${bin}`)
  }
  async function script(name: string): Promise<CommandStatus> {
    if (seen.has(name)) return missing('npm 脚本循环引用。')
    if (seen.size >= 12) return uncertain
    if (!Object.hasOwn(pkg.scripts ?? {}, name)) return missing('被引用的 npm 脚本不存在。')
    seen.add(name)
    let result = good
    for (const part of [`pre${name}`, name, `post${name}`]) {
      if (!Object.hasOwn(pkg.scripts ?? {}, part)) continue
      const item = await inspect(required(pkg.scripts, 'pkg.scripts')[part])
      if (item.status === 'blocked') return item
      if (item.status === 'warning') result = item
    }
    seen.delete(name)
    return result
  }
  return script(cmd.name)
}

export async function checkNpm(ctx: EnvironmentContext, versions: Record<string, string | undefined>) {
  const { root, project, add, options } = ctx
  const selected = runs(required(project.live, 'live'))
  const dirs = [...new Set(selected.map((cmd) => cmd.dir))]
  for (const dir of dirs.slice(0, limits.dirs)) {
    const label = fileAt(dir, 'package.json')
    const data = await manifest(root, label, options)
    const cmds = selected.filter((cmd) => cmd.dir === dir)
    if (!data || cmds.some((c) => c.hash !== data.hash)) {
      add(
        'commands',
        'WORKSPACE_CHANGED',
        'blocked',
        label,
        '脚本清单已变化或不可读。',
        '请重新选择脚本并确认计划。'
      )
      continue
    }
    const { pkg } = data
    for (const tool of ['node', 'npm']) {
      const range = pkg.engines?.[tool]
      if (range === undefined || !versions[tool]) continue
      const ok = compatible(versions[tool], range)
      const safe =
        typeof range === 'string' && range.length <= 70 && /^[0-9.xXv\s~^<>=*|-]+$/.test(range)
          ? range
          : '声明的版本范围'
      if (!ok)
        add(
          'runtime',
          'ENGINE_RANGE',
          ok === false ? 'blocked' : 'warning',
          label,
          `${tool} ${versions[tool]}${ok === false ? ' 不符合 ' : ' 无法核对 '}${safe}`,
          '请切换到项目要求的工具版本后重启 Neko。'
        )
    }
    const lookup = await lookupDirs(root, dir, options)
    await checkDependencies(ctx, pkg, lookup, label)
    for (const cmd of cmds) {
      const { code, status, detail, fix } = await commandStatus(ctx, pkg, cmd, lookup)
      add('commands', code, status, cmd.key, detail, fix)
    }
  }
}
