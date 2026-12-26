import type { Invocation, BatchRun } from './verification-evidence.mjs'
import { unpackTask } from './verification-evidence.mjs'
// Opt-in release run. One process schedules distinct, fresh real tasks.
// Never resubmit a failed assignment. Stream audit logs without exposing prompts.
import { verificationRoot } from './verification-temp.mjs'
import { tracks } from './sprint-cases.mjs'
import { exercise } from './sprint-load.mjs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, writeFile, statfs } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import assert from 'node:assert/strict'
assert(process.argv[2] === '--live' && process.argv.length === 3)
assert.equal(new Set(tracks.map(([key]) => key)).size, tracks.length)
assert(tracks.length <= 10)
const root = await mkdtemp(path.join(verificationRoot, 'double-'))
const source = path.join(import.meta.dirname, '../src')
async function version() {
  const hash = createHash('sha256')
  for (const f of (await readdir(source, { recursive: true })).sort()) {
    if (f.endsWith('.mjs') && !f.endsWith('.test.mjs'))
      hash.update(f).update(await readFile(path.join(source, f)))
  }
  return hash.digest('hex')
}
const initialBatch = { runtime: await version(), start: Date.now(), runs: [] as BatchRun[] },
  batch: typeof initialBatch & { elapsed?: number; monotonic?: number } = initialBatch
const save = () => writeFile(path.join(root, 'results.json'), JSON.stringify(batch, null, 2))
const startClock = performance.now()
console.log('RUN', root, batch.runtime)
const jobs: [string, boolean][] = [...tracks.slice(0, 2), ['series', false], ...tracks.slice(2)]
let triple: boolean = false,
  consecutiveFailures = 0
for (const [index, [key, life]] of jobs.entries()) {
  // Complete the task that starts after the two-hour boundary. No loop,
  // duplicate assignment or extra provider requests for wall-clock padding.
  if (index >= 4 && batch.runs[index - 1].start - batch.start >= 7200000) break
  const free = await statfs(root)
  assert(free.bavail * free.bsize > 5 * 1024 ** 3)
  assert.equal(await version(), batch.runtime)
  const series = key === 'series',
    fault = !series && !life && !triple
  const name = series ? 'stability-run' : life ? 'verify-lifecycle-live' : 'verify-multimodule-live'
  const args = series
    ? ['--series']
    : ['--live', '--double', `--track=${key}`, ...(fault ? ['--triple'] : [])]
  const start = Date.now()
  console.log('TASK', index, key, new Date().toISOString())
  const child = spawn(process.execPath, [path.join(import.meta.dirname, `${name}.mjs`), ...args], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  let output = ''
  child.stdout.on('data', (b) => {
    output += b
    process.stdout.write(b)
  })
  const [code, signal] = await once(child, 'close')
  const dir = output
    .split(/\r?\n/)
    .find((x) => x.startsWith(verificationRoot))
    ?.split(' ')[0]
  const initial = { name, key, start, end: Date.now(), dir, code, signal }
  const result: {
    name: string
    key: string | boolean
    start: number
    end: number
    dir?: string
    code: number | null
    signal: NodeJS.Signals | null
    lookup?: number
    status?: string
    unconfirmed?: boolean
    load?: { reopens: number; cases?: number; elapsed?: number }
    loadFailed?: boolean
  } = initial
  batch.runs.push(result)
  await save()
  assert(dir && path.dirname(dir) === verificationRoot)
  assert.equal(await version(), batch.runtime)
  if (!series) {
    const db = new DatabaseSync(path.join(dir, 'orchestration.sqlite'), { readOnly: true })
    try {
      const s = unpackTask(db, db.prepare('SELECT body FROM core_tasks').get()?.body).orchestration
      result.status = s.status
      result.lookup = Number(
        db.prepare('SELECT count(*) n FROM core_lookup WHERE matched IS NOT NULL').get()?.n
      )
      triple ||= result.lookup > 0
      await save()
      // Never reopen a blocked task. Independent projects have a fresh
      // database, authorization and budget. A second adjacent failure
      // stops the batch, as does any still active invocation.
      if (s.invocations.some((c: Invocation) => c.status === 'running'))
        throw Error('Active call. Stop the batch.')
      if (s.invocations.some((c: Invocation) => c.status === 'unknown')) {
        result.unconfirmed = true
        await save()
        console.log('QUARANTINE', key)
        assert.notEqual(code, 0)
      }
    } finally {
      db.close()
    }
  }
  if (code !== 0) {
    process.exitCode = 1
    if (++consecutiveFailures >= 2) break
  } else consecutiveFailures = 0
  if (!series && result.status === 'completed') {
    // Sustained release under load. Use fresh random inputs on the real
    // delivered modules, bounded to one process and ten minutes per case.
    const ms = start - batch.start >= 7200000 ? 15000 : 600000
    console.log('LOAD', key, ms)
    try {
      result.load = await exercise(dir, key, life, ms)
      console.log('LOAD PASS', JSON.stringify(result.load))
    } catch (e) {
      result.loadFailed = true
      process.exitCode = 1
      console.error('LOAD FAILED', key, String(e instanceof Error ? e.message : e).slice(0, 200))
    }
    await save()
  }
}
batch.elapsed = Date.now() - batch.start
batch.monotonic = performance.now() - startClock
await save()
console.log('END', root, batch.elapsed, batch.runs.length, triple)
assert(triple)
assert(batch.elapsed >= 7200000 && batch.monotonic >= 7200000)
