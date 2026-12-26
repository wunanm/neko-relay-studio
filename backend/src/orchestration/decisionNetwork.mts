import { required } from '../required.mjs'
import type { Sample, Dimensions } from './experience.mjs'
import type { StepSpec, JobRecord } from '../contracts.mjs'
import type { SqlStore } from '../contracts.mjs'
import { createHash } from 'node:crypto'
import { firstPassPrior } from './bayes.mjs'
import { Worker } from 'node:worker_threads'
export type TrainingRow = { features: string[]; target: number; goal?: string; weight?: number }
type Network = { vocabulary: string[]; weights: number[][]; output: number[]; bias: number }
type Linear = { vocabulary: string[]; linear: number[] }
type Prior = { goal: string; rows: TrainingRow[]; personal: boolean }
export const fileTypes = (files: string[]) => [
  ...new Set(
    (files ?? [])
      .map((file) => file.match(/\.([a-z0-9]{1,10})$/i)?.[1]?.toLowerCase())
      .filter((x) => x !== undefined)
  ),
]
export { firstPassPrior }

// One binary first-pass predictor per member, model, configuration and origin.
// Inputs are categorical task attributes available *before* assignment.
const minimum = 24,
  hidden = 8,
  schema = 5
const hash = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex')
const goalFor = (task: JobRecord) =>
  typeof task.command === 'string' && task.command.trim()
    ? hash([task.command.trim(), [...(task.orchestration.planning?.files ?? [])].sort()])
    : undefined
function owner(g: Dimensions) {
  return hash([
    g.origin,
    g.agentId,
    g.providerId,
    g.modelId,
    g.modelVersion,
    g.configVersion,
    ...(g.memberId ? [g.memberId, g.driverId, g.reasoningEffort] : []),
  ])
}
function context(g: Dimensions, extensions: string[]) {
  const family = extensions.some((x) => ['css', 'html', 'tsx', 'jsx', 'vue'].includes(x))
    ? 'web'
    : extensions.some((x) => ['js', 'ts', 'mjs', 'cjs'].includes(x))
      ? 'script'
      : (extensions.find((x) => ['py', 'rs', 'go', 'json', 'md'].includes(x)) ??
        (extensions.length ? 'other' : 'text'))
  return [g.role, g.duty, g.taskType, g.difficulty, family]
}
function examples(samples: Sample[]) {
  const jobs = new Map<
    string,
    TrainingRow & { key: string; group: Dimensions; reworks: number; at: string }
  >()
  for (const row of samples) {
    const g = row.group
    if (
      !['measured', 'simulation'].includes(g.origin) ||
      ['reviewer', 'planner'].includes(g.role) ||
      !['passed', 'failed'].includes(row.outcome)
    )
      continue
    const key = owner(g)
    const id = JSON.stringify([key, row.nodeId])
    if (!jobs.has(id))
      jobs.set(id, { key, group: g, features: context(g, row.fileTypes), target: 1, reworks: 0, at: row.at })
    const job = required(jobs.get(id), 'training job')
    if (row.outcome === 'failed' || row.rework) job.target = 0
    if (row.rework) job.reworks++
    if (row.at > job.at) job.at = row.at
  }
  return [...jobs.values()]
}

// Sparse one-hot input -> 8 tanh units -> sigmoid. Deterministic initialization
// and SGD on binary cross entropy make a rebuild reproducible from evidence.
export function fit(rows: TrainingRow[], initial?: Network) {
  let seed = 7361
  function random() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 4294967296
  }
  const vocabulary = [
    ...new Set(
      rows.flatMap((row: { features: unknown[] }) => row.features.map((v: unknown, i) => `${i}=${v}`))
    ),
  ].sort()
  const net = {
    vocabulary,
    weights: Array.from({ length: vocabulary.length + 1 }, () =>
      Array.from({ length: hidden }, () => 0.36 * (random() - 0.5))
    ),
    output: Array.from({ length: hidden }, () => 0.36 * (random() - 0.5)),
    bias: 0,
  }
  // Transfer by category, never by column position. Only categories present
  // in the new training set are eligible at inference.
  if (initial) {
    net.bias = initial.bias
    net.output = initial.output.slice()
    net.weights[0] = initial.weights[0].slice()
    vocabulary.forEach((name, i) => {
      const previous = initial.vocabulary.indexOf(name)
      if (previous >= 0) net.weights[i + 1] = initial.weights[previous + 1].slice()
    })
  }
  const data = rows.map((r) => ({ x: indices(net, r.features), y: r.target, weight: r.weight ?? 1 }))
  const h = new Float64Array(hidden)
  for (let epoch = 0; epoch < 48; epoch++) {
    const rate = 0.055 / (1 + epoch * 0.04)
    for (let i = data.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1))
      ;[data[i], data[j]] = [data[j], data[i]]
    }
    for (const { x, y, weight } of data) {
      const error = forward(net, x, h) - y
      const step = rate * weight
      for (let k = 0; k < hidden; k++) {
        const delta = error * net.output[k] * (1 - h[k] * h[k])
        for (const index of x) net.weights[index][k] -= step * (delta + 0.002 * net.weights[index][k])
        net.output[k] -= step * (error * h[k] + 0.002 * net.output[k])
      }
      net.bias -= step * error
    }
  }
  return net
}
function indices(net: { vocabulary: string[] }, features: unknown[]) {
  return [
    0,
    ...features.map((v: unknown, i) => 1 + net.vocabulary.indexOf(`${i}=${v}`)).filter((n: number) => n > 0),
  ]
}
function forward(net: Network, x: number[], h: Float64Array | number[]) {
  let z = net.bias
  for (let k = 0; k < hidden; k++) {
    let sum = 0
    for (const index of x) sum += net.weights[index][k]
    h[k] = Math.tanh(sum)
    z += h[k] * net.output[k]
  }
  return 1 / (1 + Math.exp(-z))
}
// Validation and deployment share the same handling of unseen categories.
export function predict(net: Network | Linear, features: string[], policy = 'fallback') {
  const x = indices(net, features)
  const known = x.length - 1
  if (known < features.length && policy === 'fallback') return
  const probability =
    'linear' in net
      ? 1 / (1 + Math.exp(-x.reduce((z, i) => z + net.linear[i], 0)))
      : forward(net, x, new Float64Array(hidden))
  return { probability, coverage: known / features.length }
}
export const blendHistory = (prior: number, probability: number) => prior * 0.7 + probability * 0.3

// Split chronologically by task, never by turn or node. Keep the validated
// weights frozen until the next split. Reject models that fail to beat the
// historical prior on recent tasks. Brier loss is lower for better forecasts.
export function trainDecision(tasks: TrainingRow[][], priors: Prior[] = []) {
  const count = tasks.length
  // Replays share a goal's weight. Historical runs never count toward the
  // local minimum, supply a missing class, or enter the validation set.
  const cut = count - Math.max(6, Math.ceil(count / 4))
  const heldOut = new Set(
    count >= minimum
      ? tasks
          .slice(cut)
          .map((rows) => rows[0]?.goal)
          .filter(Boolean)
      : []
  )
  if (heldOut.size) priors = priors.filter((p) => !heldOut.has(p.goal))
  const goals = Map.groupBy(priors, (p) => p.goal)
  const seed = priors.length
    ? fit(
        priors.flatMap((p) =>
          p.rows.map((row) => ({
            ...row,
            weight: 1 / (required(goals.get(p.goal), 'get').length * p.rows.length),
          }))
        )
      )
    : undefined
  const stats = {
    tasks: count,
    minimum,
    hidden,
    status: 'collecting',
    ...(seed && {
      pretrained: priors.length,
      goals: goals.size,
      personal: priors.filter((p) => p.personal).length,
    }),
  }
  if (count < minimum) return { stats, net: seed }
  // A replay of a training goal cannot stand in for an independent test.
  const trainTasks = tasks.slice(0, cut),
    test = tasks.slice(cut)
  if (trainTasks.some((rows) => heldOut.has(rows[0]?.goal)) || (heldOut.size && heldOut.size !== test.length))
    return { stats: { ...stats, status: 'shadow' } }
  const train = trainTasks.flat()
  if (new Set(train.map((r) => r.target)).size < 2)
    return { stats: { ...stats, status: 'oneClass' }, net: seed }
  const net = fit(train, seed)
  const cohorts = new Map()
  const cohort = (row: TrainingRow) => JSON.stringify(row.features.slice(0, 4))
  for (const row of train) {
    const key = cohort(row)
    if (!cohorts.has(key)) cohorts.set(key, { total: 0, successes: 0 })
    const counts = cohorts.get(key)
    counts.total++
    counts.successes += row.target
  }
  let baseline = 0,
    loss = 0,
    blended = 0
  for (const task of test) {
    for (const row of task) {
      const counts = cohorts.get(cohort(row))
      const prior = counts ? firstPassPrior(counts.successes, counts.total) : 0.5
      const p = predict(net, row.features)?.probability ?? prior
      loss += (p - row.target) ** 2 / task.length
      baseline += (prior - row.target) ** 2 / task.length
      blended += (blendHistory(prior, p) - row.target) ** 2 / task.length
    }
  }
  baseline /= test.length
  loss /= test.length
  blended /= test.length
  const active = loss < baseline && blended + 0.002 < baseline
  return {
    net,
    stats: {
      ...stats,
      status: active ? 'active' : 'shadow',
      training: cut,
      testing: test.length,
      baseline,
      loss,
      blended,
      parameters: net.weights.length * hidden + hidden + 1,
    },
  }
}

function eligible(s: JobRecord['orchestration'], generation: number) {
  return (
    ['completed', 'failed', 'needs_revision'].includes(s.status) &&
    s.attempts.every((a) => (a.learningGeneration ?? 0) === generation)
  )
}

// Offline import accepts evidence, never weights or externally supplied labels.
// Persist no commands, file names, task titles, workspace paths or raw IDs.
export function priorExamples(task: JobRecord, samples: Sample[], generation: number, personal: boolean) {
  const s = task.orchestration
  if (!eligible(s, generation) || !task.id || !task.command) return []
  const goal = goalFor(task)
  if (!goal) return []
  const groups = new Map()
  for (const { key, group, features, target } of examples(
    samples.filter((r) => r.planVersion === s.planVersion)
  )) {
    const { agentId, origin, modelId, modelVersion, configVersion } = group
    if (
      origin !== 'measured' ||
      ![agentId, modelId, modelVersion ?? 'none', configVersion, ...features].every((v) =>
        /^[a-zA-Z0-9_.:@+-]{1,160}$/.test(String(v))
      )
    )
      continue
    if (!groups.has(key))
      groups.set(key, {
        key,
        task: hash(task.id),
        goal,
        personal,
        identity: {
          agentId,
          origin,
          modelId,
          modelVersion,
          configVersion,
          ...(group.memberId && {
            memberId: group.memberId,
            driverId: group.driverId,
            reasoningEffort: group.reasoningEffort,
          }),
        },
        rows: [],
      })
    groups.get(key).rows.push({ features, target })
  }
  return [...groups.values()]
}

export function installDecisionNetwork(db: SqlStore, background = false) {
  const fresh = !db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='core_neural_examples'")
    .get()
  db.exec(`CREATE TABLE IF NOT EXISTS core_neural_examples(
      task_id TEXT NOT NULL REFERENCES core_tasks(id) ON DELETE CASCADE,
      owner TEXT NOT NULL, at TEXT NOT NULL, rows TEXT NOT NULL, PRIMARY KEY(task_id,owner));
    CREATE INDEX IF NOT EXISTS neural_recent ON core_neural_examples(owner,at DESC,task_id DESC);
    CREATE TABLE IF NOT EXISTS core_network_priors(
      owner TEXT NOT NULL, task_hash TEXT NOT NULL, identity TEXT NOT NULL, example TEXT NOT NULL,
      PRIMARY KEY(owner,task_hash));
    CREATE INDEX IF NOT EXISTS priors_by_task ON core_network_priors(task_hash);
    CREATE TABLE IF NOT EXISTS core_networks(owner TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, model TEXT NOT NULL);`)
  const remove = db.prepare('DELETE FROM core_neural_examples WHERE task_id=?')
  const insert = db.prepare('INSERT INTO core_neural_examples VALUES (?,?,?,?)')
  const excludePrior = db.prepare('DELETE FROM core_network_priors WHERE task_hash=? RETURNING owner')
  const forget = db.prepare('DELETE FROM core_networks WHERE owner=?')
  const priors = db.prepare('SELECT example FROM core_network_priors WHERE owner=? ORDER BY task_hash')
  const latest = db.prepare(
    'SELECT task_id,rows FROM core_neural_examples WHERE owner=? ORDER BY at DESC,task_id DESC LIMIT 128'
  )
  const saved = db.prepare('SELECT model FROM core_networks WHERE owner=? AND fingerprint=?')
  const save = db.prepare('INSERT OR REPLACE INTO core_networks VALUES (?,?,?)')
  const waiting = new Map()
  let worker: Worker | undefined,
    active: { fingerprint: string; invalid?: boolean } | undefined,
    timer: NodeJS.Timeout,
    closed = false
  function persist(key: string, fingerprint: string, payload: { stats: { tasks: unknown } }) {
    save.run(
      key,
      fingerprint,
      JSON.stringify({ stats: { tasks: payload.stats.tasks }, payload, checksum: hash(payload) })
    )
  }
  function next() {
    if (active || closed || !waiting.size) return
    const [key, job] = required(waiting.entries().next().value, 'training job')
    waiting.delete(key)
    active = job
    worker = new Worker(new URL('./decisionWorker.mjs', import.meta.url), {
      env: {},
      execArgv: [],
      workerData: job.data,
    })
    const current = worker
    const finish = () => {
      if (current !== worker) return
      clearTimeout(timer)
      active = worker = undefined
      next()
    }
    timer = setTimeout(() => {
      void current.terminate()
    }, 30000)
    current.on('error', () => console.warn('本机模型训练失败，将沿用历史统计'))
    current.once('exit', finish)
    current.once('message', (payload) => {
      if (closed || current !== worker || job.invalid) return
      try {
        const version = hash([schema, latest.all(key).reverse(), priors.all(key)])
        if (version === job.fingerprint) persist(key, version, payload)
      } catch {
        console.warn('本机模型已过期，将重新计算')
      }
    })
  }
  function model(key: string) {
    const items = latest.all(key).reverse()
    const history = priors.all(key)
    const fingerprint = hash([schema, items, history])
    const record = saved.get(key, fingerprint)
    if (record) {
      try {
        const result = JSON.parse(String(record.model))
        if (result.stats.tasks === items.length && hash(result.payload) === result.checksum)
          return result.payload
      } catch {
        /* Rebuild an invalid derived cache from the original rows. */
      }
    }
    if (background && items.length >= minimum) {
      if (active?.fingerprint !== fingerprint && waiting.get(key)?.fingerprint !== fingerprint) {
        waiting.set(key, { fingerprint, data: [items, history] })
        setImmediate(next)
      }
      return { stats: { tasks: items.length, minimum, hidden, status: 'shadow' } }
    }
    // Historical seeds affect predictions only once enough local evidence exists.
    if (background)
      return {
        stats: {
          tasks: items.length,
          minimum,
          hidden,
          status: 'collecting',
          ...(history.length && {
            pretrained: history.length,
            goals: new Set(history.map((p) => JSON.parse(String(p.example)).goal)).size,
            personal: history.filter((p) => JSON.parse(String(p.example)).personal).length,
          }),
        },
      }
    const payload = trainDecision(
      items.map((item) => JSON.parse(String(item.rows))),
      history.map((p) => JSON.parse(String(p.example)))
    )
    if (items.length || history.length) persist(key, fingerprint, payload)
    return payload
  }
  return {
    fresh,
    close() {
      closed = true
      waiting.clear()
      clearTimeout(timer)
      return worker?.terminate()
    },
    clear(reset = false) {
      if (active) active.invalid = true
      waiting.clear()
      db.exec('DELETE FROM core_neural_examples; DELETE FROM core_networks')
      if (reset) db.exec('DELETE FROM core_network_priors')
    },
    index(task: JobRecord, samples: Sample[], generation: number, rebuilding: boolean) {
      remove.run(task.id)
      for (const row of excludePrior.all(hash(task.id))) {
        waiting.delete(row.owner)
        forget.run(row.owner)
      }
      const s = task.orchestration
      if (!eligible(s, generation)) return
      const groups = new Map(),
        goal = goalFor(task)
      for (const { key, features, target, reworks, at } of examples(
        samples.filter((r) => r.planVersion === s.planVersion)
      )) {
        if (!groups.has(key)) groups.set(key, { at, rows: [] })
        const group = groups.get(key)
        if (at > group.at) group.at = at
        group.rows.push({ features, target, reworks, goal })
      }
      for (const [key, { at, rows }] of groups) {
        insert.run(task.id, key, at, JSON.stringify(rows))
        if (!rebuilding) {
          if (background)
            setImmediate(() => {
              if (!closed)
                try {
                  model(key)
                } catch {
                  console.warn('暂时无法训练本机模型')
                }
            })
          else model(key)
        }
      }
    },
    report(profiles: Dimensions[]) {
      const seen = new Set()
      const result = profiles.flatMap((g) => {
        const key = owner(g)
        if (
          seen.has(key) ||
          !['measured', 'simulation'].includes(g.origin) ||
          ['planner', 'reviewer'].includes(g.role)
        )
          return []
        seen.add(key)
        return [
          {
            agentId: g.agentId,
            origin: g.origin,
            modelId: g.modelId,
            configVersion: g.configVersion,
            ...(g.memberId && {
              memberId: g.memberId,
              driverId: g.driverId,
              reasoningEffort: g.reasoningEffort,
            }),
            modelVersion: g.modelVersion,
            ...model(key).stats,
          },
        ]
      })
      for (const { owner: key, identity } of db
        .prepare('SELECT DISTINCT owner,identity FROM core_network_priors ORDER BY owner')
        .all()) {
        if (!seen.has(key)) result.push({ ...JSON.parse(String(identity)), ...model(String(key)).stats })
      }
      return result
    },
    forecast(g: Dimensions, node: StepSpec) {
      if (!['measured', 'simulation'].includes(g.origin) || ['planner', 'reviewer'].includes(g.role)) return
      const { net, stats } = model(owner(g))
      if (stats.status !== 'active') return
      const x = context(g, fileTypes(node.writeScope))
      const probability = predict(net, x)?.probability
      if (Number.isFinite(probability))
        return { probability, training: stats.training, testing: stats.testing }
    },
  }
}
