import { required } from '../required.mjs'
import { errorInfo } from '../errorInfo.mjs'
import { access, constants, mkdir, writeFile, readFile, lstat, readdir } from 'node:fs/promises'
import path from 'node:path'
import { validateWorkspaceFile, normalizeRelativePath } from '../handoffBuilder.mjs'
import { sha256 } from './workspace/manifest.mjs'
import { exclusion, localDirectory, contains } from './workspace/policy.mjs'
import { binaries, command, parseToml, problem, scratchSpace, toolEnv } from './projectProcess.mjs'
import { pythonPlan } from './pythonEnv.mjs'
import { projectTargets } from './adapterCatalog.mjs'

type ProjectTarget = ReturnType<typeof projectTargets>['targets'][number]
type Add = (area: string, code: string, status: string, name: string, detail: string, fix?: string) => void
type ProbeOptions = {
  root: string
  tools: ReturnType<typeof import('./hostTools.mjs').hostTools>
  pythonExecutable?: string
  pythonWheels?: string
  signal?: AbortSignal
  options?: Parameters<typeof validateWorkspaceFile>[2]
}
type Inputs = {
  root: string
  target: ProjectTarget
  read: { (file: string): Promise<string>; (file: string, optional: true): Promise<string | null> }
  work: string
  run: (file: string, args: string[]) => Promise<string | undefined>
  files: Record<string, string>
  add: Add
}
type CargoEntry = { path?: string; harness?: boolean }
type Dependency = { path?: string; git?: string; workspace?: boolean; registry?: string; package?: string }
type CargoManifest = {
  workspace?: {
    members: string[]
    exclude?: unknown
    package?: { 'rust-version'?: string }
    dependencies?: Record<string, Dependency>
  }
  package?: {
    name?: string
    workspace?: unknown
    build?: unknown
    readme?: unknown
    'license-file'?: unknown
    'rust-version'?: unknown
  }
  lib?: CargoEntry
  bin?: CargoEntry[]
  test?: CargoEntry[]
  bench?: CargoEntry[]
  example?: CargoEntry[]
  patch?: unknown
  replace?: unknown
  target?: Record<string, Record<string, Record<string, Dependency>>>
  [key: string]: unknown
}
export type TestTarget = ProjectTarget & {
  version: string
  tests: string[]
  python?: Awaited<ReturnType<typeof pythonPlan>>
  digests?: Record<string, string>
  locked?: boolean
  vendor?: boolean
  workspace?: string[]
  cargo?: string
}
export type ProjectTestPlan = {
  id: string
  hash: string
  hashes: Record<string, string | null>
  targets: TestTarget[]
}
const labels = { go: 'Go', rust: 'Rust', node: 'Node.js', python: 'Python' }
const issues: Record<string, string> = {
  GO_UNAVAILABLE: '请安装 Go 1.20+ 并重启，或把 NEKO_GO_EXECUTABLE 指向项目外的 go 可执行文件。',
  GO_MANIFEST: '请检查根目录 go.mod、最低 Go 版本和 replace。请选择单个模块，不解析 go.work 或本地替换。',
  GO_DEPS: '请先在受信任环境中准备 vendor/modules.txt 及依赖源码。验收时不联网或使用全局模块缓存。',
  RUST_UNAVAILABLE: '请安装含 cargo、rustc 和 rustdoc 的稳定工具链，确认 PATH 或 rustup 默认工具链后重启。',
  RUST_LINKER: '请检查 Rust 目标标准库、链接器和系统 SDK。Windows MSVC 需要 Visual Studio C++ 生成工具。',
  RUST_MANIFEST:
    '请选择带有效 Cargo.toml 的单包或显式列举成员的工作区，检查最低 Rust 版本、目标路径、测试框架与构建配置。',
  RUST_DEPS: '外部依赖需要 Cargo.lock 及项目内 cargo vendor 副本。暂不支持 Git、路径依赖或工作区继承。',
  NODE_MANIFEST: '请检查 package.json。联合验收使用内置 Node.js，支持 JS 源码、内置模块及本地相对依赖。',
  PYTEST_TOOLCHAIN: '请检查 NEKO_PYTHON_EXECUTABLE、NEKO_PYTHON_WHEELS 及 Python 离线依赖。',
  TEST_FILES:
    '请提供项目自带的测试。Go 需要 *_test.go，Node.js 需要 *.test.js 或 *.spec.js（也支持 mjs、cjs）。',
  READ_ONLY_SOURCE: '选中的业务源码只读。请使用可写的项目副本，避免直接修改依赖缓存中的原件。',
  TEST_STORAGE: '请把宿主系统临时目录设置在项目之外。',
  TEST_INPUT: '请核对授权目录、清单和测试文件，排除链接、不可读文件、超大目录或不安全路径。',
  WORKSPACE_CHANGED: '工具版本、清单或只读测试已变化。请恢复已批准的版本或重新核对计划。',
}
const compare = (a: string, b: string) => {
  const parts = b.split('.').map(Number)
  return (
    a
      .split('.')
      .map((v, i) => Number(v) - (parts[i] ?? 0))
      .find(Boolean) ?? 0
  )
}
const filename = (target: { root: string }, name: string) =>
  target.root === '.' ? name : `${target.root}/${name}`
const decoder = new TextDecoder('utf-8', { fatal: true })
const canonical = (value: unknown) =>
  JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]])
        )
      : v
  )
export const planHash = (plan: unknown) => sha256(canonical(plan))

async function testFiles(root: string, id: string, signal: AbortSignal) {
  const names = [],
    queue = ['']
  let count = 0
  for (const dir of queue) {
    signal?.throwIfAborted()
    if (dir && id === 'go' && (await exists(path.join(root, dir, 'go.mod')))) continue
    if (dir && id === 'node' && (await exists(path.join(root, dir, 'package.json')))) continue
    for (const entry of await readdir(path.join(root, dir), { withFileTypes: true })) {
      if (++count > 20000 || queue.length > 2000) throw problem('TEST_INPUT')
      const { name } = entry
      if (
        name.startsWith('.') ||
        entry.isSymbolicLink() ||
        exclusion(name, entry.isDirectory(), []) ||
        /^(vendor|venv)$/i.test(name) ||
        (id === 'go' && /^(?:testdata|_.*)$/.test(name))
      )
        continue
      function applyEntryIsDirectory() {
        if (id !== 'rust' || dir || name === 'tests') queue.push(`${dir + name}/`)
      }
      function matchesEntryIsFileGo() {
        return (
          entry.isFile() &&
          (id === 'go'
            ? /_test\.go$/.test(name)
            : id === 'rust'
              ? dir && name.endsWith('.rs')
              : id === 'python'
                ? /^(?:test_.*|.*_test|test|conftest)\.py$/i.test(name) ||
                  (/(?:^|\/)tests?\//i.test(dir) && name.endsWith('.py'))
                : /\.(?:test|spec)\.[cm]?js$/.test(name))
        )
      }
      if (entry.isDirectory()) {
        applyEntryIsDirectory()
      } else if (matchesEntryIsFileGo()) names.push(dir + name)
      if (names.length > 1024) throw problem('TEST_INPUT')
    }
  }
  // Rust has inline tests and pytest can specify custom discovery patterns.
  if ((id === 'node' || id === 'go') && !names.length) throw problem('TEST_FILES')
  return names.sort()
}
async function exists(file: string) {
  return lstat(file).catch((e) => {
    if (e.code !== 'ENOENT') throw e
    return null
  })
}

// Check only trusted tools and copies of data files here. Project imports,
// build scripts, tests and candidate source are deferred until approval.
async function goPlan({ read, files, work, run, add }: Inputs) {
  const version = (await run(files.go, ['version']))?.match(/^go version go(\d+\.\d+(?:\.\d+)?) /)?.[1]
  if (!version || compare(version, '1.20') < 0) throw problem('GO_UNAVAILABLE')
  const source = await read('go.mod', true)
  if (!source) throw problem('GO_MANIFEST')
  await writeFile(path.join(work, 'go.mod'), source, { flag: 'wx' })
  let mod:
    | {
        Module?: { Path: string }
        Replace?: object[]
        Go?: string
        Require?: { Path: string; Version: string }[]
      }
    | undefined
  try {
    mod = JSON.parse(required(await run(files.go, ['mod', 'edit', '-json']), 'go.mod'))
  } catch {}
  if (!mod?.Module?.Path || mod.Replace?.length || (mod.Go && compare(version, mod.Go) < 0))
    throw problem('GO_MANIFEST')
  const modules = await read('vendor/modules.txt', true)
  const vendor = modules !== null
  await read('go.sum', true)
  if (mod.Require?.length) {
    const listed = new Set(modules?.split(/\r?\n/).filter((line: string) => line.startsWith('# ')))
    if (mod.Require.some((m) => !listed.has(`# ${m.Path} ${m.Version}`))) throw problem('GO_DEPS')
  }
  add('runtime', 'GO', 'ready', `Go ${version}`, '已核对模块和本机版本，关闭 cgo 及自动下载工具链。')
  add(
    'dependencies',
    'GO_MODULE',
    'ready',
    'Go 模块',
    vendor ? '仅使用项目中的 vendor 依赖。' : '仅使用标准库与模块内的包。'
  )
  const initial = { version, vendor }
  const resultWithOptions: typeof initial & { workspace?: string[] } = initial
  return resultWithOptions
}

function validateCargo(manifest: CargoManifest, version: string) {
  const pkg = manifest?.package
  const fail: () => never = () => {
    throw problem('RUST_MANIFEST')
  }
  if (
    !pkg ||
    typeof pkg.name !== 'string' ||
    !pkg.name ||
    manifest.workspace ||
    pkg.workspace ||
    manifest.patch ||
    manifest.replace
  )
    fail()
  const min = pkg['rust-version']
  if (
    min !== undefined &&
    (typeof min !== 'string' || !/^\d+\.\d+(?:\.\d+)?$/.test(min) || compare(version, min) < 0)
  )
    fail()
  const safe = (value: unknown) => {
    if (typeof value !== 'string') fail()
    try {
      normalizeRelativePath(value)
    } catch {
      fail()
    }
  }
  for (const field of [pkg.build, pkg.readme, pkg['license-file']])
    if (field != null && typeof field !== 'boolean') safe(field)
  for (const t of [
    manifest.lib,
    ...(manifest.bin ?? []),
    ...(manifest.test ?? []),
    ...(manifest.bench ?? []),
    ...(manifest.example ?? []),
  ]) {
    if (t?.path !== undefined) safe(t.path)
    if (t?.harness === false) fail()
  }
  const dependencies = new Set<string>()
  for (const part of [manifest, ...Object.values(manifest.target ?? {})]) {
    for (const key of [
      'dependencies',
      'build-dependencies',
      'dev-dependencies',
      'build_dependencies',
      'dev_dependencies',
    ]) {
      for (const [name, dep] of Object.entries<Dependency>((part[key] ?? {}) as Record<string, Dependency>)) {
        if (
          typeof dep !== 'string' &&
          (!dep ||
            typeof dep !== 'object' ||
            ['path', 'git', 'workspace', 'registry', 'registry-index'].some((k) => Object.hasOwn(dep, k)))
        )
          throw problem('RUST_DEPS')
        dependencies.add(dep.package ?? name)
      }
    }
  }
  return dependencies
}

async function checkVendor(
  root: string,
  read: (file: string) => Promise<string>,
  lock: string | null,
  dependencies: Set<string>
) {
  const vendor = await exists(path.join(root, 'vendor'))
  if (!lock || !vendor?.isDirectory()) throw problem('RUST_DEPS')
  const packages = parseToml(lock).package
  if (!Array.isArray(packages) || !packages.length) throw problem('RUST_DEPS')
  const registry = packages.filter((p) => p.source)
  if (
    registry.some(
      (p) =>
        p.source !== 'registry+https://github.com/rust-lang/crates.io-index' ||
        !/^[0-9a-f]{64}$/.test(p.checksum)
    )
  )
    throw problem('RUST_DEPS')
  const locked = new Set(registry.map((p) => p.name))
  if ([...dependencies].some((name) => !locked.has(name))) throw problem('RUST_DEPS')
  const entries = await readdir(path.join(root, 'vendor'), { withFileTypes: true })
  if (!entries.length || entries.length > 512) throw problem('RUST_DEPS')
  const available = new Map()
  for (const entry of entries) {
    if (!entry.isDirectory()) throw problem('RUST_DEPS')
    const dir = `vendor/${entry.name}/`
    const m = parseToml(await read(`${dir}Cargo.toml`))
    const checksum = JSON.parse(await read(`${dir}.cargo-checksum.json`))
    const key = `${m.package?.name}@${m.package?.version}`
    if (
      !m.package?.name ||
      !m.package.version ||
      available.has(key) ||
      !checksum.files ||
      typeof checksum.files !== 'object' ||
      Array.isArray(checksum.files)
    )
      throw problem('RUST_DEPS')
    available.set(key, checksum.package)
  }
  if (registry.some((p) => available.get(`${p.name}@${p.version}`) !== p.checksum)) throw problem('RUST_DEPS')
}

export async function cargoMembers(
  root: string,
  manifest: CargoManifest,
  version: string,
  read: (file: string) => Promise<string>
) {
  const w = manifest.workspace
  if (!w) return [{ dir: '', manifest, dependencies: validateCargo(manifest, version) }]
  const fail: () => never = () => {
    throw problem('RUST_MANIFEST')
  }
  if (
    !Array.isArray(w.members) ||
    !w.members.length ||
    w.members.length > 32 ||
    w.exclude ||
    manifest.patch ||
    manifest.replace
  )
    fail()
  const dirs = w.members.map((value: string) => {
    if (
      typeof value !== 'string' ||
      !/^[\w-]+(?:\/[\w-]+)*$/.test(value) ||
      value.split('/').some((s) => exclusion(s, true, []) || s === 'vendor')
    )
      fail()
    return `${value}/`
  })
  if (manifest.package) dirs.unshift('')
  if (new Set(dirs.map((d: string) => d.toLowerCase())).size !== dirs.length) fail()
  const members = []
  for (const dir of dirs) {
    const pkg = dir ? parseToml(await read(`${dir}Cargo.toml`)) : { ...manifest, workspace: undefined }
    const clean = structuredClone(pkg)
    if (clean.package?.['rust-version']?.workspace === true)
      clean.package['rust-version'] = w.package?.['rust-version']
    for (const part of [clean, ...Object.values(clean.target ?? {})]) {
      function processNameDepEntries(key: string) {
        for (let [name, dep] of Object.entries<Dependency>(part[key] ?? {})) {
          let base = dir
          function applyDepWorkspace() {
            if (dep.path || dep.git || !Object.hasOwn(w?.dependencies ?? {}, name)) fail()
            dep = part[key][name] = required(w?.dependencies, 'dependencies')[name]
            base = ''
          }
          if (dep?.workspace === true) {
            applyDepWorkspace()
          }
          function applyDep() {
            if (
              typeof dep.path !== 'string' ||
              !/^[\w./-]+$/.test(dep.path) ||
              path.posix.isAbsolute(dep.path) ||
              dep.git ||
              dep.registry
            )
              fail()
            const rel = path
              .relative(root, path.resolve(root, base, required(dep.path, 'package path')))
              .split(path.sep)
              .join('/')
            if (!dirs.includes(rel ? `${rel}/` : '')) fail()
            delete part[key][name]
          }
          if (dep?.path !== undefined) {
            applyDep()
          }
        }
      }
      for (const key of [
        'dependencies',
        'build-dependencies',
        'dev-dependencies',
        'build_dependencies',
        'dev_dependencies',
      ]) {
        processNameDepEntries(key)
      }
    }
    members.push({ dir, manifest: pkg, dependencies: validateCargo(clean, version) })
  }
  if (new Set(members.map((m) => m.manifest.package.name)).size !== members.length) fail()
  return members
}
async function rustPlan({ read, files, run, work, add, root, target }: Inputs) {
  const version = (await run(files.rustc, ['--version']))?.match(/^rustc (\d+\.\d+\.\d+)(?: |$)/)?.[1]
  const cargo = (await run(files.cargo, ['--version']))?.match(/^cargo (\d+\.\d+\.\d+)(?: |$)/)?.[1]
  const rustdoc = (await run(files.rustdoc, ['--version']))?.match(/^rustdoc (\d+\.\d+\.\d+)(?: |$)/)?.[1]
  if (!version || !cargo || rustdoc !== version) throw problem('RUST_UNAVAILABLE')
  let manifest: ReturnType<typeof parseToml>,
    dependencies: Set<string>,
    members: Awaited<ReturnType<typeof cargoMembers>>
  try {
    manifest = parseToml(await read('Cargo.toml'))
    members = await cargoMembers(root, manifest, version, read)
    dependencies = new Set(members.flatMap((m) => [...m.dependencies]))
    if (
      !target.files.every((f: string) => members.some((m) => f.startsWith(filename(target, `${m.dir}src/`))))
    )
      throw problem('RUST_MANIFEST')
  } catch (e) {
    throw problem(errorInfo(e).code === 'RUST_DEPS' ? 'RUST_DEPS' : 'RUST_MANIFEST')
  }
  const lock = await read('Cargo.lock', true)
  if (dependencies.size)
    try {
      await checkVendor(root, read, lock, dependencies)
    } catch {
      throw problem('RUST_DEPS')
    }
  await writeFile(path.join(work, 'probe.rs'), '#[test] fn smoke(){assert_eq!(1+1,2);}', { flag: 'wx' })
  if ((await run(files.rustc, ['--test', 'probe.rs'])) === undefined) throw problem('RUST_LINKER')
  add('runtime', 'RUST', 'ready', `Rust ${version} · Cargo ${cargo}`, '内置测试样例已通过编译和链接。')
  add(
    'dependencies',
    'RUST_CRATE',
    'ready',
    'Cargo 包',
    dependencies.size ? '锁定依赖，仅从项目 vendor 解析。' : '不使用全局 Cargo 缓存或联网下载。'
  )
  for (const { dir, manifest: pkg } of members)
    if (
      pkg.package.build !== false &&
      (pkg.package.build || (await exists(path.join(root, dir, 'build.rs'))))
    )
      add(
        'commands',
        'RUST_BUILD_SCRIPT',
        'warning',
        '构建脚本',
        '此包包含构建脚本，审批后将以当前用户权限运行。',
        '请先审阅构建脚本及依赖。'
      )
  return {
    version,
    cargo,
    ...(manifest.workspace && { workspace: members.map((m) => m.dir) }),
    vendor: dependencies.size > 0,
    locked: lock !== null,
  }
}

async function targetPlan(
  ctx: ProbeOptions,
  target: ProjectTarget,
  hashes: Record<string, string | null>,
  add: Add
): Promise<TestTarget> {
  const { id } = target
  const { signal = new AbortController().signal, options, tools } = ctx
  const base = await localDirectory(ctx.root)
  await validateWorkspaceFile(base, filename(target, 'neko-root-probe'), options)
  const root = await localDirectory(path.join(base, target.root))
  if (!contains(base, root)) throw problem('TEST_INPUT')
  for (const file of target.files) {
    const { absolute } = await validateWorkspaceFile(base, file, options)
    const info = await exists(absolute)
    if (!info) continue
    if (!info.isFile()) throw problem('TEST_INPUT')
    if (!(info.mode & 0o222)) throw problem('READ_ONLY_SOURCE')
    await access(absolute, constants.W_OK).catch(() => {
      throw problem('READ_ONLY_SOURCE')
    })
  }
  let bytes = 0
  function read(name: string): Promise<string>
  function read(name: string, optional: true): Promise<string | null>
  function read(name: string, optional: boolean, hashOnly: true): Promise<undefined | null>
  async function read(name: string, optional = false, hashOnly = false): Promise<string | null | undefined> {
    const key = filename(target, name)
    const { absolute } = await validateWorkspaceFile(base, key, options)
    const info = await exists(absolute)
    if (!info && optional) {
      hashes[key] = null
      return null
    }
    bytes += info?.size ?? 0
    if (!info?.isFile() || info.size > 2 * 1024 * 1024 || bytes > 24 * 1024 * 1024)
      throw problem('TEST_INPUT')
    const data = await readFile(absolute, { signal })
    hashes[key] = sha256(data)
    if (!hashOnly) return decoder.decode(data)
  }
  const collect = async () => {
    const tests = await testFiles(root, id, signal)
    for (const name of tests) await read(name, false, true)
    return tests
  }
  if (id === 'python') {
    const pool = await localDirectory(ctx.pythonWheels ?? '').catch(() => null)
    if (!pool || contains(base, pool) || !tools.regular(ctx.pythonExecutable ?? ''))
      throw problem('PYTEST_TOOLCHAIN')
    const plan = await pythonPlan({ ...ctx, root }).catch(() => {
      throw problem('PYTEST_TOOLCHAIN')
    })
    for (const [name, hash] of Object.entries(plan.hashes)) hashes[filename(target, name)] = hash
    for (const name of ['pytest.ini', '.pytest.ini', 'tox.ini', 'setup.cfg']) await read(name, true, true)
    add(
      'runtime',
      'PYTHON_VENV',
      'ready',
      `Python ${plan.version}`,
      `将使用独立虚拟环境与 ${plan.wheels.length} 个已核对的离线 wheel。`
    )
    return { ...target, version: plan.version, python: plan, tests: await collect() }
  }
  if (id === 'node') {
    try {
      const pkg = JSON.parse(required(await read('package.json'), 'value').replace(/^\uFEFF/, ''))
      if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) throw Error()
      if (Object.keys(pkg.dependencies ?? {}).length)
        add(
          'dependencies',
          'NODE_LOCAL',
          'warning',
          'Node.js 依赖',
          '联合验收不安装第三方依赖。',
          '请确认测试仅依赖本地文件与内置模块。'
        )
    } catch {
      throw problem('NODE_MANIFEST')
    }
    add(
      'runtime',
      'EMBEDDED_NODE',
      'ready',
      `Node.js ${process.versions.node}`,
      '使用内置 Node.js 的权限模式执行已有测试。'
    )
    return { ...target, version: process.versions.node, tests: await collect() }
  }
  const { files, digests } = await binaries(tools, id, signal)
  const scratch = await scratchSpace(base)
  try {
    const work = path.join(scratch.dir, 'probe')
    await mkdir(work)
    const env = toolEnv(scratch.dir, files)
    const run = async (exe: string, args: string[]) => {
      const r = await command(exe, args, { env, cwd: work, signal, timeout: 20000, limit: 1024 * 1024 })
      if (r.exitCode === 0) return r.stdout.trim()
    }
    const inputs = { read, files, run, add, work, root, target }
    const meta = await (id === 'go' ? goPlan : rustPlan)(inputs)
    const tests = await collect()
    for (const dir of meta.workspace ?? []) {
      if (!dir) continue
      for (const name of await testFiles(path.join(root, dir), 'rust', signal)) {
        await read(dir + name, false, true)
        tests.push(dir + name)
      }
    }
    return { ...target, ...meta, digests, tests }
  } finally {
    await scratch.dispose()
  }
}

export async function checkProjectTests(
  ctx: ProbeOptions & {
    project: { projectTests?: object; files?: string[] }
    add: Add
    testPlan?: ProjectTestPlan
  }
) {
  const tests = ctx.project.projectTests
  if (
    !tests ||
    !('id' in tests) ||
    typeof tests.id !== 'string' ||
    !('targets' in tests) ||
    !Array.isArray(tests.targets) ||
    !Array.isArray(ctx.project.files)
  )
    throw problem('TEST_INPUT')
  const { id, targets } = tests
  const hash = 'hash' in tests ? tests.hash : undefined
  const scopes = projectTargets({
    adapter: id,
    files: ctx.project.files,
    targets: targets.map(({ id, root }: { id: string; root: string }) => ({ id, root })),
  })
  const plan: Omit<ProjectTestPlan, 'hash'> = { id, targets: [], hashes: {} }
  for (const target of scopes.targets) {
    const label = `${labels[target.id]} · ${target.root}`
    const add: Add = (area, code, status, name, detail, fix) =>
      ctx.add(area, code, status, `${name} · ${target.root}`, detail, fix)
    try {
      const checked = await targetPlan(ctx, target, plan.hashes, add)
      plan.targets.push(checked)
      const commands = {
        go: 'go build · go test',
        rust: 'cargo build · cargo test',
        node: 'node --check · node:test',
        python: '编译 · pytest',
      }
      ctx.add(
        'commands',
        'PROJECT_TESTS',
        'ready',
        label,
        `${commands[target.id]}，将独立发现并核对测试结果。`
      )
    } catch (e) {
      ctx.signal?.throwIfAborted()
      const reason = String(errorInfo(e).code)
      const code = Object.hasOwn(issues, reason) ? reason : 'TEST_INPUT'
      ctx.add(
        /UNAVAILABLE|LINKER|TOOLCHAIN/.test(code) ? 'runtime' : 'dependencies',
        code,
        'blocked',
        label,
        '环境检查未通过。',
        issues[code]
      )
    }
  }
  if (plan.targets.length !== targets.length) return
  const digest = planHash(plan)
  if (hash && hash !== digest) {
    ctx.add(
      'dependencies',
      'WORKSPACE_CHANGED',
      'blocked',
      '项目测试',
      '与原计划不一致。',
      issues.WORKSPACE_CHANGED
    )
    return
  }
  ctx.testPlan = { ...plan, hash: digest }
}
