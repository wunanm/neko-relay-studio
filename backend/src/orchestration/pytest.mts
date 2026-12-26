import { required } from '../required.mjs'
import type { PythonPlan } from './pythonEnv.mjs'
type PythonRuntime = { dir: string; python: string; env: NodeJS.ProcessEnv }
export type PytestState = {
  project: {
    files: string[]
    pytest: PythonPlan
    nativeBase: NonNullable<Parameters<typeof materialize>[0]['receipt']>
  }
  documents: Record<string, string>
}
import { spawn, execFile } from 'node:child_process'
import { mkdir, writeFile, readFile, lstat } from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { preparePython } from './pythonEnv.mjs'
import { materialize } from './workspace/materialize.mjs'
import { sha256 } from './workspace/manifest.mjs'
import { validateWorkspaceFile } from '../handoffBuilder.mjs'

// Collect and execute in separate processes. Read pytest hook results,
// never counts or instructions parsed from a project's terminal output.
const runner = `
import json, pathlib, sys, os
root=pathlib.Path.cwd()
phase,out=sys.argv[1:3]
files=json.load(sys.stdin)
data={"ids":[],"results":{},"errors":[],"deselected":0}
def save():
    pathlib.Path(out).write_text(json.dumps(data),"utf8")
if phase=="build":
    for name in files:
        try: compile((root/name).read_bytes(),name,"exec")
        except SyntaxError as e: data["errors"].append([name,str(e)[:300]])
    save()
    sys.exit(int(bool(data["errors"])))
import pytest
sys.path[:0]=[str(root/"src"),str(root)]
class Report:
    def pytest_collection_finish(self,session):
        data["ids"]=[item.nodeid for item in session.items]
    def pytest_deselected(self,items):
        data["deselected"]+=len(items)
    def problem(self,report):
        if len(data["errors"])<8:
            msg=report.longreprtext.partition("Captured stdout")[0].partition("Captured stderr")[0]
            data["errors"].append([report.nodeid[:300],msg[-1800:]])
    def pytest_collectreport(self,report):
        if report.failed: self.problem(report)
    def pytest_runtest_logreport(self,report):
        key=report.nodeid
        r=data["results"].setdefault(key,[])
        r.append([report.when,report.outcome,hasattr(report,"wasxfail")])
        if report.failed: self.problem(report)
args=["-q","--tb=short","--show-capture=no","--color=no","-p","no:cacheprovider","-o","addopts="]
if phase=="collect": args.append("--collect-only")
status=pytest.main(args,plugins=[Report()])
save()
sys.exit(int(status))
`

async function execute(
  python: PythonRuntime,
  cwd: string,
  phase: string,
  files: string[],
  signal: AbortSignal
) {
  signal.throwIfAborted()
  const windows = process.platform === 'win32'
  const report = path.join(python.dir, `${randomUUID()}.json`)
  const proc = spawn(python.python, ['-I', '-B', '-c', runner, phase, report], {
    cwd,
    windowsHide: true,
    env: { ...python.env, PYTHONPATH: [path.join(cwd, 'src'), cwd].join(path.delimiter) },
    detached: !windows,
    stdio: ['pipe', 'ignore', 'ignore'],
  })
  const done = new Promise<number>((resolve) => {
    proc.once('error', () => resolve(-1))
    proc.once('exit', (code) => resolve(code ?? -1))
  })
  proc.stdin.on('error', () => {}).end(JSON.stringify(files))
  const expired = AbortSignal.timeout(180000)
  const stop = () => {
    if (!proc.pid || proc.exitCode !== null) return
    if (windows)
      execFile(
        path.join(required(process.env.SystemRoot, 'process.env.SystemRoot'), 'System32', 'taskkill.exe'),
        ['/PID', String(proc.pid), '/T', '/F'],
        { windowsHide: true, timeout: 6000 },
        () => {
          if (proc.exitCode === null) proc.kill('SIGKILL')
        }
      )
    else
      try {
        process.kill(-proc.pid, 'SIGKILL')
      } catch {
        proc.kill('SIGKILL')
      }
  }
  const cancel = AbortSignal.any([signal, expired])
  cancel.addEventListener('abort', stop, { once: true })
  if (cancel.aborted) stop()
  const exitCode = await done
  cancel.removeEventListener('abort', stop)
  cancel.throwIfAborted()
  const st = await lstat(report)
  if (!st.isFile() || st.size > 12 * 1024 * 1024) throw Error('Invalid pytest report')
  const data = JSON.parse(await readFile(report, 'utf8'))
  if (!Array.isArray(data.ids) || !Array.isArray(data.errors) || data.ids.length > 20000)
    throw Error('Invalid pytest report')
  return { ...data, exitCode }
}

function diagnostic(
  result: { errors: [string, string][]; exitCode: number },
  cwd: string,
  files: string[],
  phase: string
) {
  const text = result.errors
    .map(([id, message]: [string, string]) => `${id} ${message}`)
    .join('\n')
    .replace(/[A-Za-z]:\\[^\n"']+/g, (s: string) => s.replaceAll('\\', '/'))
    .replace(/\\(?=[\w.-]+(?:\\|\.py\b))/g, '/')
    .replaceAll(`${cwd.replaceAll('\\', '/')}/`, '')
    .replace(/[A-Za-z]:\/[^\n"']+/g, '[本地路径]')
    .replace(/(?:token|secret|password|authorization|api[_-]?key)\s*[:=]\s*[^\n]*/gi, '[已隐藏]')
    .replace(/[^\n\x20-\uffff]/g, ' ')
    .trim()
  const traces = new Set([...text.matchAll(/(?:^|[\s"'])([\w./-]+\.py)(?=[:\s"']|$)/gm)].map((m) => m[1]))
  const paths = files.filter((f) => traces.has(f))
  const summary = `pytest ${phase} · ${text}`.slice(0, 1600)
  // Assertions can fail after returning from a module. For collection or
  // infrastructure errors, require a trace pointing into a candidate file.
  const actionable =
    text &&
    (paths.length ||
      (phase === '执行' &&
        result.exitCode === 1 &&
        !/ModuleNotFoundError|ImportError|fixture .* not found/.test(text)))
  return { detail: summary, ...(actionable && { failure: { summary, paths } }) }
}

export async function compileMember(
  python: PythonRuntime,
  cwd: string,
  files: string[],
  signal: AbortSignal
) {
  const report = await execute(python, cwd, 'build', files, signal)
  if (report.exitCode !== 0 && !report.errors.length) throw Error('Missing compilation receipt')
  return files.map((file: string) => ({
    file,
    passed: !report.errors.some(([name]: [string]) => name === file),
  }))
}

export async function runPytest(
  python: PythonRuntime,
  cwd: string,
  files: string[],
  signal: AbortSignal
): Promise<{
  status: string
  exitCode: number
  detail: string
  tests: number
  discovered: number
  collectionHash?: string
  passed?: number
  skipped?: number
  failures?: number
  xpassed?: number
  xfailed?: number
  failure?: { summary: string; paths: string[] }
  observed?: { id: string; status: string }[]
}> {
  const collect = await execute(python, cwd, 'collect', files, signal)
  const failed = { status: 'failed', exitCode: collect.exitCode, tests: 0, discovered: collect.ids.length }
  if (collect.errors.length) return { ...failed, ...diagnostic(collect, cwd, files, '发现') }
  if (
    collect.exitCode ||
    !collect.ids.length ||
    collect.deselected ||
    new Set(collect.ids).size !== collect.ids.length
  )
    return { ...failed, detail: 'pytest 未发现有效、唯一且完整的测试集。' }
  const run = await execute(python, cwd, 'test', files, signal)
  const collectionHash = sha256(JSON.stringify(collect.ids))
  const stats = { ...failed, collectionHash, exitCode: run.exitCode }
  if (run.deselected || sha256(JSON.stringify(run.ids)) !== collectionHash)
    return { ...stats, detail: 'pytest 发现和执行的用例不一致。' }
  let passed = 0,
    skipped = 0,
    xfailed = 0,
    xpassed = 0,
    failures = 0,
    incomplete = 0
  const observed = run.ids.map((id: string) => {
    const steps = run.results[id] ?? []
    const phases = steps.map(([phase]: [unknown]) => phase).join(',')
    let status = 'incomplete'
    if (steps.some(([, outcome]: [unknown, string]) => outcome === 'failed')) {
      failures++
      status = 'failed'
    } else if (
      steps.some(([, outcome]: [unknown, string]) => outcome === 'skipped') &&
      ['setup,teardown', 'setup,call,teardown'].includes(phases)
    ) {
      skipped++
      status = 'skipped'
    } else if (
      phases === 'setup,call,teardown' &&
      steps.every(([, outcome]: [unknown, string]) => outcome === 'passed')
    ) {
      passed++
      status = 'passed'
    } else incomplete++
    if (steps.some(([, , expected]: [unknown, unknown, unknown]) => expected)) {
      if (status === 'skipped') xfailed++
      if (status === 'passed') xpassed++
    }
    return { id: sha256(id).slice(0, 24), status }
  })
  const report = { ...stats, passed, skipped, xfailed, xpassed, failures, tests: passed + failures, observed }
  if (run.errors.length) return { ...report, ...diagnostic(run, cwd, files, '执行') }
  if (
    run.exitCode !== 0 ||
    !passed ||
    failures ||
    incomplete ||
    Object.keys(run.results).length !== run.ids.length
  )
    return { ...report, detail: 'pytest 无实际通过用例、被中止或缺少完整结果。' }
  return {
    ...report,
    status: 'passed',
    detail:
      'pytest 发现 ' +
      run.ids.length +
      ' 项，通过 ' +
      passed +
      ' 项，跳过 ' +
      (skipped - xfailed) +
      ' 项，预期失败 ' +
      xfailed +
      ' 项。',
  }
}

// The CLI may run this specific host-created entry point. It is never
// accepted as evidence. The gate always rebuilds its own environment.
export async function memberPytestCommand(python: PythonRuntime, root: string) {
  const launcher = path.join(python.dir, 'check.py')
  await writeFile(
    launcher,
    [
      'import os,sys,pathlib',
      `assert pathlib.Path.cwd().resolve()==pathlib.Path(${JSON.stringify(root)}).resolve()`,
      'os.environ.clear()',
      'os.environ.update(' +
        JSON.stringify({ ...python.env, PYTHONPATH: [path.join(root, 'src'), root].join(path.delimiter) }) +
        ')',
      // A CLI sandbox may permit writes only under its checkout. Prevent
      // tempfile from silently falling back to the checkout root.
      'import tempfile',
      'if any(s.startswith("-") or pathlib.Path(s).is_absolute() or ".." in pathlib.Path(s).parts for s in sys.argv[1:]): sys.exit(4)',
      'with tempfile.TemporaryDirectory(prefix=".neko-py-",dir=os.getcwd()) as scratch:',
      '    tempfile.tempdir=scratch',
      '    os.environ.update(TEMP=scratch,TMP=scratch,TMPDIR=scratch,HOME=scratch,USERPROFILE=scratch,LOCALAPPDATA=scratch,APPDATA=scratch)',
      '    import pytest',
      '    sys.path[:0]=[str(pathlib.Path.cwd()/"src"),os.getcwd()]',
      '    sys.exit(pytest.main(["-q","--tb=short","-p","no:cacheprovider","-o","addopts=","--basetemp",os.path.join(scratch,"cases"),*sys.argv[1:]]))',
    ].join('\n'),
    { flag: 'wx' }
  )
  const quote = (name: string) =>
    process.platform === 'win32' ? `'${name.replaceAll("'", "''")}'` : `'${name.replaceAll("'", "'\\''")}'`
  return (
    '仅授权从当前副本根目录调用以下宿主自测命令，可追加测试文件路径。不要访问其他外部路径。' +
    (process.platform === 'win32' ? 'PowerShell: & ' : ' ') +
    quote(python.python) +
    ' -I -B ' +
    quote(launcher)
  )
}

export function createPytestSession({
  root,
  state,
  nativeHome,
  pythonExecutable,
  pythonWheels,
  signal,
}: {
  root: string
  state: PytestState
  nativeHome: string
  pythonExecutable?: string
  pythonWheels?: string
  signal: AbortSignal
}) {
  const { project, documents } = state
  const files = project.files
  const compiler = `Python ${project.pytest.version}`
  let python: Awaited<ReturnType<typeof preparePython>>,
    stage: { cwd: string; dispose: () => Promise<void> },
    build: {
      status: string
      compiler: string
      exitCode: number
      outputs: { name: string; bytes: number; sha256: string }[]
    }
  return {
    async prepare() {
      const receipt = project.nativeBase
      stage = await materialize(
        {
          project: root,
          store: path.join(nativeHome, 'base'),
          workspaces: path.join(nativeHome, 'ws'),
          receipt,
          signal,
          git: null,
        },
        null,
        true
      )
      if (Object.keys(documents).length !== files.length) throw Error('Unexpected scope')
      for (const file of files) {
        if (typeof documents[file] !== 'string') throw Error('Missing candidate')
        const { absolute } = await validateWorkspaceFile(stage.cwd, file)
        await mkdir(path.dirname(absolute), { recursive: true })
        await writeFile(absolute, documents[file])
      }
      python = await preparePython({ root, pythonExecutable, pythonWheels, signal, plan: project.pytest })
    },
    async build() {
      const { cwd } = stage
      const run = await execute(python, cwd, 'build', files, signal)
      const { exitCode } = run
      if (exitCode || run.errors.length)
        return { compiler, status: 'failed', exitCode, ...diagnostic(run, cwd, files, '编译') }
      build = {
        compiler,
        status: 'passed',
        exitCode,
        outputs: files.map((name: string) => ({
          name,
          bytes: Buffer.byteLength(documents[name]),
          sha256: sha256(documents[name]),
        })),
      }
      return build
    },
    async test() {
      const report = await runPytest(python, stage.cwd, files, signal)
      return {
        result: { ...report, testHash: project.pytest.hash, baselineHash: project.nativeBase.baselineHash },
      }
    },
    diagnose() {
      const failed = {
        status: 'not_run',
        exitCode: null,
        detail: 'Python 独立环境、执行时限或测试回执异常，请重新检查环境。',
      }
      return build ? { build, result: failed } : { build: { ...failed, compiler } }
    },
    async cleanup() {
      try {
        await stage?.dispose()
      } finally {
        await python?.dispose()
      }
    },
  }
}
