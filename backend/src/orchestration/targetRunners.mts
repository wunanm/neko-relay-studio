import { required } from '../required.mts'
import type { TestTarget } from './projectToolchains.mts'
import { randomUUID } from 'node:crypto'
import { lstat, readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { devNull } from 'node:os'
import { goResults, rustResults, nodeResults } from './projectResults.mts'
import { command, problem } from './projectProcess.mts'
import { compileMember, runPytest } from './pytest.mts'
import { relativeToTarget } from './adapterCatalog.mts'

type RunnerInput = {
  target: TestTarget
  cwd: string
  dir: string
  signal: AbortSignal
  tools?: Record<string, string>
  env?: NodeJS.ProcessEnv
  python?: Parameters<typeof compileMember>[0]
}
type Runner = RunnerInput & { local: string[]; tools: Record<string, string> }
const lines = (text: string) => text.split(/\r?\n/).filter(Boolean)
const passed = { status: 'passed', exitCode: 0 }
const failed = (detail: string, exitCode = 1) => ({ status: 'failed', detail, exitCode })
const cap = 1800

function clean(text: string, { cwd, dir }: { cwd: string; dir: string }) {
  let safe = text.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g'), '').replaceAll('\\', '/')
  for (const root of [cwd, dir]) safe = safe.replaceAll(root.replaceAll('\\', '/'), '.')
  return safe
    .replace(/(?:[a-z]:\/|\/(?:home|Users|tmp|private|var)\/)[^\n"']+/gi, '[本地路径]')
    .replace(/(?:token|secret|password|authorization|api[_-]?key|bearer)\s*[:= ]\s*[^\n]*/gi, '[已隐藏]')
    .replace(/[^\n\x20-\uffff]/g, ' ')
    .trim()
}

function failure(ctx: Runner, exitCode: number, text: string, tests = false) {
  const { target, local } = ctx
  const log = clean(text, ctx)
  const paths = target.files.filter((_f: unknown, i: number) => log.includes(local[i]))
  const excerpt = lines(log)
    .filter(
      (line) =>
        !/^(?:\s*Finished| *Compiling| *Running |=== RUN|--- PASS|test .* \.\.\. ok|ok\s|\s*Doc-tests)/.test(
          line
        )
    )
    .slice(0, 10)
    .map((line) => line.slice(0, 300))
    .join('\n')
  const summary = (
    target.id +
    ' · ' +
    target.root +
    ' · ' +
    (tests ? '测试' : '构建') +
    '未通过\n' +
    excerpt
  ).slice(0, cap)
  const unavailable =
    /linker .*not found|cannot find module|no matching package|module lookup disabled|inconsistent vendoring|cannot find package|failed to get |not in std|not found in registry|requires go >=|timed out|permission denied|access is denied|no space left|failed to download|cannot find -l/i.test(
      log
    )
  return {
    ...failed(summary, exitCode),
    ...(!unavailable &&
      (tests || paths.length) && { failure: { summary, paths: paths.length ? paths : target.files } }),
  }
}

function finish(ctx: Runner, report: ReturnType<typeof nodeResults>, exitCode: number, output: string) {
  if (report.failures) return { ...report, ...failure(ctx, exitCode, output, true) }
  if (exitCode !== 0 || !report.passed)
    return { ...report, ...failed('没有实际通过的测试，或测试进程异常退出。', exitCode) }
  return { ...report, ...passed }
}

function goRunner(ctx: Runner) {
  const { tools, env, cwd, signal, target, local } = ctx
  const run = (args: string[]) => command(tools.go, [...args, './...'], { env, cwd, signal })
  const mode = target.vendor ? '-mod=vendor' : '-mod=readonly'
  const flags = [mode, '-buildvcs=false', '-p=4']
  const packages: string[] = []
  return {
    async build() {
      // Windows Go compares against the literal device name "NUL".
      const build = await run(['build', ...flags, '-o', process.platform === 'win32' ? 'NUL' : devNull])
      if (build.exitCode) return failure(ctx, build.exitCode, build.stderr)
      const list = await run(['list', ...flags, '-f', '{{.Dir}}|{{.ImportPath}}|{{join .GoFiles "|"}}'])
      if (list.exitCode) return failure(ctx, list.exitCode, list.stderr)
      const compiled = new Set()
      for (const line of lines(list.stdout)) {
        const [dir, pkg, ...files] = line.split('|')
        if (!dir || !pkg) throw problem('TEST_EVIDENCE')
        packages.push(pkg)
        for (const file of files)
          compiled.add(path.relative(cwd, path.join(dir, file)).split(path.sep).join('/'))
      }
      const missing = local.filter((name: string) => !compiled.has(name))
      if (missing.length)
        return failed(`未参与当前 Go 构建，请检查目录、文件名、平台约束和 cgo 设置。${missing.join('、')}`)
      return passed
    },
    async test() {
      const args = ['test', ...flags, '-json', '-count=1', '-timeout=120s']
      const list = await run([...args, '-list=.'])
      const text = (r: { stdout: string; stderr: unknown }) =>
        lines(r.stdout)
          .map((line) => JSON.parse(line).Output ?? '')
          .join('') +
        '\n' +
        r.stderr
      if (list.exitCode) return failure(ctx, list.exitCode, text(list))
      const actual = await run(args)
      let report: ReturnType<typeof goResults>
      try {
        report = goResults(list.stdout, actual.stdout, packages)
      } catch {
        return failed('Go 测试发现与实际回执不一致，或有包未正常结束。', actual.exitCode)
      }
      return finish(ctx, report, actual.exitCode, actual.exitCode ? text(actual) : '')
    },
  }
}

// Run Cargo from an empty directory with --manifest-path. Do not inherit
// project .cargo aliases, target runners, credential providers or wrappers.
function rustRunner(ctx: Runner) {
  const { tools, env, cwd, signal, target, dir, local } = ctx
  const manifest = path.join(cwd, 'Cargo.toml')
  const flags = [
    '--manifest-path',
    manifest,
    '--offline',
    ...(target.workspace ? ['--workspace'] : []),
    ...(target.locked ? ['--locked'] : []),
  ]
  if (target.vendor)
    flags.push(
      '--config',
      'source.crates-io.replace-with="neko-vendor"',
      '--config',
      `source.neko-vendor.directory=${JSON.stringify(path.join(cwd, 'vendor'))}`
    )
  const run = (phase: string, args: string[]) =>
    command(tools.cargo, [phase, ...flags, ...args], { cwd: dir, env, signal })
  return {
    async build() {
      const build = await run('build', ['--message-format=json'])
      const messages = lines(build.stdout).map((line) => JSON.parse(line))
      if (build.exitCode) {
        const details = messages
          .filter((m) => m.message?.level === 'error')
          .map((m) => m.message.rendered)
          .join('\n')
        return failure(ctx, build.exitCode, `${details}\n${build.stderr}`)
      }
      if (
        !messages.at(-1)?.success ||
        !(target.workspace ?? ['']).every((member: string) =>
          messages.some(
            (m) =>
              m.reason === 'compiler-artifact' &&
              path.resolve(m.manifest_path) === path.join(cwd, member, 'Cargo.toml') &&
              !m.target.kind.includes('custom-build')
          )
        )
      )
        throw problem('TEST_EVIDENCE')
      // Cargo writes make-style dep-info next to each final artifact.
      // A passing sibling crate must not endorse an unreferenced .rs file.
      const debug = path.join(required(env?.CARGO_TARGET_DIR, 'Cargo target directory'), 'debug')
      const sources = new Set()
      for (const name of await readdir(debug)) {
        if (!name.endsWith('.d')) continue
        const file = path.join(debug, name),
          stat = await lstat(file)
        if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw problem('TEST_EVIDENCE')
        const data = (await readFile(file, 'utf8')).replaceAll('\\ ', '\0')
        for (const token of data.split(/\s+/)) {
          if (token.endsWith('.rs')) sources.add(path.resolve(cwd, token.replaceAll('\0', ' ')))
        }
      }
      const missing = local.filter((f: string) => !sources.has(path.join(cwd, f)))
      if (missing.length)
        return failed(`以下文件未参与 Cargo 构建，请核对 mod 声明、目标平台与默认特性。${missing.join('、')}`)
      return passed
    },
    async test() {
      const list = await run('test', ['--', '--list', '--color=never'])
      if (list.exitCode) return failure(ctx, list.exitCode, list.stderr)
      const actual = await run('test', ['--no-fail-fast', '--', '--test-threads=1', '--color=never'])
      let report: ReturnType<typeof rustResults>
      try {
        report = rustResults(list.stdout, actual.stdout)
      } catch {
        return failed('Cargo 测试清单、执行明细与汇总不一致，或测试进程异常退出。', actual.exitCode)
      }
      return finish(ctx, report, actual.exitCode, `${actual.stdout}\n${actual.stderr}`)
    },
  }
}

function nodeRunner(ctx: Runner) {
  const { env, cwd, signal, target, local } = ctx
  const run = (args: string[]) =>
    command(process.execPath, ['--permission', `--allow-fs-read=${cwd}`, ...args], {
      cwd,
      signal,
      env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
      timeout: 30000,
    })
  return {
    async build() {
      for (const file of local) {
        const check = await run(['--check', path.join(cwd, file)])
        if (check.exitCode) return failure(ctx, check.exitCode, `${file}\n${check.stderr}`)
      }
      return passed
    },
    async test() {
      const outputs = []
      let exitCode = 0,
        output = '',
        totalBytes = 0
      for (const file of target.tests) {
        const mark = randomUUID()
        const reporter =
          'export default async function* report(source){for await(const {type,data:d} of source){' +
          'let item;if(type==="test:summary")item={counts:d.counts,success:d.success};' +
          'else if((type==="test:pass"||type==="test:fail")&&d.details.type!=="suite")' +
          'item={name:d.name,status:d.todo||d.skip?"skipped":type==="test:fail"?"failed":"passed",' +
          'error:d.details.error?.cause?.message?.slice(0,400)};if(item)yield "\\n' +
          mark +
          '"+JSON.stringify(item)+"\\n"}}'
        const r = await run([
          `--test-reporter=data:text/javascript,${encodeURIComponent(reporter)}`,
          path.join(cwd, file),
        ])
        totalBytes += Buffer.byteLength(r.stdout) + Buffer.byteLength(r.stderr)
        if (totalBytes > 12 * 1024 * 1024) throw problem('TEST_OUTPUT_LIMIT')
        const events = lines(r.stdout)
          .filter((l) => l.startsWith(mark))
          .map((l) => JSON.parse(l.slice(mark.length)))
        if (!events.length) return failure(ctx, r.exitCode, r.stderr || '没有收到 node:test 运行回执。')
        outputs.push({ file, events })
        if (r.exitCode) exitCode = r.exitCode
        for (const e of events)
          if (e.status === 'failed' && output.length < cap) output += `${file} · ${e.name} ${e.error ?? ''}\n`
      }
      return finish(ctx, nodeResults(outputs), exitCode, output)
    },
  }
}

function pythonRunner(ctx: Runner) {
  const { cwd, local, target, signal } = ctx
  const python = required(ctx.python, 'Python runtime')
  return {
    async build() {
      const checks = await compileMember(python, cwd, local, signal)
      const bad = checks.filter((c) => !c.passed)
      return bad.length ? failure(ctx, 1, `Python 语法错误 ${bad.map((c) => c.file).join('、')}`) : passed
    },
    async test() {
      const result = await runPytest(python, cwd, local, signal)
      if ('failure' in result && result.failure) {
        const { paths } = result.failure
        result.failure.paths = paths.length ? paths.map((p) => target.files[local.indexOf(p)]) : target.files
      }
      return result
    },
  }
}

export function targetRunner(ctx: RunnerInput) {
  const local = ctx.target.files.map((file) => required(relativeToTarget(ctx.target, file), 'test file'))
  return { go: goRunner, rust: rustRunner, node: nodeRunner, python: pythonRunner }[ctx.target.id]({
    ...ctx,
    tools: ctx.tools ?? {},
    local,
  })
}
