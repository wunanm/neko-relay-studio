import { required } from '../required.mts'
import { errorInfo } from '../errorInfo.mts'
import type { ProjectTestPlan, TestTarget } from './projectToolchains.mts'
import path from 'node:path'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { validateWorkspaceFile } from '../handoffBuilder.mts'
import { hostTools } from './hostTools.mts'
import { binaries, problem, scratchSpace, toolEnv } from './projectProcess.mts'
import { planHash } from './projectToolchains.mts'
import { projectTargets } from './adapterCatalog.mts'
import { preparePython } from './pythonEnv.mts'
import { materialize } from './workspace/materialize.mts'
import { sha256 } from './workspace/manifest.mts'
import { targetRunner } from './targetRunners.mts'
import { collectionHash } from './projectResults.mts'

type Disposable = { dispose: () => Promise<void> }
type Report = {
  status: string
  exitCode?: number | null
  failure?: { summary: string; paths: string[] }
  detail?: string
  collectionHash?: string
  observedHash?: string
  observed?: { id: string; status: string }[]
  tests?: number
  discovered?: number
  passed?: number
  failures?: number
  skipped?: number
  xfailed?: number
}
type TargetReport = Report & Pick<TestTarget, 'id' | 'root' | 'version'>
export type ProjectTestState = {
  project: {
    projectTests: ProjectTestPlan
    files: string[]
    source?: Record<string, string>
    nativeBase: NonNullable<Parameters<typeof materialize>[0]['receipt']>
  }
  documents: Record<string, string>
  localCheckAt?: string
  startedAt?: string
  policy?: { budgets?: { maxWallMs?: number } }
}
type Context = {
  root: string
  nativeHome: string
  signal: AbortSignal
  pythonExecutable?: string
  pythonWheels?: string
  state: ProjectTestState
}
const labels: Record<string, string> = { go: 'Go', rust: 'Cargo', node: 'Node.js', python: 'pytest' }
const unavailable: Record<string, string> = {
  TEST_OUTPUT_LIMIT: '编译或测试输出超过限制。',
  TEST_EVIDENCE: '未获得完整、可核对的回执。',
  WORKSPACE_CHANGED: '工具链、清单、候选或测试内容与批准的版本不一致。',
  TEST_EDIT: '候选改动触及 Rust 内联测试。请将测试与业务代码分开，保留原测试。',
  TimeoutError: '构建或测试超时。',
}
const summary = (t: TestTarget, report: Report): TargetReport => ({
  id: t.id,
  root: t.root,
  version: t.version,
  ...report,
})
const key = (t: { id: string; root: string }) => `${t.id} · ${t.root}`
const sourceOutputs = (files: string[], documents: Record<string, string>) =>
  files.map((name: string) => ({
    name,
    bytes: Buffer.byteLength(documents[name]),
    sha256: sha256(documents[name]),
  }))
const immutable = async (root: string, hashes: Record<string, string | null>, signal: AbortSignal) => {
  for (const [file, hash] of Object.entries(hashes)) {
    const { absolute } = await validateWorkspaceFile(root, file)
    const data = await readFile(absolute, { signal }).catch((e) => {
      if (e.code !== 'ENOENT') throw e
    })
    if ((data ? sha256(data) : null) !== hash) throw problem('WORKSPACE_CHANGED')
  }
}

// In a single-package Rust project tests often live at the end of lib.rs.
// Keep the existing inline test section byte-for-byte, including attributes.
const tail = (source: string) => {
  const offset = source.search(/#\s*\[\s*(?:test\s*\]|cfg\s*\(\s*test\s*\))/)
  return offset === -1 ? '' : source.slice(offset)
}

async function candidate(ctx: Context, resources: Disposable[], target: TestTarget) {
  const { root, nativeHome, state, signal, pythonExecutable, pythonWheels } = ctx
  const { project, documents } = state
  const stage = await materialize(
    {
      project: root,
      store: path.join(nativeHome, 'base'),
      workspaces: path.join(nativeHome, 'ws'),
      receipt: project.nativeBase,
      git: null,
      signal,
    },
    null,
    true
  )
  resources.push(stage)
  const hashes = { ...project.projectTests.hashes }
  for (const file of project.files) {
    if (typeof documents[file] !== 'string' || Object.hasOwn(hashes, file)) throw problem('WORKSPACE_CHANGED')
    const { absolute } = await validateWorkspaceFile(stage.cwd, file)
    if (file.endsWith('.rs') && tail(project.source?.[file] ?? '') !== tail(documents[file]))
      throw problem('TEST_EDIT')
    await mkdir(path.dirname(absolute), { recursive: true })
    await writeFile(absolute, documents[file], { signal })
    hashes[file] = sha256(documents[file])
  }
  const verify = () => immutable(stage.cwd, hashes, signal)
  await verify()
  const scratch = await scratchSpace(root)
  resources.push(scratch)
  const cwd = path.join(stage.cwd, target.root)
  const initialArgs = { signal, cwd, dir: scratch.dir, target },
    args: typeof initialArgs & {
      python?: Awaited<ReturnType<typeof preparePython>>
      tools?: Record<string, string>
      env?: NodeJS.ProcessEnv
    } = initialArgs
  if (target.id === 'python') {
    args.python = await preparePython({
      root: path.join(root, target.root),
      pythonExecutable,
      pythonWheels,
      signal,
      plan: required(target.python, 'python plan'),
    })
    resources.push(args.python)
  } else if (target.id === 'node') {
    if (process.versions.node !== target.version) throw problem('WORKSPACE_CHANGED')
  } else {
    const { files, digests } = await binaries(hostTools(root), target.id, signal)
    if (planHash(digests) !== planHash(target.digests)) throw problem('WORKSPACE_CHANGED')
    args.tools = files
  }
  args.env = toolEnv(scratch.dir, args.tools)
  // Cargo may create its own lock in an initially unlocked, disposable crate.
  // It can never substitute a pre-existing lock or be copied to the project.
  if (target.id === 'rust' && !target.locked)
    delete hashes[target.root === '.' ? 'Cargo.lock' : `${target.root}/Cargo.lock`]
  return { runner: targetRunner(args), verify }
}

function notRun(e: unknown) {
  const code = e instanceof Error && e.name === 'TimeoutError' ? e.name : String(errorInfo(e).code)
  return {
    status: 'not_run',
    exitCode: null,
    detail:
      (Object.hasOwn(unavailable, code) ? unavailable[code] : '无法准备独立环境或执行项目测试。') +
      '请复查工程环境与测试配置。',
  }
}

// Every selected target gets a fresh materialization of the same complete
// candidate. A previous target cannot seed files or test results for the next.
export function createProjectSession(context: Context) {
  const { state } = context
  const { project, documents } = state
  const { hash, ...plan } = project.projectTests
  const deadline =
    Date.parse(state.localCheckAt ?? state.startedAt ?? '') + (state.policy?.budgets?.maxWallMs ?? 600000)
  const remaining = Number.isFinite(deadline) ? deadline - Date.now() : 600000
  const signal = AbortSignal.any([
    context.signal,
    AbortSignal.timeout(Math.max(1, Math.min(remaining, 600000))),
  ])
  const resources: Disposable[] = [],
    prepared: Awaited<ReturnType<typeof candidate>>[] = [],
    targets: TargetReport[] = []
  const compiler = plan.targets
    .map((t: { id: string; version: unknown }) => `${labels[t.id]} ${t.version}`)
    .join(' + ')
  const binding = { testHash: hash, baselineHash: project.nativeBase.baselineHash }
  const build = { ...binding, compiler, targets: [] as TargetReport[] }
  let current: (typeof plan.targets)[number]
  return {
    async prepare() {
      const scope = projectTargets({
        adapter: plan.id,
        files: project.files,
        targets: plan.targets.map(({ id, root }: { id: string; root: string }) => ({ id, root })),
      })
      if (
        !hash ||
        planHash(plan) !== hash ||
        project.files.length !== Object.keys(documents).length ||
        scope.targets.some(
          (t: { files: unknown }, i: number) => planHash(t.files) !== planHash(plan.targets[i].files)
        )
      )
        throw problem('WORKSPACE_CHANGED')
    },
    async build() {
      for (const target of plan.targets) {
        current = target
        const part = await candidate({ ...context, signal }, resources, target)
        prepared.push(part)
        const report = await part.runner.build()
        await part.verify()
        build.targets.push(summary(target, report))
        if (report.status !== 'passed') return { ...build, ...report }
      }
      return Object.assign(build, {
        status: 'passed',
        exitCode: 0,
        outputs: sourceOutputs(project.files, documents),
      })
    },
    async test() {
      const observed = []
      for (const [i, { runner, verify }] of prepared.entries()) {
        current = plan.targets[i]
        await verify()
        const { observed: items, ...report }: Report = await runner.test()
        await verify()
        const cases = (items ?? []).map((item: { id: string; status: string }) => ({
          id: sha256(`${key(current)}\0${item.id}`).slice(0, 24),
          status: item.status,
        }))
        targets.push(summary(current, { ...report, observedHash: sha256(JSON.stringify(cases)) }))
        for (const item of cases) observed.push(item)
        if (report.status !== 'passed') break
      }
      const total = (name: 'tests' | 'passed' | 'skipped' | 'failures' | 'discovered' | 'xfailed') =>
        targets.reduce((sum, t) => sum + (t[name] ?? 0), 0)
      const failed = targets.find((t) => t.status !== 'passed')
      const result = {
        ...binding,
        targets,
        observed,
        tests: total('tests'),
        discovered: total('discovered'),
        passed: total('passed'),
        failures: total('failures'),
        skipped: total('skipped'),
        xfailed: total('xfailed'),
        status: failed?.status ?? 'passed',
        exitCode: failed ? failed.exitCode : 0,
        collectionHash: collectionHash(targets),
        ...(failed?.failure && { failure: failed.failure }),
      }
      const detail = failed
        ? `${key(failed)} · ${failed.detail}`
        : '已核对 ' +
          targets.length +
          ' 个工程，通过 ' +
          result.passed +
          ' 项，跳过 ' +
          result.skipped +
          ' 项。'
      return { result: { ...result, detail } }
    },
    diagnose(error: unknown) {
      const report = notRun(error)
      if ('status' in build && build.status === 'passed') {
        if (current) targets.push(summary(current, report))
        return { build, result: { ...binding, ...report, targets } }
      }
      if (current) build.targets.push(summary(current, report))
      return { build: { ...build, ...report } }
    },
    async cleanup() {
      const errors = []
      for (const resource of resources.reverse())
        await resource.dispose().catch((e: unknown) => errors.push(e))
      if (errors.length) throw problem('TEST_CLEANUP')
    },
  }
}
