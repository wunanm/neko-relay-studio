type Run = {
  name: string
  b0: string
  status: string
  unknown: string[]
  calls: number
  estimateMicros: number
  knownTokens: number
}
// Summarize every attempt with a receipt, including pre-execution plan failures.
import { readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
const root = path.resolve(process.argv[2])
const dirs = async (folder: string) =>
  (await readdir(path.join(root, folder), { withFileTypes: true }))
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
const runs: Run[] = []
for (const dir of [
  ...(await dirs('attempts')).map((d) => `attempts/${d}`),
  ...(await dirs('')).filter((d) => !['attempts', 'checker'].includes(d)),
]) {
  const read = (f: string) => readFile(path.join(root, dir, f))
  const readJSON = async (f: string) => JSON.parse(await readFile(path.join(root, dir, f), 'utf8'))
  const { name, version, original } = await readJSON('baseline.json')
  const b0 = createHash('sha256').update(JSON.stringify(original)).digest('hex')
  assert(runs.every((r) => r.name !== name || r.b0 === b0))
  const { calls, totals, status } = await readJSON('metrics.json')
  const unknown = calls
    .filter((c: { usage?: object; group?: object }) => !c.usage && !c.group)
    .map((c: { reason?: string; status: string }) => c.reason ?? c.status)
  const initialRow = {
      dir,
      name,
      version,
      b0,
      status,
      calls: calls.length,
      knownTokens: totals.tokens,
      unknown,
      estimateMicros: totals.estimateMicros,
    },
    row: typeof initialRow & { zipSha256?: string } = initialRow
  if (status === 'completed') {
    const checks = await readJSON('verification.json')
    assert(checks.cases.length && checks.cases.every((c: { status: string }) => c.status === 'passed'))
    if (checks.checks.length) assert(checks.checks.every((c: { status: string }) => c.status === 'passed'))
    else {
      const mobile = await readJSON('mobile.json'),
        scans = await readJSON('scan.json')
      assert(
        mobile.length &&
          mobile.every((t: { passed: boolean }) => t.passed) &&
          scans.length === 2 &&
          scans.every((x: { value: string; decoded: string }) => x.value && x.value === x.decoded)
      )
    }
    row.zipSha256 = createHash('sha256')
      .update(await read('delivery.zip'))
      .digest('hex')
  }
  runs.push(row)
}
function total(rows: Run[]) {
  const sum = (field: 'calls' | 'estimateMicros' | 'knownTokens') => rows.reduce((n, r) => n + r[field], 0)
  return {
    runs: rows.length,
    calls: sum('calls'),
    knownTokens: sum('knownTokens'),
    missing: rows.flatMap((r) => r.unknown).length,
    estimateCNY: sum('estimateMicros') / 1e6,
  }
}
const report = { all: total(runs), completed: total(runs.filter((r) => r.status === 'completed')), runs }
console.log(report.all, report.completed)
await writeFile(path.join(root, 'summary.json'), JSON.stringify(report, null, 2))
