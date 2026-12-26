import type { projectAdapter } from './adapterCatalog.mjs'
export type Report = {
  status: string
  adapter?: ReturnType<typeof projectAdapter>
  exitCode?: number | null
  compiler?: string
  detail?: string
  failure?: { summary: string; paths: string[] }
  tests?: number
  passed?: number
  discovered?: number
  skipped?: number
  failures?: number
  targets?: { status: string; passed?: number }[]
  screenshots?: import('../contracts.mjs').TestReceipt['screenshots']
  cases?: { id: string; status: string }[]
  steps?: { phase: string }[]
}
export interface Reports {
  build?: Report
  result?: Report
  projectRun?: Report
  images?: Map<string, Uint8Array>
}
type Session = {
  projectRun?: object
  prepare?: () => unknown
  build?: () => unknown
  test?: () => unknown
  start?: () => unknown
  accept?: () => unknown
  diagnose?: (error: unknown) => unknown
  cleanup?: () => unknown
}
function requireReport(report: unknown): asserts report is Report {
  if (
    !report ||
    typeof report !== 'object' ||
    !('status' in report) ||
    typeof report.status !== 'string' ||
    !['passed', 'failed', 'not_run'].includes(report.status)
  )
    throw Object.assign(Error('验收阶段未返回有效回执。'), { code: 'INCOMPLETE_ACCEPTANCE' })
}
function checkResult(value: unknown): asserts value is Reports & { result: Report } {
  requireReport(value && typeof value === 'object' && 'result' in value ? value.result : undefined)
}
function diagnostic(value: unknown): Reports {
  if (!value || typeof value !== 'object') throw Error('Missing diagnostic report')
  for (const report of [
    'build' in value ? value.build : undefined,
    'result' in value ? value.result : undefined,
    'projectRun' in value ? value.projectRun : undefined,
  ])
    if (report) requireReport(report)
  return value
}
// One session per candidate. Absent hooks mean "not requested", never a pass.
// Build yields a build report; test and accept yield {result, images?}.
// Optional service startup and browser acceptance follow package tests.
export async function runSession(session: Session, signal: AbortSignal): Promise<Reports> {
  const { projectRun } = session
  let build: Report | undefined, checked: Reports | undefined
  try {
    signal.throwIfAborted()
    await session.prepare?.()
    signal.throwIfAborted()
    if (session.build) {
      const receipt = await session.build()
      signal.throwIfAborted()
      requireReport(receipt)
      build = receipt
      if (build.status !== 'passed') return { build }
    }
    if (session.test) {
      const receipt = await session.test()
      signal.throwIfAborted()
      checkResult(receipt)
      checked = receipt
      if (receipt.result.status !== 'passed') return { build, ...checked }
    }
    if (session.start) {
      await session.start()
      signal.throwIfAborted()
    }
    if (session.accept) {
      const receipt = await session.accept()
      signal.throwIfAborted()
      checkResult(receipt)
      checked = receipt
    }
    // Live script steps already have their own gate. Only browser evidence
    // may populate testResult, including when that browser gate fails.
    if (projectRun) {
      requireReport(projectRun)
      return { projectRun, ...checked }
    }
    return { build, ...checked }
  } catch (error) {
    signal.throwIfAborted()
    if (!session.diagnose) throw error
    return diagnostic(await session.diagnose(error))
  } finally {
    await session.cleanup?.()
  }
}
