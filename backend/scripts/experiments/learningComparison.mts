import { required } from '../../src/required.mts'
import type { TrainingRow } from './decisionNetwork.mts'
// Offline only. No model, sample, or routing policy is written by this module.
import { fit, predict, firstPassPrior, blendHistory } from './decisionNetwork.mts'

export function logistic(rows: TrainingRow[]) {
  const vocabulary = [
    ...new Set(rows.flatMap((r: { features: unknown[] }) => r.features.map((v: unknown, i) => `${i}=${v}`))),
  ].sort()
  const linear = Array<number>(vocabulary.length + 1).fill(0)
  const data = rows.map(({ features, target }) => ({
    target,
    x: [0, ...features.map((v: unknown, i) => 1 + vocabulary.indexOf(`${i}=${v}`))],
  }))
  for (let epoch = 0; epoch < 160; epoch++) {
    const gradient = linear.map((v, i) => (i === 0 ? 0 : 0.02 * v))
    for (const { target, x } of data) {
      const error = 1 / (1 + Math.exp(-x.reduce((z, i) => z + linear[i], 0))) - target
      for (const i of x) gradient[i] += error / data.length
    }
    for (let i = 0; i < linear.length; i++) linear[i] -= 0.5 * gradient[i]
  }
  return { vocabulary, linear }
}

function priorFor(tasks: TrainingRow[][]) {
  const groups = new Map()
  const key = (row: TrainingRow) => JSON.stringify(row.features.slice(0, 4))
  for (const r of tasks.flat()) {
    const c = groups.get(key(r)) ?? { successes: 0, total: 0 }
    c.successes += r.target
    c.total++
    groups.set(key(r), c)
  }
  return (row: TrainingRow) => {
    const c = groups.get(key(row))
    return c ? firstPassPrior(c.successes, c.total) : 0.5
  }
}

function evaluate(
  tasks: TrainingRow[][],
  prior: (row: TrainingRow) => number,
  net?: Parameters<typeof predict>[0],
  policy = 'fallback'
) {
  let baseline = 0,
    raw = 0,
    brier = 0,
    coverage = 0,
    unknown = 0
  const bins = Array.from({ length: 10 }, () => ({ mass: 0, sum: 0 }))
  for (const task of tasks)
    for (const row of task) {
      const w = 1 / tasks.length / task.length
      const base = prior(row)
      const prediction = net && predict(net, row.features, policy)
      const p = prediction?.probability ?? base
      const scale = policy === 'discount' ? (prediction?.coverage ?? 0) : 1
      const mixed = base + scale * (blendHistory(base, p) - base)
      baseline += w * (row.target - base) ** 2
      raw += w * (row.target - p) ** 2
      brier += w * (row.target - mixed) ** 2
      if (prediction) coverage += w
      if (net && prediction?.coverage !== 1) unknown += w
      const bin = bins[Math.min(9, Math.floor(mixed * 10))]
      bin.mass += w
      bin.sum += w * (mixed - row.target)
    }
  return {
    baseline,
    raw,
    brier,
    calibration: bins.reduce((sum, bin) => sum + Math.abs(bin.sum), 0),
    coverage,
    unknown,
  }
}

// One task per group of rows, oldest first. The future slice is never used
// for feature selection, eligibility, calibration, refitting or baseline counts.
export function compareWindow(tasks: { goal: string; features: string[]; target: number }[][], future = 8) {
  const split = tasks.length - future
  if (!Number.isInteger(future) || future < 1 || split < 24) return { status: 'collecting', results: [] }
  const history = tasks.slice(0, split),
    test = tasks.slice(split)
  const cut = split - Math.max(6, Math.ceil(split / 4))
  const train = history.slice(0, cut),
    validation = history.slice(cut)
  const goals = new Set()
  for (const rows of tasks) {
    const goal = rows[0]?.goal
    if (
      !goal ||
      goals.has(goal) ||
      rows.some((r) => r.goal !== goal || ![0, 1].includes(r.target) || r.features.length !== 5)
    )
      return { status: 'ineligible', results: [] }
    goals.add(goal)
  }
  if (new Set(train.flat().map((r) => r.target)).size < 2) return { status: 'oneClass', results: [] }
  const before = priorFor(train),
    after = priorFor(history)

  const results: (ReturnType<typeof evaluate> & {
    model: string
    mode?: string
    policy?: string
    qualified?: boolean
    validationLoss?: number
    trainMs?: number
    bytes?: number
  })[] = [{ model: 'history', ...evaluate(test, after) }]
  for (const [name, fitModel] of Object.entries({ MLP: fit, L2: logistic })) {
    const trainNow = (items: TrainingRow[][]) => {
      const start = performance.now()
      const net = fitModel(items.flat())
      return { net, ms: performance.now() - start, bytes: Buffer.byteLength(JSON.stringify(net)) }
    }
    const frozen = trainNow(train)
    let refit: ReturnType<typeof trainNow> | undefined
    for (const policy of ['fallback', 'partial', 'discount']) {
      const v = evaluate(validation, before, frozen.net, policy)
      const qualified = v.raw < v.baseline && v.brier + 0.002 < v.baseline
      if (qualified) refit ??= trainNow(history)
      for (const mode of ['frozen', 'refit']) {
        const candidate = mode === 'frozen' ? frozen : refit
        const selected = qualified ? candidate : undefined
        results.push({
          model: name,
          mode,
          policy,
          qualified,
          validationLoss: v.brier,
          trainMs: frozen.ms + (mode === 'refit' && qualified ? required(refit, 'refit').ms : 0),
          bytes: selected?.bytes ?? 0,
          ...evaluate(test, after, selected?.net, policy),
        })
      }
    }
  }
  return { status: 'evaluated', training: cut, validation: validation.length, future, results }
}
