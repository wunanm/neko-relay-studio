import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { CaseItem, JobRecord, JobState, StepSpec, TestReceipt, TurnResult } from '../contracts.mjs'
import { checkJavaScriptSyntax, normalizeRelativePath, parseFileBlocks } from '../handoffBuilder.mts'
import { required } from '../required.mts'
import { browserResult } from './browserCases.mts'
import { requestedHold, unchangedSubmission } from './candidateFailure.mts'
import { companionReporter } from './companionReporter.mts'
import { stageDirectories } from './directoryOps.mts'
import { allowedConversationWrites } from './executionScope.mts'
import { caseResults } from './generatedTests.mts'
import { problem, sha } from './projectSnapshot.mts'
import { testFailure } from './repair.mts'
import { offlineCommand, offlineTest } from './sandbox/offlineHook.mts'
import { type TargetOptions, verifyTargeted } from './targetedChecks.mts'

export async function withScratch<T>(run: (dir: string) => Promise<T>) {
  const dir = await mkdtemp(path.join(tmpdir(), 'neko-check-'))
  try {
    return await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function submissionStop(
  node: Pick<StepSpec, 'writeScope'>,
  result: TurnResult,
  nativeFiles?: TurnResult['nativeFiles'],
  task?: JobRecord
): TurnResult | undefined {
  if (result.status !== 'succeeded') return result
  if (!allowedConversationWrites(task?.orchestration.planning, node.writeScope))
    return { ...result, status: 'failed', reason: 'WRITE_OUT_OF_SCOPE' }
  // Recognize a standalone stop response only after a settled writer call.
  // Never promote the worker's private checkpoint or bypass a scope violation.
  if (requestedHold(task?.orchestration, node.writeScope, result)) {
    const outside = nativeFiles && Object.keys(nativeFiles).some((file) => !node.writeScope.includes(file))
    return { ...result, status: 'failed', reason: outside ? 'WRITE_OUT_OF_SCOPE' : 'WORKER_REQUESTED_HOLD' }
  }
}

export async function checkCandidate(
  node: Pick<StepSpec, 'writeScope'>,
  result: TurnResult,
  nativeFiles?: TurnResult['nativeFiles'],
  task?: JobRecord,
  signal?: AbortSignal,
  python?: string,
  fileOptions?: TargetOptions
): Promise<TurnResult> {
  const stop = submissionStop(node, result, nativeFiles, task)
  if (stop) return stop
  let files: { path: string; content: string | null }[]
  try {
    files = nativeFiles
      ? Object.entries(nativeFiles).map(([path, content]) => ({ path, content }))
      : parseFileBlocks(result.summary ?? '')
  } catch {
    return { ...result, status: 'failed', reason: 'INVALID_FILE_BLOCKS' }
  }
  if (files.length !== node.writeScope.length || files.some((f) => !node.writeScope.includes(f.path))) {
    return { ...result, status: 'failed', reason: 'WRITE_OUT_OF_SCOPE' }
  }
  const checks = []
  const contents = Object.fromEntries(files.map((f) => [f.path, f.content]))
  const rejected = unchangedSubmission(task?.orchestration, contents)
  if (rejected) return { ...result, ...rejected }
  for (const file of files) {
    const { content } = file
    if (content === null) continue
    let passed = content.isWellFormed() && !content.includes('\0')
    if (!passed)
      return {
        ...result,
        status: 'failed',
        reason: 'INVALID_SYNTAX',
        checks: [...checks, { file: file.path, passed }],
        files: contents,
      }
    if (/\.[cm]?js$/i.test(file.path)) {
      passed = await withScratch(async (dir: string) => {
        const target = path.join(dir, `candidate${path.extname(file.path)}`)
        await writeFile(target, content)
        return (await checkJavaScriptSyntax(target)).passed
      })
    } else if (/\.json$/i.test(file.path)) {
      try {
        JSON.parse(content)
      } catch {
        passed = false
      }
    } else if (/\.(?:[cm]?ts|tsx|jsx)$/i.test(file.path)) {
      try {
        const { transform } = await import('esbuild')
        await transform(content, {
          loader: /\.tsx$/i.test(file.path) ? 'tsx' : /\.jsx$/i.test(file.path) ? 'jsx' : 'ts',
          logLevel: 'silent',
        })
      } catch {
        passed = false
      }
    } else continue
    checks.push({ file: file.path, passed })
    if (!passed) return { ...result, status: 'failed', reason: 'INVALID_SYNTAX', checks, files: contents }
  }
  const checked = { ...result, checks, files: contents }
  return task ? verifyTargeted(task, checked, withScratch, testNode, signal, python, fileOptions) : checked
}

// Only the test from the approved snapshot may run. No generated commands or package scripts.
export async function testCandidate(
  state: JobState,
  signal?: AbortSignal,
  browser?: Parameters<typeof browserResult>[2]
) {
  if (state.planning?.discovery) throw problem('INVALID_EXPLORATION', '探索模式只允许在隔离运行时中验收。')
  const { suite } = state.project
  const local = suite?.cases.filter((c) => c.kind !== 'browser')
  const node = !suite || local.length ? await testNode(state, signal, local) : undefined
  if (suite && local.length !== suite.cases.length) return browserResult(state, signal, browser, node)
  return { result: required(node, 'node test') }
}

// Stable top-level names also identify regressions in user-supplied
// TAP suites. Do not treat nested subtest output as another case.
function tapObservations(stdout: string) {
  return [...stdout.matchAll(/^(not ok|ok) \d+ - ([^\r\n]+)/gm)].map(([, status, title]) => ({
    id: sha(title.replace(/ # (?:SKIP|TODO)\b.*$/i, '').trim()),
    status: / # SKIP\b/i.test(title)
      ? 'skipped'
      : / # TODO\b/i.test(title)
        ? 'todo'
        : status === 'ok'
          ? 'passed'
          : 'failed',
  }))
}

function tapSummary(stdout: string) {
  const counts = Object.fromEntries(
    [...stdout.matchAll(/^# (tests|pass|fail|cancelled|skipped|todo) (\d+)\r?$/gm)].map(([, name, value]) => [
      name,
      Number(value),
    ])
  )
  const tests = counts.tests || 0
  const passedTests = counts.pass ?? 0
  const skipped = counts.skipped ?? 0
  const todo = counts.todo ?? 0
  return { counts, tests, passedTests, skipped, todo }
}

function completeTap(
  summary: ReturnType<typeof tapSummary>,
  cases: ReturnType<typeof caseResults> | undefined,
  requireAll: boolean
) {
  const { counts, tests, passedTests, skipped, todo } = summary
  return (
    tests > 0 &&
    passedTests > 0 &&
    passedTests + skipped + todo === tests &&
    counts.fail === 0 &&
    counts.cancelled === 0 &&
    (!cases || (tests === cases.length && cases.every((c) => c.status === 'passed'))) &&
    (!requireAll || passedTests === tests)
  )
}

async function testNode(
  state: JobState,
  signal: AbortSignal | undefined,
  local: CaseItem[],
  subject?: string
) {
  return withScratch(async (dir: string) => {
    const { source, test } = state.project
    const suite = subject ? undefined : state.project.suite
    const files = { ...source, ...state.documents }
    if (suite) files[test] = suite.source
    for (const [rel, content] of Object.entries<string>(files)) {
      if (content === null) continue
      const file = path.join(dir, normalizeRelativePath(rel))
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(file, content, { flag: 'wx' })
    }
    await stageDirectories(dir, state.project)
    const reporter = subject && companionReporter(path.join(dir, normalizeRelativePath(subject)))
    const args = [
      ...(Object.keys(files).some((f) => /\.[cm]?ts$/i.test(f)) ? ['--experimental-strip-types'] : []),
      '--permission',
      `--allow-fs-read=${dir}`,
      `--import=${offlineTest}`,
      ...(reporter ? reporter.args : ['--test-reporter=tap']),
      path.join(dir, state.project.test),
    ]
    const command = await offlineCommand(args)
    return new Promise<TestReceipt>((resolve) => {
      execFile(
        command.exe,
        command.args,
        {
          cwd: dir,
          windowsHide: true,
          signal,
          timeout: 30000,
          maxBuffer: 256 * 1024,
          env: { ELECTRON_RUN_AS_NODE: '1', SystemRoot: process.env.SystemRoot },
        },
        (err, stdout, stderr) => {
          const exitCode = err ? (err.code ?? 1) : 0
          if (reporter) return resolve(reporter.parse(stdout, exitCode, sha(files[test])))
          const summary = tapSummary(stdout)
          const { counts, tests, passedTests, skipped, todo } = summary
          const cases = suite && caseResults(local, stdout)
          const observed = suite ? undefined : tapObservations(stdout)
          const passed = !err && completeTap(summary, cases, !!(suite || state.policy.automation))
          const log = `${stdout}\n${stderr}`.replaceAll(dir, '.').replaceAll(dir.replaceAll('\\', '/'), '.')
          const failure =
            !passed && !err?.killed && counts.fail > 0
              ? testFailure(log, state.project.files, suite?.cases)
              : undefined
          resolve({
            status: passed ? 'passed' : 'failed',
            exitCode,
            tests,
            passed: passedTests,
            skipped,
            todo,
            testHash: suite ? sha(files[test]) : (state.project.baseline[test] ?? undefined),
            failure,
            cases,
            observed,
            detail: passed ? undefined : failure?.summary || log.trim().slice(-1400),
          })
        }
      )
    })
  })
}
