type WriteEdits = Parameters<typeof import('../workspaceFiles.mts').commitBatch>[1]
type WriteStep = {
  path: string
  old: string | null | boolean
  hash: string | null | boolean
  dir?: boolean
  mode?: number
}
type WriteOptions = { protectedPaths?: string[]; includeOutputs?: string[] }
type WriteHook = (event: {
  phase: string
  index: number
  taskId: string
  count: number
  kind: string
}) => unknown
type WriteStore = Pick<import('../contracts.mjs').StoreHandle, 'saveWrite' | 'beginWrite' | 'dropWrite'>

import { type Revision, verifiedReceipt, type WritebackReview, workspaceIdentity } from './incremental.mts'
export interface WriteJournal {
  revisions?: Revision[]
  id: string
  token: string
  pid: number
  actor: string
  lease?: string
  key: string
  physical: string
  mode: string
  cursor: number
  active: boolean
  abortRequested?: boolean
  steps: WriteStep[]
  input: {
    reviewedWriteback?: WritebackReview
    reviewedBatches?: string[]
    expectedUpdatedAt: unknown
    subjectHash?: string
    gate?: string
    decision?: string
  }
}
type WriteTransaction = {
  commit?: (db: SqlStore) => unknown
  rollback: () => Promise<void>
  cleanup: () => Promise<void>
}

// Write-ahead record in the same SQLite database as the approved task. The
// immutable task supplies both versions except where a signed-off disk merge
// requires separate before and after bytes in the same record. No recovery command
// trusts a file or path supplied by the workspace itself.
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readFile, rename, rmdir, unlink } from 'node:fs/promises'
import path from 'node:path'
import type { JobRecord, SqlStore } from '../contracts.mjs'
import { validateWorkspaceFile } from '../handoffBuilder.mts'
import { fingerprint } from '../workspaceFiles.mts'
import { directoryPath, verifyDirectories } from './directoryOps.mts'
import { localDirectory } from './workspace/policy.mts'

const sha = (data: string) => createHash('sha256').update(data).digest('hex')
const digest = (data: string | null) => (data === null ? null : sha(data))
const missing = (e: { code: string }) => {
  if (e.code !== 'ENOENT') throw e
}
function conflict(name: string) {
  throw Object.assign(Error(`写回现场与记录不符，请保留现场并核对 ${name}`), {
    code: 'WRITEBACK_CONFLICT',
    status: 409,
  })
}
async function identity(root: string) {
  const physical = await localDirectory(root)
  const { dev, ino } = await lstat(physical, { bigint: true })
  return { physical, key: `${dev}:${ino}` }
}

async function stepsFor(task: JobRecord, edits: WriteEdits, options: WriteOptions) {
  const before: WriteStep[] = [],
    after: WriteStep[] = [],
    required = new Set<string>(),
    root = task.workspacePath
  const add = (f: string) => {
    const parent = path.posix.dirname(f)
    if (parent !== '.' && !required.has(parent)) add(parent)
    required.add(f)
  }
  for (const { from, to, dirs } of task.orchestration.project.directoryOps ?? []) {
    for (const d of dirs) {
      add(d ? `${to}/${d}` : to)
      after.unshift({ dir: true, path: d ? `${from}/${d}` : from, old: true, hash: false })
    }
  }
  for (const edit of edits) {
    const parent = path.posix.dirname(edit.path)
    if (parent !== '.' && edit.hash !== null) add(parent)
  }
  for (const f of required)
    if (!(await directoryPath(root, f, options)).exists)
      before.push({ dir: true, path: f, old: false, hash: true })
  const files: WriteStep[] = []
  for (const { path: name, old, hash } of edits) {
    const { absolute } = await validateWorkspaceFile(root, name, options)
    const mode = old === null ? undefined : (await lstat(absolute)).mode & 0o777
    files.push({ path: name, old, hash, mode })
  }
  return [...before, ...files, ...after]
}

async function current(root: string, step: WriteStep, options: WriteOptions) {
  if (step.dir) return (await directoryPath(root, step.path, options)).exists
  return fingerprint((await validateWorkspaceFile(root, step.path, options)).absolute)
}

function bytesFor(task: JobRecord, row: WriteJournal, step: WriteStep, undo: boolean) {
  const { project, documents } = task.orchestration
  const revision = row.revisions?.find((r) => r.file === step.path)
  const text = revision
    ? undo
      ? revision.before
      : revision.after
    : undo
      ? Object.hasOwn(project.source, step.path)
        ? project.source[step.path]
        : null
      : documents[step.path]
  if ((text !== null && typeof text !== 'string') || digest(text) !== (undo ? step.old : step.hash))
    conflict(step.path)
  return text
}

function tempName(row: { steps: { path: string }[]; token: unknown }, index: number) {
  return path.posix.join(path.posix.dirname(row.steps[index].path), `.neko-stage-${row.token}-${index}`)
}

async function cleanTemp(ctx: ReturnType<typeof context>, index: number, undo: boolean) {
  const { root, row, task, options } = ctx,
    step = row.steps[index]
  if (step.dir) return
  const text = bytesFor(task, row, step, undo)
  if (text === null) return
  const { absolute } = await validateWorkspaceFile(root, tempName(row, index), options)
  const staged = await readFile(absolute).catch(missing)
  if (!staged) return
  if (!staged.equals(Buffer.from(text).subarray(0, staged.length))) conflict(step.path)
  await unlink(absolute)
}

async function change(ctx: ReturnType<typeof context>, index: number, undo: boolean) {
  const { root, row, options, task, notify } = ctx,
    step = row.steps[index]
  const from = undo ? step.hash : step.old,
    to = undo ? step.old : step.hash
  if ((await current(root, step, options)) !== from) conflict(step.path)
  if (step.dir) {
    const { absolute } = await directoryPath(root, step.path, options)
    if (to) await mkdir(absolute)
    else await rmdir(absolute) // never recursive
  } else {
    const { absolute } = await validateWorkspaceFile(root, step.path, options)
    const text = bytesFor(task, row, step, undo)
    if (text === null) await unlink(absolute)
    else {
      const { absolute: temp } = await validateWorkspaceFile(root, tempName(row, index), options)
      const fd = await open(temp, 'wx', step.mode)
      try {
        await fd.writeFile(text)
        if (step.mode !== undefined && process.platform !== 'win32') await fd.chmod(step.mode)
        await fd.sync()
      } finally {
        await fd.close()
      }
      notify('staged', index)
      if ((await current(root, step, options)) !== from || (await fingerprint(temp)) !== to)
        conflict(step.path)
      await rename(temp, absolute)
    }
  }
  notify(undo ? 'reverted' : 'installed', index)
  if ((await current(root, step, options)) !== to) conflict(step.path)
}

function context(
  task: JobRecord,
  row: WriteJournal,
  store: WriteStore,
  options: WriteOptions,
  onWriteback?: WriteHook
) {
  return {
    task,
    row,
    root: task.workspacePath,
    store,
    options,
    notify: (phase: string, index: number) =>
      onWriteback?.({
        phase,
        index,
        taskId: task.id,
        count: row.steps.length,
        kind: row.steps[index]?.dir ? 'directory' : 'file',
      }),
  }
}

// If the process died between a filesystem operation and cursor persistence,
// at most one step is ambiguous. Refuse a third state, even during rollback.
async function undoWrite(ctx: ReturnType<typeof context>, restart: boolean) {
  const { root, row, task, options, store, notify } = ctx
  if (!restart) {
    row.abortRequested = true
    store.saveWrite(row)
  }
  const prior = row.mode
  if (prior === 'ready') return
  if (row.active) {
    const undo = prior !== 'write',
      index = undo ? row.cursor - 1 : row.cursor
    const step = row.steps[index],
      actual = await current(root, step, options)
    if (actual !== step.old && actual !== step.hash) conflict(step.path)
    await cleanTemp(ctx, index, undo)
    row.cursor = actual === step.hash ? index + 1 : index
    row.active = false
  }
  // Check the entire applied prefix before undoing any of it. A mismatch
  // leaves the journal available, including after another abrupt shutdown.
  for (const step of row.steps.slice(0, row.cursor)) {
    if ((await current(root, step, options)) !== step.hash) conflict(step.path)
    if (!step.dir) bytesFor(task, row, step, true)
  }
  row.mode = restart && !row.abortRequested && prior !== 'abort' ? 'rewind' : 'abort'
  store.saveWrite(row)
  while (row.cursor) {
    const index = row.cursor - 1
    row.active = true
    store.saveWrite(row)
    await change(ctx, index, true)
    row.cursor = index
    row.active = false
    store.saveWrite(row)
  }
  if (row.mode === 'abort') store.dropWrite(row)
  else {
    row.mode = 'ready'
    store.saveWrite(row)
    notify('restored', 0)
  }
}

export async function recoverWrite(
  task: JobRecord,
  row: WriteJournal,
  store: WriteStore,
  options: WriteOptions,
  onWriteback?: WriteHook
) {
  const root = await identity(task.workspacePath)
  if (row.revisions || row.input.reviewedWriteback) {
    if (
      row.actor !== 'desktop' ||
      !row.revisions ||
      !verifiedReceipt(task, row.revisions, row.input.reviewedWriteback)
    )
      conflict(row.id)
  }
  if (
    root.key !== row.key ||
    root.physical !== row.physical ||
    task.updatedAt !== row.input.expectedUpdatedAt ||
    task.orchestration.subjectHash !== row.input.subjectHash ||
    task.orchestration.status !== 'awaiting_merge_approval' ||
    row.input.gate !== 'merge' ||
    row.input.decision !== 'approve' ||
    row.id !== task.id
  )
    conflict(row.id)
  await undoWrite(context(task, row, store, options, onWriteback), true)
  return row.mode === 'ready'
}

export async function journalWrite(
  task: JobRecord,
  edits: WriteEdits,
  options: WriteOptions,
  transaction: WriteTransaction[],
  {
    store,
    actor,
    input,
    revisions,
    retry,
    onWriteback,
  }: {
    store: WriteStore
    actor: string
    input: WriteJournal['input']
    revisions?: Revision[]
    retry?: { id: string; token: string }
    onWriteback?: WriteHook
  }
) {
  const root = task.workspacePath
  await verifyDirectories(root, task.orchestration.project, options)
  const row: WriteJournal = {
    id: task.id,
    token: randomUUID(),
    pid: process.pid,
    actor,
    input,
    revisions,
    ...(await identity(root)),
    mode: 'write',
    cursor: 0,
    active: false,
    steps: await stepsFor(task, edits, options),
  }
  const pinned = task.orchestration.project.workspaceIdentity
  if (pinned && pinned !== (await workspaceIdentity(root))) conflict(root)
  if (revisions && (actor !== 'desktop' || !verifiedReceipt(task, revisions, input.reviewedWriteback)))
    conflict(task.id)
  const ctx = context(task, row, store, options, onWriteback)
  for (const step of row.steps)
    if (!step.dir) {
      bytesFor(task, row, step, false)
      bytesFor(task, row, step, true)
    }
  store.beginWrite(row, retry)
  transaction.push({
    commit: (db: SqlStore) => store.dropWrite(row, db),
    rollback: () => undoWrite(ctx, false),
    cleanup: async () => {
      await ctx.notify('committed', row.cursor)
    },
  })
  ctx.notify('prepared', 0)
  for (const [i, step] of row.steps.entries()) {
    if ((await current(root, step, options)) !== step.old) conflict(step.path)
    row.active = true
    store.saveWrite(row)
    await change(ctx, i, false)
    row.cursor = i + 1
    row.active = false
    store.saveWrite(row)
    ctx.notify('recorded', i)
  }
  for (const step of row.steps) if ((await current(root, step, options)) !== step.hash) conflict(step.path)
  for (const revision of revisions ?? []) {
    if (revision.before !== revision.after) continue
    const { absolute } = await validateWorkspaceFile(root, revision.file, options)
    if ((await fingerprint(absolute)) !== digest(revision.before)) conflict(revision.file)
  }
  await verifyDirectories(root, task.orchestration.project, options, true)
  ctx.notify('verified', row.cursor)
}
