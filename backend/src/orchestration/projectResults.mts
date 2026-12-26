import { required } from '../required.mjs'
import { sha256 } from './workspace/manifest.mjs'

const limit = 20000
const rows = (text: string) => text.trim().split(/\r?\n/).filter(Boolean)
const invalid = () => {
  throw Object.assign(Error('Missing or inconsistent test evidence'), { code: 'TEST_EVIDENCE' })
}
function requireValue(ok: unknown): asserts ok {
  if (!ok) invalid()
}

function result(tests: Map<string, string>) {
  requireValue(tests.size <= limit)
  const observed = [...tests]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, status]) => {
      requireValue(['passed', 'failed', 'skipped'].includes(status))
      return { id: sha256(key).slice(0, 24), status }
    })
  const count = (status: string) => observed.filter((t) => t.status === status).length
  const passed = count('passed'),
    failures = count('failed'),
    skipped = count('skipped')
  return {
    discovered: observed.length,
    tests: passed + failures,
    passed,
    skipped,
    failures,
    observed,
    collectionHash: sha256(JSON.stringify(observed.map((t) => t.id))),
  }
}

// Count the top-level cases returned by -list. Subtests affect their parent,
// never inflate its count. Require a final event for every listed package.
export function goResults(listed: string, executed: string, packages: string[]) {
  const expected = new Set(packages),
    tests = new Map<string, string>()
  requireValue(expected.size && expected.size === packages.length)
  for (const [discover, output] of [
    [true, listed],
    [false, executed],
  ] as const) {
    const active = new Set(),
      finished = new Set()
    for (const line of rows(output)) {
      const { Package: pkg, Action: action, Test: name, Output: text } = JSON.parse(line)
      requireValue(expected.has(pkg) && !finished.has(pkg))
      if (action === 'start') {
        requireValue(!active.has(pkg))
        active.add(pkg)
        continue
      }
      requireValue(active.has(pkg))
      if (
        discover &&
        action === 'output' &&
        !name &&
        /^(Test|Example|Fuzz)[\p{L}\p{N}_]*$/u.test(text?.trim())
      ) {
        const key = `${pkg}\0${text.trim()}`
        requireValue(!tests.has(key) && tests.size < limit)
        tests.set(key, 'listed')
      }
      function applyNamePassSkip() {
        if (action === 'fail')
          requireValue(!discover && [...tests].some(([k, v]) => k.startsWith(`${pkg}\0`) && v === 'failed'))
        finished.add(pkg)
      }
      if (name && !name.includes('/')) {
        const key = `${pkg}\0${name}`
        requireValue(!discover && tests.has(key))
        function applyPassSkipFail() {
          requireValue(tests.get(key) === 'running')
          tests.set(key, action === 'pass' ? 'passed' : action === 'fail' ? 'failed' : 'skipped')
        }
        if (action === 'run') {
          requireValue(tests.get(key) === 'listed')
          tests.set(key, 'running')
        } else if (['pass', 'skip', 'fail'].includes(action)) {
          applyPassSkipFail()
        }
      } else if (!name && ['pass', 'skip', 'fail'].includes(action)) {
        applyNamePassSkip()
      }
    }
    requireValue(finished.size === expected.size)
  }
  return result(tests)
}

// Stable Cargo emits JSON build evidence, but libtest's JSON test reporter
// is not stable. Compare both the per-harness listing and its exact totals.
// Identically named tests in different integration binaries stay distinct.
export function rustResults(listed: string, executed: string) {
  const suites = [],
    tests = new Map<string, string>()
  let names = []
  for (const line of rows(listed)) {
    const test = /^(.+): (test|benchmark)$/.exec(line)
    if (test) {
      names.push(test[1])
      continue
    }
    const count = /^(\d+) tests?, (\d+) benchmarks?$/.exec(line)
    requireValue(count && +count[1] + +count[2] === names.length && new Set(names).size === names.length)
    suites.push(new Set(names))
    names = []
  }
  requireValue(!names.length && suites.length)
  let index = 0,
    current: { passed: number; failed: number; skipped: number } | undefined
  for (const line of rows(executed)) {
    const start = /^running (\d+) tests?$/.exec(line)
    if (start) {
      requireValue(!current && +start[1] === suites[index]?.size)
      current = { passed: 0, failed: 0, skipped: 0 }
      continue
    }
    const test = /^test (.+) \.\.\. (ok|FAILED|ignored(?:, .*)?)$/.exec(line)
    if (test) {
      requireValue(current && suites[index].delete(test[1]))
      const status = test[2] === 'ok' ? 'passed' : test[2] === 'FAILED' ? 'failed' : 'skipped'
      required(current, 'current')[status]++
      tests.set(`${index}\0${test[1]}`, status)
      continue
    }
    const end =
      /^test result: (ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored; 0 measured; 0 filtered out;(?: finished in .*)?$/.exec(
        line
      )
    if (end) {
      requireValue(
        current &&
          suites[index].size === 0 &&
          (end[1] === 'ok') === (current.failed === 0) &&
          +end[2] === current.passed &&
          +end[3] === current.failed &&
          +end[4] === current.skipped
      )
      index++
      current = undefined
    }
  }
  requireValue(!current && index === suites.length)
  return result(tests)
}

type NodeEvent = {
  name?: string
  status?: string
  success?: boolean
  counts?: { tests: number; passed: number; failed: number; skipped: number; cancelled: number; todo: number }
}
export function nodeResults(outputs: { file: string; events: NodeEvent[] }[]) {
  const tests = new Map<string, string>()
  for (const { file, events } of outputs) {
    const { counts, success } = events.at(-1) ?? {}
    requireValue(
      counts &&
        counts.tests > 0 &&
        counts.tests <= limit &&
        counts.cancelled === 0 &&
        counts.tests === events.length - 1 &&
        success === (counts.failed === 0)
    )
    const seen: Record<string, number> = { passed: 0, failed: 0, skipped: 0 }
    for (const [i, e] of events.slice(0, -1).entries()) {
      requireValue(
        typeof e.status === 'string' && Object.hasOwn(seen, e.status) && typeof e.name === 'string'
      )
      seen[e.status]++
      tests.set(`${file}\0${i}\0${e.name}`, e.status)
    }
    requireValue(
      counts.passed === seen.passed &&
        counts.failed === seen.failed &&
        counts.skipped + counts.todo === seen.skipped
    )
  }
  return result(tests)
}

const digest = /^[a-f0-9]{64}$/
type Plan = { hash: string; targets: { id: string; root: string; version?: string }[] }
type BoundProject = { projectTests?: Partial<Plan>; nativeBase?: { baselineHash: string } }
type BoundReceipt = {
  testHash?: string
  baselineHash?: string
  targets?: unknown
  outputs?: unknown
  observed?: unknown
  collectionHash?: string
  tests?: number
  passed?: number
  skipped?: number
  failures?: number
  discovered?: number
}
export function matchesProjectBuild(
  {
    project,
    documents,
  }: { project: BoundProject & { files?: string[] }; documents: Record<string, string | null> },
  receipt: BoundReceipt
) {
  const plan = project.projectTests
  if (!plan) return true
  if (
    !plan.hash ||
    !plan.targets ||
    !project.files ||
    !Array.isArray(receipt?.outputs) ||
    !Array.isArray(receipt?.targets)
  )
    return false
  const { targets, outputs } = receipt
  return (
    !!project.nativeBase &&
    digest.test(plan.hash) &&
    receipt?.testHash === plan.hash &&
    receipt.baselineHash === project.nativeBase.baselineHash &&
    Array.isArray(receipt.targets) &&
    Array.isArray(receipt.outputs) &&
    receipt.targets?.length === plan.targets.length &&
    plan.targets.every(({ id, root, version }: { id: string; root: string; version?: string }, i: number) => {
      const row = targets[i]
      return (
        row?.id === id &&
        row.root === root &&
        row.version === version &&
        row.status === 'passed' &&
        row.exitCode === 0
      )
    }) &&
    receipt.outputs.length === project.files.length &&
    project.files.every(
      (file: string) =>
        typeof documents[file] === 'string' &&
        outputs.some(
          (o: { name: string; sha256: string; bytes: number }) =>
            o?.name === file &&
            o.sha256 === sha256(required(documents[file], file)) &&
            o.bytes === Buffer.byteLength(required(documents[file], file))
        )
    )
  )
}

export function matchesProjectTests(project: BoundProject, receipt: BoundReceipt) {
  const plan = project.projectTests
  if (!plan) return true
  if (!plan.hash || !plan.targets || !receipt?.collectionHash) return false
  const checks = receipt?.targets
  if (
    !Array.isArray(checks) ||
    checks.length !== plan.targets.length ||
    !checks.length ||
    !Array.isArray(receipt.observed) ||
    !digest.test(plan.hash) ||
    receipt.testHash !== plan.hash ||
    !digest.test(receipt.collectionHash) ||
    !project.nativeBase ||
    receipt.baselineHash !== project.nativeBase.baselineHash
  )
    return false
  let passed = 0,
    skipped = 0
  const ids = new Set()
  for (const [i, t] of plan.targets.entries()) {
    const check = checks[i]
    if (
      !check ||
      check.id !== t.id ||
      check.root !== t.root ||
      check.version !== t.version ||
      check.status !== 'passed' ||
      check.exitCode !== 0 ||
      !digest.test(check.collectionHash) ||
      !Number.isSafeInteger(check.passed) ||
      check.passed <= 0 ||
      check.tests !== check.passed ||
      check.failures !== 0 ||
      !Number.isSafeInteger(check.skipped) ||
      check.skipped < 0 ||
      check.discovered !== check.passed + check.skipped
    )
      return false
    const start = passed + skipped
    const cases = receipt.observed.slice(start, start + check.discovered)
    if (
      cases.length !== check.discovered ||
      sha256(JSON.stringify(cases)) !== check.observedHash ||
      cases.filter((c: { status: string }) => c?.status === 'passed').length !== check.passed ||
      cases.filter((c: { status: string }) => c?.status === 'skipped').length !== check.skipped
    )
      return false
    for (const c of cases) {
      if (!/^[a-f0-9]{24}$/.test(c.id) || ids.has(c.id)) return false
      ids.add(c.id)
    }
    passed += check.passed
    skipped += check.skipped
  }
  return (
    receipt.observed.length === passed + skipped &&
    receipt.tests === passed &&
    receipt.passed === passed &&
    receipt.skipped === skipped &&
    receipt.failures === 0 &&
    receipt.discovered === passed + skipped &&
    receipt.collectionHash === collectionHash(checks)
  )
}

export function collectionHash(
  checks: { id: string; root: string; collectionHash?: string; observedHash?: string }[]
) {
  return sha256(JSON.stringify(checks.map((t) => [t.id, t.root, t.collectionHash, t.observedHash])))
}
