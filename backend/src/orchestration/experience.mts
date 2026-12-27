import { required } from '../required.mts'
import type { StepSpec, JobState, JobRecord, RecordedCall, TrialAttempt } from '../contracts.mjs'
import type { SqlStore } from '../contracts.mjs'
import { unpackTask } from './taskStorage.mts'
import { installLessons } from './lessons.mts'
import { installSemanticMemory } from './semanticMemory.mts'
import { fileTypes, firstPassPrior, bayesianCohort, bayesianDetails } from './bayes.mts'
import type { installDecisionNetwork } from '../../scripts/experiments/decisionNetwork.mts'

import { installOutcomes, median, originOf } from './outcomes.mts'
export const policyVersion = 'v2.1'
export const minTasks = 3
const terminal = new Set(['completed', 'needs_revision', 'failed', 'blocked', 'cancelled'])
const unknown = 'unknown'
// Match the invocation snapshot, including the connection's configuration version.
// Planning happens before task type and difficulty are known.
export type LearningAgent = {
  agentId: string
  modelId?: string
  providerId?: string
  modelVersion?: unknown
  origin?: string
  configVersion?: unknown
  connection?: { configVersion?: unknown; connectionId?: string; accountKey?: unknown }
  profile?: {
    accountRef?: unknown
    connectionId?: string
    memberId?: string
    driverId?: string
    reasoningEffort?: string
  }
  contextPreset?: string
  reviewPreset?: string
}
type NodeInfo = Pick<StepSpec, 'role' | 'duty' | 'difficulty'> & { writeScope?: string[] }
export type Dimensions = ReturnType<typeof dimensions>
export type Sample = ReturnType<typeof samplesFor>[number]
export function dimensions(agent: LearningAgent, node: NodeInfo, plan: { taskType?: string }) {
  const planning = node.role === 'planner'
  return {
    agentId: agent.agentId,
    origin: agent.origin ?? 'legacy',
    duty: node.duty ?? node.role,
    providerId: agent.providerId ?? 'local',
    modelId: agent.modelId ?? agent.agentId,
    modelVersion: agent.modelVersion ?? null,
    configVersion: agent.connection?.configVersion ?? agent.configVersion ?? 1,
    ...(agent.profile && {
      memberId: agent.profile.memberId,
      driverId: agent.profile.driverId,
      reasoningEffort: agent.profile.reasoningEffort,
    }),
    ...(node.role === 'reviewer' &&
      (agent.contextPreset || agent.reviewPreset) && { preset: agent.contextPreset ?? agent.reviewPreset }),
    role: node.role,
    taskType: planning ? 'planning' : (plan?.taskType ?? unknown),
    difficulty: planning ? unknown : (node.difficulty ?? unknown),
  }
}

function verdict(s: JobState, call: RecordedCall, a: TrialAttempt, node: NodeInfo) {
  if (call.status === 'cancelled' || s.status === 'cancelled') return ['cancelled', 'cancelled']
  function matchesCallStatusUnknown() {
    return (
      call.status === 'unknown' ||
      call.providerCallState === 'definitely_not_executed' ||
      (/QUOTA|LIMIT$|LOGIN|NETWORK|CONNECTION|NOT_READY|UNAVAILABLE/.test(call.reason ?? '') &&
        call.reason !== 'OUTPUT_LIMIT')
    )
  }
  if (matchesCallStatusUnknown()) {
    return ['infrastructure', call.reason ?? 'missing_receipt']
  }
  function applyNodeRolePlanner() {
    if (
      call.validationError &&
      !['BUDGET_EXCEEDED', 'NO_ELIGIBLE_MEMBER', 'NEED_DISTINCT_AGENTS'].includes(call.validationError)
    ) {
      return ['failed', 'plan_validation']
    }
    return call.resultHash ? ['passed', 'plan_validation'] : ['unverified', 'no_plan_verdict']
  }
  if (node.role === 'planner') {
    return applyNodeRolePlanner()
  }
  if (
    a.checks?.some((c) => c.passed === false) ||
    ['INVALID_SYNTAX', 'WRITE_OUT_OF_SCOPE', 'INVALID_FILE_BLOCKS'].includes(call.reason ?? '')
  ) {
    return ['failed', 'output_validation']
  }
  // A team's final status or a smoke check alone is never evidence for an individual.
  const review = s.reviews?.find(
    (r) =>
      r.authorAttemptId === a.id &&
      r.agentId !== a.agentId &&
      r.subjectHash === a.resultHash &&
      (r.passed || r.reason)
  )
  // A review objection after passing the authorised tests is unresolved,
  // not a measured defect in the author. Keep it for the next reviewer.
  if (review && !review.passed && review.tested) return ['unverified', 'review_disputed', review.invocationId]
  if (review && !review.passed) return ['failed', 'independent_review', review.invocationId]
  const cases = new Set()
  let receipt: { gateId: string; id: string } | undefined
  for (const observation of a.observations ?? []) {
    const evidence = s.evidence.find(
      (e) =>
        e.id === observation.evidenceId &&
        e.planVersion === observation.planVersion &&
        e.source === 'engine' &&
        e.kind === 'automated_test' &&
        ['valid', 'superseded'].includes(e.validity)
    )
    if (!evidence) continue
    // A failed version remains a historical miss, never a current acceptance.
    if (observation.status === 'failed' && evidence.status === 'failed')
      return ['failed', evidence.gateId, evidence.id]
    if (
      observation.status === 'passed' &&
      evidence.status === 'passed' &&
      evidence.validity === 'valid' &&
      evidence.planVersion === s.planVersion &&
      evidence.subject?.treeHash === s.subjectHash
    ) {
      cases.add(observation.file)
      receipt = evidence
    }
  }
  const active =
    s.nodeStates[a.nodeId]?.currentAttemptId === a.id && s.nodeStates[a.nodeId].status === 'succeeded'
  if (active && s.status === 'completed') {
    if (review?.passed && review.subjectHash === s.subjectHash)
      return ['passed', 'independent_review', review.invocationId]
    if (receipt && node.writeScope?.length && node.writeScope.every((f) => cases.has(f))) {
      return ['passed', receipt.gateId, receipt.id]
    }
  }
  return ['unverified', call.reason ?? 'no_attributed_evidence']
}

export function samplesFor(task: JobRecord, generation: number) {
  const s = task.orchestration
  if (!terminal.has(s.status)) return []
  const samples = []
  const origin = originOf(s.invocations)
  const attempts = new Map(s.attempts.map((a) => [a.id, a]))
  const previous = new Set()
  for (const call of s.invocations) {
    const a = attempts.get(call.attemptId)
    if (!a || ['pending', 'running'].includes(call.status) || call.reason === 'INTENT_INTERRUPTED') continue
    const node: NodeInfo | undefined =
      call.nodeId === 'planning' ? { role: 'planner' } : s.plan?.nodes.find((n) => n.id === call.nodeId)
    if (!node || (!a.role && a.planVersion !== s.planVersion && node.role !== 'planner')) continue
    const [outcome, source, evidenceId] = verdict(s, call, a, node)
    const rework = !!call.repairRound || call.kind === 'plan_repair' || previous.has(call.nodeId)
    if (outcome === 'failed') previous.add(call.nodeId)
    if ((a.learningGeneration ?? 0) !== generation) continue
    const group = dimensions(
      { ...call, origin },
      { role: a.role ?? node.role, duty: a.duty ?? node.duty, difficulty: a.difficulty ?? node.difficulty },
      { taskType: a.taskType ?? s.plan?.taskType }
    )
    const duration = Date.parse(call.endedAt ?? '') - Date.parse(call.startedAt ?? '')
    const files = node.role === 'planner' ? s.planning?.files : node.writeScope
    const report =
      call.kind === 'review' && s.reviews?.find((r: { invocationId: string }) => r.invocationId === call.id)
    const usable = report
      ? Boolean(report.passed || report.reason)
      : call.kind === 'review' && call.reason === 'OUTPUT_LIMIT'
        ? false
        : undefined
    function resolveUsableReviewUsable() {
      return {
        ...(usable !== undefined && { reviewUsable: usable }),
        group,
        agentId: call.agentId,
        taskId: task.id,
        nodeId: call.nodeId,
        attemptId: required(a, 'a').id,
        planVersion: required(a, 'a').planVersion,
        outcome,
        source,
        evidenceId,
        rework,
        at: call.endedAt ?? call.startedAt ?? task.updatedAt,
        elapsedMs: duration >= 0 ? duration : null,
        tokens:
          call.usage && Number.isFinite(call.usage.input + call.usage.output)
            ? call.usage.input + call.usage.output
            : null,
        billedMicros: call.billedMicros ?? null,
        permissionHash: call.effectivePermissions?.permissionsHash,
        repairRound: call.repairRound ?? 0,
        error: call.reason ?? call.validationError,
        fileTypes: fileTypes(files ?? []),
      }
    }
    samples.push(resolveUsableReviewUsable())
  }
  return samples
}

type SummaryInput = Pick<Sample, 'at' | 'outcome' | 'taskId' | 'agentId' | 'group' | 'rework'> &
  Partial<Sample>
export function summarize(rows: SummaryInput[]) {
  if (!rows.length) return null
  const valid = rows.filter((r: { outcome: string }) => ['passed', 'failed'].includes(r.outcome))
  const passed = valid.filter((r) => r.outcome === 'passed')
  const first = passed.filter((r) => !r.rework).length
  const tasks = new Set(valid.map((r) => r.taskId)).size
  const reworks = valid.filter((r) => r.rework).length
  // The denominator is work items, not individual tool turns. Include the cost of
  // intermediate reads and failed edits in a verified item's total.
  const key = (r: SummaryInput) => JSON.stringify([r.taskId, r.nodeId])
  const jobs = new Map<string, SummaryInput[]>()
  for (const r of valid) if (!jobs.has(key(r))) jobs.set(key(r), [])
  for (const r of rows) if (!['infrastructure', 'cancelled'].includes(r.outcome)) jobs.get(key(r))?.push(r)
  const items = [...jobs.values()].map((group) => {
    const sum = (field: 'tokens' | 'elapsedMs' | 'billedMicros') =>
      group.every((r) => Number.isFinite(r[field])) ? group.reduce((n, r) => n + Number(r[field]), 0) : null
    const complete = group.some((r: { outcome: string }) => r.outcome === 'passed')
    return {
      taskId: group[0].taskId,
      complete,
      first:
        complete &&
        !group.some((r: { rework: unknown; outcome: string }) => r.rework || r.outcome === 'failed'),
      tokens: sum('tokens'),
      micros: sum('billedMicros'),
      duration: sum('elapsedMs'),
    }
  })
  const firstItems = items.filter((r) => r.first).length
  const probability = firstPassPrior(firstItems, items.length)
  const successes = items.filter((r) => r.complete)
  const coverage = (field: 'duration' | 'tokens' | 'micros') =>
    new Set(successes.filter((r) => r[field] != null).map((r) => r.taskId)).size
  // Separate protocol reliability from delivery quality. One vote per task,
  // so retry loops cannot teach the scheduler to prefer a noisy reviewer.
  const reviews = new Map()
  for (const row of rows)
    if (typeof row.reviewUsable === 'boolean')
      reviews.set(row.taskId, row.reviewUsable && reviews.get(row.taskId) !== false)
  const latest = rows.reduce((a, b) => (a.at > b.at ? a : b))
  return {
    ...(reviews.size >= minTasks && {
      reviewTasks: reviews.size,
      reviewFailures: [...reviews.values()].filter((ok) => !ok).length,
    }),
    ...latest.group,
    agentId: latest.agentId,
    tasks,
    samples: valid.length,
    first,
    reworks,
    assisted: passed.length - first,
    failed: valid.length - passed.length,
    infrastructure: rows.filter((r) => r.outcome === 'infrastructure').length,
    cancelled: rows.filter((r) => r.outcome === 'cancelled').length,
    unverified: rows.filter((r) => r.outcome === 'unverified').length,
    confidence: tasks >= minTasks ? 'observed' : tasks ? 'low' : 'none',
    history: tasks >= minTasks ? probability : null,
    firstItems,
    items: items.length,
    timedTasks: coverage('duration'),
    tokenTasks: coverage('tokens'),
    costTasks: coverage('micros'),
    medianMs: median(successes.map((r) => r.duration)),
    medianTokens: median(successes.map((r) => r.tokens)),
    medianMicros: median(successes.map((r) => r.micros)),
    updatedAt: latest.at,
  }
}

function transaction<T>(db: SqlStore, work: () => T) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = work()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

// This index is disposable. Task evidence and historical decisions are the source of truth.
// Only the offline comparison and pretraining tools opt into the old predictor.
export function installExperience(
  db: SqlStore,
  background = false,
  options: { strategy?: 'bayes' } | { strategy: 'offline'; install: typeof installDecisionNetwork } = {}
) {
  const strategy = options.strategy ?? 'bayes'
  const bayes = strategy !== 'offline'
  db.exec(`CREATE TABLE IF NOT EXISTS core_learning (
    id INTEGER PRIMARY KEY CHECK(id=1),enabled INTEGER NOT NULL,revision INTEGER NOT NULL,generation INTEGER NOT NULL, routing TEXT NOT NULL DEFAULT 'offline');
    CREATE TABLE IF NOT EXISTS core_experience (
      attempt TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES core_tasks(id) ON DELETE CASCADE,
      cohort TEXT NOT NULL, sample TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS exp_by_task ON core_experience(task_id);
    CREATE INDEX IF NOT EXISTS exp_by_cohort ON core_experience(cohort);`)
  if (
    !db
      .prepare('PRAGMA table_info(core_learning)')
      .all()
      .some((r) => r.name === 'routing')
  )
    db.exec("ALTER TABLE core_learning ADD COLUMN routing TEXT NOT NULL DEFAULT 'offline'")
  const outcomes = installOutcomes(db)
  const lessons = installLessons(db)
  const vectors = installSemanticMemory(db)
  const network = options.strategy === 'offline' ? options.install(db, background) : undefined
  const settings = db.prepare('SELECT enabled, revision, generation, routing FROM core_learning WHERE id=1')
  const readSettings = () => {
    const row = required(settings.get(), 'settings')
    return {
      enabled: Number(row.enabled),
      revision: Number(row.revision),
      generation: Number(row.generation),
      routing: row.routing,
    }
  }
  const insert = db.prepare('INSERT INTO core_experience VALUES(?,?,?,?)')
  const clear = db.prepare('DELETE FROM core_experience WHERE task_id=?')
  const group = db.prepare('SELECT sample FROM core_experience WHERE cohort=?')
  function index(task: JobRecord, generation = readSettings().generation, rebuilding = false) {
    clear.run(task.id)
    outcomes.index(task, generation)
    const samples = samplesFor(task, generation)
    lessons.index(task, samples, generation)
    network?.index(task, samples, generation, rebuilding)
    if (!samples.length) return
    const byAttempt = new Map(task.orchestration.invocations.map((call) => [call.attemptId, call]))
    for (const row of samples)
      insert.run(
        row.attemptId,
        task.id,
        bayes
          ? bayesianCohort(row.group, required(byAttempt.get(row.attemptId), 'attempt'))
          : JSON.stringify(row.group),
        JSON.stringify(row)
      )
  }
  function rebuild(generation: number) {
    db.exec('DELETE FROM core_experience')
    outcomes.clear()
    lessons.clear()
    network?.clear()
    db.prepare('UPDATE core_learning SET routing=? WHERE id=1').run(strategy)
    for (const row of db.prepare('SELECT body FROM core_tasks').iterate())
      index(unpackTask(db, String(row.body)), generation, true)
  }
  if (!settings.get())
    transaction(db, () => {
      if (
        db
          .prepare('INSERT OR IGNORE INTO core_learning(id,enabled,revision,generation) VALUES(1,1,1,0)')
          .run().changes
      )
        rebuild(0)
    })
  else if (readSettings().routing !== strategy || outcomes.fresh || lessons.fresh || network?.fresh)
    transaction(db, () => rebuild(readSettings().generation))
  const taskTitle = db.prepare("SELECT json_extract(body, '$.title') AS title FROM core_tasks WHERE id=?")
  function stats(rows: Sample[]) {
    const profile = summarize(rows)
    if (!bayes || !profile) return profile
    return { ...profile, bayes: bayesianDetails(rows) }
  }
  function clearArchivedTraining() {
    if (bayes) {
      // Honor reset on upgraded libraries without creating legacy tables.
      for (const table of ['core_network_priors', 'core_neural_examples', 'core_networks'])
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))
          db.exec(`DELETE FROM ${table}`)
    }
  }
  function report() {
    const { enabled, revision } = readSettings()
    const groups = new Map()
    for (const { cohort, sample } of db.prepare('SELECT cohort,sample FROM core_experience').iterate()) {
      if (!groups.has(cohort)) groups.set(cohort, [])
      groups.get(cohort).push(JSON.parse(String(sample)))
    }
    // Only a few references for the local inspector. Keep prompts, file contents
    // and task names out of the scheduler, model requests and experience table.
    const titles = new Map()
    const profiles = [...groups.values()]
      .map((rows) => {
        const profile = required(stats(rows), 'experience profile')
        const recent = rows
          .sort(
            (a: { at: string; attemptId: string }, b: { at: string; attemptId: string }) =>
              b.at.localeCompare(a.at) || b.attemptId.localeCompare(a.attemptId)
          )
          .slice(0, 3)
          .map(
            ({
              taskId,
              attemptId,
              nodeId,
              planVersion,
              outcome,
              source,
              rework,
              at,
              evidenceId,
            }: {
              taskId: string
              attemptId: string
              nodeId: string
              planVersion: number
              outcome: unknown
              source: unknown
              rework: unknown
              at: string
              evidenceId: string
            }) => {
              if (!titles.has(taskId)) titles.set(taskId, taskTitle.get(taskId)?.title)
              return {
                taskId,
                title: titles.get(taskId),
                attemptId,
                nodeId,
                planVersion,
                outcome,
                source,
                rework,
                at,
                evidenceId,
              }
            }
          )
        return { ...profile, recent }
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    const reminders = lessons.report().map(({ last, evidence, ...tip }) => ({
      ...tip,
      title: taskTitle.get(last)?.title,
      recent: evidence.slice(0, 3).map((id: string) => ({ id, title: taskTitle.get(id)?.title })),
    }))
    return {
      enabled: !!enabled,
      revision,
      policyVersion,
      minTasks,
      profiles,
      lessons: reminders,
      strategy,
      networks: network?.report(profiles) ?? [],
    }
  }
  return {
    index,
    vectors,
    close: () => Promise.allSettled([network?.close(), vectors.close()]),
    compare: (task: JobRecord) => outcomes.compare(task, !!readSettings().enabled),
    stamp() {
      const s = readSettings()
      return s.enabled ? s.generation : -1
    },
    recall(root: string, origin: string, notes: { id: string; text: string; at?: string }[]) {
      return readSettings().enabled ? lessons.recall(root, origin, notes) : []
    },
    suggest(task: JobRecord, node: StepSpec, origin: string) {
      if (readSettings().enabled) return lessons.suggest(task, node, origin)
    },
    lookup(agent: LearningAgent, node: StepSpec, plan: { taskType?: string }) {
      if (!readSettings().enabled) return { enabled: false }
      const key = dimensions(agent, node, plan)
      if (
        bayes &&
        key.origin === 'measured' &&
        key.providerId !== 'local' &&
        !agent.connection?.accountKey &&
        !agent.profile?.accountRef
      )
        return { enabled: true, profile: null }
      const cohort = bayes ? bayesianCohort(key, agent) : JSON.stringify(key)
      const profile = stats(group.all(cohort).map((r) => JSON.parse(String(r.sample))))
      const forecast = profile?.history != null ? network?.forecast(key, node) : undefined
      return { enabled: true, profile, ...(forecast && { forecast }) }
    },
    report,
    change(input: { action: string; lessonId?: string; expectedRevision: number; confirmed?: boolean }) {
      return transaction(db, () => {
        const { action, expectedRevision, confirmed } = input
        const { enabled, revision, generation } = readSettings()
        if (revision !== expectedRevision)
          throw Object.assign(Error('经验设置已变化，请刷新后重试。'), {
            code: 'STALE_SETTINGS',
            status: 409,
          })
        if (
          !['enable', 'disable', 'reset', 'rebuild', 'mute', 'unmute'].includes(action) ||
          (action === 'reset' && confirmed !== true)
        ) {
          throw Object.assign(Error('请确认要执行的经验设置操作。'), { code: 'INVALID_SETTING', status: 400 })
        }
        const reset = action === 'reset'
        if (reset) {
          db.exec('DELETE FROM core_experience')
          outcomes.clear()
          lessons.clear(true)
          vectors.clear()
          network?.clear(true)
          clearArchivedTraining()
        }
        if (action === 'mute' || action === 'unmute') lessons.change(input.lessonId ?? '', action === 'mute')
        if (action === 'rebuild') rebuild(generation)
        db.prepare('UPDATE core_learning SET enabled=?,revision=revision+1,generation=? WHERE id=1').run(
          action === 'enable' ? 1 : action === 'disable' ? 0 : enabled,
          generation + Number(reset)
        )
        return report()
      })
    },
  }
}
