// Historical routing score. Compare stats for the same role and difficulty.
// No imports or side effects.

const SCORE_LIMIT = 25
const SUCCESS_LIMIT = 12
const REWORK_LIMIT = 8
const TOKEN_LIMIT = 5
const TOKEN_MIDPOINT = 800

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value))
}

function asCount(value: unknown) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return null
  }
  return Math.floor(value)
}

function asFiniteNumber(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function historyScore(
  stats?: Partial<Record<'attempts' | 'successes' | 'reworks' | 'metered' | 'tokens', unknown>> | null
) {
  if (stats === null || typeof stats !== 'object') {
    return 0
  }

  const attempts = asCount(stats.attempts)
  if (attempts === null || attempts === 0) {
    return 0
  }

  const rawSuccesses = asCount(stats.successes)
  const rawReworks = asCount(stats.reworks)
  const successes = clamp(rawSuccesses === null ? 0 : rawSuccesses, 0, attempts)
  const reworks = clamp(rawReworks === null ? 0 : rawReworks, 0, attempts)

  // Beta(3, 3) smoothing: (s + 3) / (n + 6), mapped to [-12, 12].
  const successScore = SUCCESS_LIMIT * (2 * ((successes + 3) / (attempts + 6)) - 1)

  // Smooth the rework penalty so one round cannot overwhelm the success signal.
  const reworkScore = -REWORK_LIMIT * (reworks / (attempts + 6))

  // Missing or invalid metering is neutral, never a free-token bonus. Measured
  // usage is scored as a log-ratio around 800, bounded by tanh and softened for
  // small metered samples so one round cannot dominate.
  let tokenScore = 0
  const metered = asCount(stats.metered)
  const tokens = asFiniteNumber(stats.tokens)
  if (metered !== null && metered > 0 && metered <= attempts && tokens !== null && tokens > 0) {
    const logRatio = Math.log2(tokens) - Math.log2(metered) - Math.log2(TOKEN_MIDPOINT)
    const confidence = metered / (metered + 6)
    tokenScore = -TOKEN_LIMIT * Math.tanh(logRatio) * confidence
  }

  const total = successScore + reworkScore + tokenScore
  if (!Number.isFinite(total)) {
    return 0
  }

  const bounded = clamp(total, -SCORE_LIMIT, SCORE_LIMIT)
  return bounded === 0 ? 0 : bounded
}
