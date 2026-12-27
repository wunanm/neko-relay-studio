import { unpackTask } from './verification-evidence.mts'
// Offline only. Supply closed profiles explicitly. The first DB is the user's
// authoritative history, followed by optional measured engineering runs.
import { DatabaseSync } from 'node:sqlite'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { installExperience, samplesFor } from '../src/orchestration/experience.mts'
import { installDecisionNetwork, priorExamples } from './experiments/decisionNetwork.mts'
import { originOf } from '../src/orchestration/outcomes.mts'

function readClosed(file: string, visit: (task: ReturnType<typeof unpackTask>, generation: number) => void) {
  // Include the WAL without creating a shared-memory file in an old profile.
  const scratch = mkdtempSync(path.join(tmpdir(), 'neko-pretrain-'))
  const snapshot = path.join(scratch, 'snapshot.sqlite')
  let db: DatabaseSync | undefined
  try {
    copyFileSync(file, snapshot)
    if (existsSync(`${file}-wal`)) copyFileSync(`${file}-wal`, `${snapshot}-wal`)
    db = new DatabaseSync(snapshot, { readOnly: true })
    if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') throw Error('Invalid history snapshot')
    const settings = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='core_learning'")
      .get()
      ? db.prepare('SELECT enabled,generation FROM core_learning WHERE id=1').get()
      : { enabled: 1, generation: 0 }
    if (!settings?.enabled) throw Error('Learning is paused in a source profile')
    for (const { id, body } of db.prepare('SELECT id,body FROM core_tasks ORDER BY id').iterate()) {
      const task = unpackTask(db, body)
      if (id !== task.id) throw Error('Inconsistent task ID')
      if (typeof settings.generation !== 'number') throw Error('Missing generation')
      visit(task, settings.generation)
    }
  } finally {
    db?.close()
    rmSync(scratch, { recursive: true, force: true })
  }
}

export function pretrain(profile: string, files: string[]) {
  if (!profile || !files.length)
    throw Error('Usage: node backend/scripts/pretrain-history.mts NEW_PROFILE USER_DB [BENCH_DB ...]')
  if (existsSync(profile)) throw Error('Choose a new profile directory')
  const seen = new Set(),
    examples: ReturnType<typeof priorExamples> = []
  const counts = { unique: 0, duplicates: 0, personal: 0, engineering: 0, goals: 0 }
  files.forEach((file, i) => {
    readClosed(file, (task, generation) => {
      // Do not resurrect an older copy of a cancelled, paused or reset task.
      if (seen.has(task.id)) {
        counts.duplicates++
        return
      }
      seen.add(task.id)
      counts.unique++
      const s = task.orchestration
      if (
        originOf(s.invocations) !== 'measured' ||
        !['completed', 'failed', 'needs_revision'].includes(s.status)
      )
        return
      const rows = priorExamples(task, samplesFor(task, generation), generation, i === 0)
      if (!rows.length) return
      counts[i === 0 ? 'personal' : 'engineering']++
      examples.push(...rows)
    })
  })
  if (!examples.length) throw Error('No verified measured execution results')
  counts.goals = new Set(examples.map((p) => p.goal)).size
  // Never overwrite or merge an active database. No runnable tasks, pending
  // approvals, accounts or ledger entries are transferred.
  mkdirSync(profile)
  mkdirSync(path.join(profile, 'data'))
  const db = new DatabaseSync(path.join(profile, 'data', 'orchestration.sqlite'))
  try {
    db.exec('CREATE TABLE core_tasks(id TEXT PRIMARY KEY, body TEXT NOT NULL)')
    const experience = installExperience(db, false, { strategy: 'offline', install: installDecisionNetwork })
    db.exec('BEGIN IMMEDIATE')
    const insert = db.prepare('INSERT INTO core_network_priors VALUES(?,?,?,?)')
    for (const { key, task, identity, goal, personal, rows } of examples) {
      insert.run(key, task, JSON.stringify(identity), JSON.stringify({ goal, personal, rows }))
    }
    const { networks } = experience.report()
    if (!networks.length || networks.some((n) => !n.pretrained || n.tasks || n.status !== 'collecting'))
      throw Error('Unexpected activation')
    db.exec('COMMIT')
    return { counts, networks }
  } finally {
    db.close()
  }
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  console.log(JSON.stringify(pretrain(process.argv[2], process.argv.slice(3)), null, 2))
}
