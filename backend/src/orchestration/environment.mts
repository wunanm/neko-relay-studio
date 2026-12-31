import type { ProjectTestPlan } from './projectToolchains.mts'
import { required } from '../required.mts'
import { errorInfo } from '../errorInfo.mts'
import { pythonPlan } from './pythonEnv.mts'
import { checkProjectTests } from './projectToolchains.mts'
import { isBuiltin } from 'node:module'
import { lstat, readFile } from 'node:fs/promises'
import { validateWorkspaceFile } from '../handoffBuilder.mts'
import { hostTools, probe } from './hostTools.mts'
import { projectAdapter } from './adapterCatalog.mts'
import { buildModules } from './moduleBuild.mts'

const version = (text: string | undefined) => text?.match(/^v?(\d+\.\d+\.\d+)$/)?.[1]
const pythonProbe = `
import contextlib, hashlib, importlib, io, json, pathlib, sys
assert sys.flags.isolated and sys.flags.no_site and sys.flags.dont_write_bytecode
compile("def check(a): return a+1","probe","exec")
assert sum((1,1)) == 2
data=sys.stdin.buffer.read()
metadata={}
if data:
    try:
        import tomllib
        section=tomllib.loads(data.decode("utf-8-sig")).get("project",{})
        spec=section.get("requires-python","")
        metadata=dict(spec=spec if isinstance(spec,str) and len(spec)<=120 else None,
                      dependencies=bool(section.get("dependencies")),dynamic=bool(section.get("dynamic")))
    except Exception:
        metadata=dict(unknown=True)
print(json.dumps(dict(version=".".join(map(str,sys.version_info[:3])), modules=sorted(getattr(sys,"stdlib_module_names",())), **metadata)))
`
const executableFix = '请安装对应工具或检查启动 Neko 时的 PATH，然后重新打开应用。'

// Common release-only Requires-Python predicates. Leave unfamiliar PEP 440
// forms to the package manager instead of guessing compatibility.
function pythonVersion(actual: string, range: string) {
  if (typeof range !== 'string') return
  const values = actual.split('.').map(Number)
  let supported = true
  for (const clause of range.split(',')) {
    const match = clause.trim().match(/^(>=|<=|==|!=|~=|>|<)\s*(\d{1,4}(?:\.\d{1,4}){0,2})(\.\*)?$/)
    if (!match) return
    const [, op, numbers, wildcard] = match
    const parts = numbers.split('.').map(Number)
    if ((wildcard && !['==', '!='].includes(op)) || (op === '~=' && parts.length < 2)) return
    const diff =
      values
        .slice(0, wildcard ? parts.length : 3)
        .map((n, i) => n - (parts[i] ?? 0))
        .find(Boolean) ?? 0
    const prefix = parts.slice(0, -1).every((n, i) => values[i] === n)
    if (
      !{
        '>=': diff >= 0,
        '<=': diff <= 0,
        '>': diff > 0,
        '<': diff < 0,
        '==': diff === 0,
        '!=': diff !== 0,
        '~=': prefix && diff >= 0,
      }[op]
    )
      supported = false
  }
  return supported
}

export type EnvironmentContext = {
  root: string
  tools: ReturnType<typeof hostTools>
  pythonExecutable?: string
  pythonWheels?: string
  options: Parameters<typeof validateWorkspaceFile>[2]
  signal: AbortSignal
  project: Parameters<typeof checkEnvironment>[0]['project']
  add: (area: string, code: string, status: string, label: string, detail: string, fix?: string) => unknown
  plan?: Awaited<ReturnType<typeof pythonPlan>>
}
async function python(ctx: EnvironmentContext) {
  const { tools, project, add, signal, root, options } = ctx
  const exe = ctx.pythonExecutable && tools.regular(ctx.pythonExecutable)
  const checked = await validateWorkspaceFile(root, 'pyproject.toml', options).catch(() => null)
  const item = checked && (await lstat(checked.absolute).catch(() => null))
  const metadata =
    item?.isFile() && item.size <= 256 * 1024
      ? await readFile(required(checked, 'checked').absolute, { signal })
      : undefined
  const stdout =
    exe && (await probe(exe, ['-I', '-S', '-B', '-c', pythonProbe], tools, signal, false, metadata))
  let info:
    | {
        version: string
        modules: string[]
        spec: string
        unknown: boolean
        dynamic: boolean
        dependencies: string[]
      }
    | undefined
  try {
    info = JSON.parse(stdout ?? '')
  } catch {}
  function matchesVersionInfo() {
    return (
      !version(typeof info?.version === 'string' ? info.version : '') ||
      !Array.isArray(required(info, 'info').modules)
    )
  }
  if (matchesVersionInfo()) {
    add(
      'runtime',
      'PYTHON_UNAVAILABLE',
      'blocked',
      'Python',
      '无法使用指定解释器执行隔离检查。',
      '请将 NEKO_PYTHON_EXECUTABLE 指向项目外可信的 Python 3 解释器，然后重启。'
    )
    return
  }
  add('runtime', 'PYTHON', 'ready', `Python ${required(info, 'info').version}`, '已验证隔离启动及标准库。')
  function applyInfoSpec() {
    const ok = pythonVersion(required(info, 'info').version, required(info, 'info').spec)
    if (ok === undefined)
      add('runtime', 'PYTHON_RANGE', 'warning', 'Python 版本', '无法静态核对 requires-python。')
    else
      add(
        'runtime',
        'PYTHON_RANGE',
        ok ? 'ready' : 'blocked',
        'Python 版本',
        `${ok ? '符合' : '不符合'} pyproject.toml 声明的 ${required(info, 'info').spec}`,
        ok ? undefined : '请选择匹配的宿主解释器后重启。'
      )
  }
  if (required(info, 'info').spec !== undefined && required(info, 'info').spec !== '') {
    applyInfoSpec()
  }
  add('commands', 'PYTHON_FUNCTIONS', 'ready', '编译与函数测试', '已运行内置样例，不加载项目代码。')
  const inputs = new Set(
    [...(project.files ?? []), ...(project.references ?? [])].map((f) => f.split('/')[0].replace(/\.py$/, ''))
  )
  const std = new Set(required(info, 'info').modules)
  const unknown = new Set()
  for (const [file, source] of Object.entries(project.source ?? {})) {
    if (!file.endsWith('.py') || typeof source !== 'string') continue
    function processMatch(match: string[]) {
      if (!inputs.has(match[1]) && !std.has(match[1])) unknown.add(match[1])
    }
    for (const match of source.matchAll(/^[ \t]*(?:from|import)[ \t]+([a-zA-Z_]\w*)/gm)) {
      processMatch(match)
    }
  }
  let declared = !!(
    required(info, 'info').unknown ||
    required(info, 'info').dynamic ||
    required(info, 'info').dependencies ||
    (item && !metadata?.length)
  )
  for (const file of ['requirements.txt', 'Pipfile', 'setup.cfg']) {
    const checked = await validateWorkspaceFile(root, file, options).catch(() => null)
    if (checked && (await lstat(checked.absolute).catch(() => null))?.isFile()) {
      declared = true
      break
    }
  }
  if (unknown.size || declared)
    add(
      'dependencies',
      'PYTHON_ISOLATED',
      'warning',
      'Python 依赖',
      `${
        unknown.size ? `有 ${unknown.size} 个导入无法从当前快照或标准库确认。` : '检测到 Python 项目清单。'
      }函数验收不会载入虚拟环境或 site-packages。`,
      '请补充本地模块到只读参考。第三方依赖需要另行验证。'
    )
  else add('dependencies', 'PYTHON_STDLIB', 'ready', 'Python 依赖', '可用标准库与授权快照，未加载第三方包。')
}

async function pytest(ctx: EnvironmentContext) {
  const { add, project } = ctx
  try {
    const plan = await pythonPlan(ctx)
    if (
      project.pytest &&
      typeof project.pytest === 'object' &&
      'hash' in project.pytest &&
      project.pytest.hash &&
      project.pytest.hash !== plan.hash
    ) {
      add(
        'dependencies',
        'WORKSPACE_CHANGED',
        'blocked',
        'pytest 依赖',
        '解释器版本、依赖清单或 wheel 已变化。',
        '重新核对计划后再开工。'
      )
      return
    }
    ctx.plan = plan
    add(
      'runtime',
      'PYTHON_VENV',
      'ready',
      `Python ${plan.version}`,
      '已检查 venv 与内置 pip，确认计划后创建私有环境。'
    )
    add(
      'dependencies',
      'PYTEST_RESOLVED',
      'ready',
      '离线依赖',
      `${plan.wheels.length} 个 wheel 已解析并核对摘要。${Object.keys(plan.hashes).join(' · ')}`
    )
    add('commands', 'PYTEST', 'ready', 'pytest', '将在独立副本中编译、发现并执行项目测试。')
  } catch (e) {
    ctx.signal?.throwIfAborted()
    const reason = String(errorInfo(e).code)
    const issues: Record<string, string> = {
      PYTEST_WHEELS: '请将 NEKO_PYTHON_WHEELS 指向项目外可信的本地 wheel 目录。',
      PYTEST_REQUIREMENTS:
        '请检查锁文件的唯一版本、pytest、wheel 哈希和 PyPI 来源。请检查 Python 版本、pyproject.toml 与依赖声明。只接受普通包和版本约束，不能使用选项、引用文件或地址。',
      PYTEST_RESOLVE: '请在宿主 wheel 目录补齐匹配的 pytest 和项目依赖，并检查是否存在版本冲突。',
      PYTEST_STORAGE: '请把系统临时目录设置在项目外。',
    }
    add(
      'dependencies',
      Object.hasOwn(issues, reason) ? reason : 'PYTEST_TOOLCHAIN',
      'blocked',
      'pytest 环境',
      '无法准备离线测试。',
      issues[reason] ?? '请核对本机 Python、venv、ensurepip、tomllib 与清单权限。'
    )
  }
}

async function snapshot(ctx: EnvironmentContext) {
  const { project, add, tools, signal } = ctx
  const files = [...(project.files ?? []), ...(project.references ?? [])]
  const typed = files.some((f) => /\.[cm]?ts$/i.test(f))
  const local = project.suite
    ? project.suite.cases.some((c: { kind: string }) => c.kind !== 'browser')
    : !!(project.test || project.generateTests)
  const compiler = await buildModules({ 'probe.ts': 'export const value:number=1' }, ['probe.ts'], signal)
  add(
    'runtime',
    'EMBEDDED_NODE',
    'ready',
    `内置 Node.js ${process.versions.node}`,
    '使用 Neko 自带的运行环境。'
  )
  if (compiler.status === 'passed')
    add('commands', 'ESBUILD', 'ready', required(compiler.compiler, 'compiler'), '内存构建样例通过。')
  else
    add(
      'commands',
      'ESBUILD_UNAVAILABLE',
      'blocked',
      'esbuild',
      '内存构建未通过。',
      '请修复 Neko 安装中的构建工具。'
    )
  if (local) {
    const args = [
      ...(typed ? ['--experimental-strip-types'] : []),
      '--permission',
      '--test-reporter=tap',
      '-e',
      "require('node:test')('neko',()=>{})",
    ]
    const out = await probe(process.execPath, args, tools, signal, true)
    if (/^# pass 1\r?$/m.test(out ?? ''))
      add(
        'commands',
        'NODE_TEST',
        'ready',
        typed ? 'Node 测试 · TypeScript' : 'Node 测试',
        '权限模式与内置测试样例通过。'
      )
    else
      add(
        'commands',
        'NODE_TEST_UNAVAILABLE',
        'blocked',
        'Node 测试',
        '无法启动当前验收需要的运行参数。',
        '请检查宿主 Node 版本和文件权限。'
      )
  }
  const imports = new Set()
  for (const [file, source] of Object.entries(project.source ?? {})) {
    if (!/\.[cm]?[jt]sx?$/i.test(file) || typeof source !== 'string') continue
    for (const [, name] of source.matchAll(
      /(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\brequire\(\s*)['"]([@\w][\w@./-]*)['"]/g
    )) {
      if (!isBuiltin(name)) imports.add(name)
    }
  }
  if (imports.size)
    add(
      'dependencies',
      'EXTERNAL_IMPORTS',
      'warning',
      '快照依赖',
      `发现 ${imports.size} 个可能的外部导入，快照不复制 node_modules。`,
      '请核对只读参考，需已安装依赖的页面可选真实项目验收。'
    )
  else add('dependencies', 'SNAPSHOT', 'ready', '快照依赖', '使用授权文件和内置模块，不依赖本机 npm。')
}

async function live(ctx: EnvironmentContext) {
  const { tools, add, signal } = ctx
  const { node, npm } = tools.live()
  const versions: { node?: string; npm?: string } = {}
  versions.node = version(node && (await probe(node, ['--version'], tools, signal)))
  if (versions.node)
    add('runtime', 'HOST_NODE', 'ready', `本机 Node.js ${versions.node}`, '用于执行批准的项目脚本。')
  else
    add('runtime', 'NODE_UNAVAILABLE', 'blocked', '本机 Node.js', '未找到可启动的 Node.js。', executableFix)
  if (versions.node && npm && node)
    versions.npm = version(await probe(node, [npm, '--version'], tools, signal))
  if (versions.npm) add('runtime', 'NPM', 'ready', `npm ${versions.npm}`, '已在临时空目录核对 npm CLI。')
  else add('runtime', 'NPM_UNAVAILABLE', 'blocked', 'npm', '无法启动 npm CLI。', executableFix)
  // Keep npm's dependency scanner and semver out of the idle engine.
  const { checkNpm } = await import('./npmChecks.mts')
  await checkNpm(ctx, versions)
}

// Only a host-created project or validated planning scope belongs here.
// No command strings, tool paths, raw failures or source excerpts in receipts.

export async function checkEnvironment({
  root,
  project,
  native = false,
  pythonExecutable,
  pythonWheels,
  browser,
  options = {},
  signal = new AbortController().signal,
}: {
  root: string
  project: {
    files?: string[]
    references?: string[]
    source?: Record<string, string | null>
    projectTests?: object
    live?: import('./projectScripts.mts').LiveScripts
    suite?: { cases: { kind: string }[] }
    test?: string
    [name: string]: unknown
  }
  native?: boolean
  pythonExecutable?: string
  pythonWheels?: string
  browser?: boolean | object
  options?: Parameters<typeof validateWorkspaceFile>[2]
  signal?: AbortSignal
}) {
  const adapter = projectAdapter(project)
  const checks: {
    status: string
    area: string
    label: string
    code: string
    detail: string
    fix?: string
  }[] = []
  let pytestPlan: Awaited<ReturnType<typeof pythonPlan>> | undefined, testPlan: ProjectTestPlan | undefined
  const add = (area: string, code: string, status: string, label: string, detail: string, fix?: string) =>
    checks.push({ area, code, status, label, detail, ...(fix && { fix }) })
  try {
    const tools = hostTools(root)
    const initialCtx = { root, project, tools, pythonExecutable, pythonWheels, options, signal, add },
      ctx: typeof initialCtx & { plan?: Awaited<ReturnType<typeof pythonPlan>>; testPlan?: ProjectTestPlan } =
        initialCtx
    if (project.projectTests) await checkProjectTests(ctx)
    else {
      const checksByMode: Record<string, (value: EnvironmentContext) => Promise<void>> = {
        snapshot,
        functions: python,
        pytest,
        live,
      }
      await checksByMode[adapter.mode](ctx)
    }
    pytestPlan = ctx.plan
    testPlan = ctx.testPlan
    if (project.live || project.suite?.cases.some((c) => c.kind === 'browser')) {
      if (browser) add('runtime', 'BROWSER', 'ready', '页面验收', '桌面浏览器已接入。')
      else
        add(
          'runtime',
          'BROWSER_UNAVAILABLE',
          'blocked',
          '页面验收',
          '未接入浏览器。',
          '请在 Neko 桌面端运行。'
        )
    }
    if (project.test && !project.suite) {
      const checked = await validateWorkspaceFile(root, project.test, options).catch(() => null)
      const found = checked && (await lstat(checked.absolute).catch(() => null))?.isFile()
      if (found) add('commands', 'TEST_FILE', 'ready', '已有测试', '已找到指定测试文件。')
      else
        add(
          'commands',
          'MISSING_INPUT',
          'blocked',
          '已有测试',
          '无法读取指定的测试文件。',
          '请检查文件路径或改用生成用例。'
        )
    }
    if (native) {
      const git = tools.find('git')
      const text = git && (await probe(git, ['--version'], tools, signal))
      const v = text?.match(/^git version (\d+\.\d+\.\d+)/)?.[1]
      if (!git) add('runtime', 'GIT_FALLBACK', 'warning', 'Git', '未检测到 Git，将使用文件清单工作区。')
      else if (!v || Number(v.split('.')[0]) < 2 || (/^2\./.test(v) && Number(v.split('.')[1]) < 28))
        add(
          'runtime',
          'GIT_UNAVAILABLE',
          'blocked',
          'Git',
          '独立仓库需要可用的 Git 2.28 或更高版本。',
          executableFix
        )
      else add('runtime', 'GIT', 'ready', `Git ${v}`, '可用于独立工作区。')
    }
  } catch {
    signal?.throwIfAborted()
    add(
      'runtime',
      'PROBE_FAILED',
      'blocked',
      '环境检查',
      '未能完成检查。',
      '请核对本机项目目录和临时目录的访问权限。'
    )
  }
  signal?.throwIfAborted()
  const status = checks.some((c) => c.status === 'blocked')
    ? 'blocked'
    : checks.some((c) => c.status === 'warning')
      ? 'warning'
      : 'ready'
  return {
    version: 1,
    adapter,
    status,
    checks,
    ...(pytestPlan && { pytestPlan }),
    ...(testPlan && { testPlan }),
    checkedAt: new Date().toISOString(),
  }
}

export function requireEnvironment(report: {
  checks: { status: string; label: string; detail: string; fix?: string; code: string }[]
}) {
  const first = report.checks.find((c) => c.status === 'blocked')
  if (first)
    throw Object.assign(Error(`${first.label} · ${first.detail}${first.fix ?? ''}`), {
      status: 409,
      code: first.code === 'WORKSPACE_CHANGED' ? first.code : 'ENVIRONMENT_BLOCKED',
      environment: report,
    })
}
