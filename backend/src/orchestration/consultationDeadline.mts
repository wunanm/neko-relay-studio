export const consultationLimitMs = 180_000
const graceMs = 60_000
const recentMs = 25_000

// The original call can finish if a driver has recently seen new model output.
// Heartbeats, tool events, status messages and process liveness never buy time.
export function consultationDeadline(
  parent: AbortSignal,
  {
    now = () => performance.now(),
    schedule = (fn: () => void, delay: number) => {
      const handle = setTimeout(fn, delay)
      return () => clearTimeout(handle)
    },
  } = {}
) {
  const start = now()
  const controller = new AbortController()
  const signal = AbortSignal.any([parent, controller.signal])
  const elapsed = () => Math.max(0, Math.round(now() - start))
  let firstOutputMs: number | undefined,
    firstVisibleMs: number | undefined,
    lastOutputMs: number | undefined,
    resultMs: number | undefined,
    warm = false,
    extended = false,
    disposed = false
  let cancelTimer: () => void
  function expire() {
    if (disposed || signal.aborted) return
    const age = elapsed()
    const remaining = consultationLimitMs + graceMs - age
    if (
      !extended &&
      remaining > 0 &&
      resultMs === undefined &&
      lastOutputMs !== undefined &&
      age - lastOutputMs <= recentMs
    ) {
      extended = true
      cancelTimer = schedule(expire, remaining)
      return
    }
    controller.abort(new DOMException('Consultation deadline exceeded', 'TimeoutError'))
  }
  cancelTimer = schedule(expire, consultationLimitMs)
  function progress(event: string) {
    if (signal.aborted || disposed || resultMs !== undefined) return
    if (event === 'warm') warm = true
    if (event === 'visible') firstVisibleMs ??= elapsed()
    if (event === 'result') resultMs = elapsed()
    if (event !== 'output') return
    lastOutputMs = elapsed()
    firstOutputMs ??= lastOutputMs
  }
  // Reset the per-call measurements without extending the question deadline.
  function startStep() {
    const offset = elapsed()
    firstOutputMs = lastOutputMs = firstVisibleMs = resultMs = undefined
    return () => {
      const sample = snapshot()
      const local = (value: number | undefined) =>
        value === undefined ? undefined : Math.max(0, value - offset)
      return {
        ...sample,
        elapsedMs: local(sample.elapsedMs),
        firstOutputMs: local(firstOutputMs),
        lastOutputMs: local(lastOutputMs),
        resultMs: local(resultMs),
      }
    }
  }
  function snapshot() {
    const timeout = controller.signal.aborted
    return {
      ...(warm && { warm }),
      ...(firstVisibleMs !== undefined && { firstVisibleMs }),
      elapsedMs: elapsed(),
      firstOutputMs,
      lastOutputMs,
      resultMs,
      extended,
      timeout,
    }
  }
  return {
    signal,
    progress,
    startStep,
    snapshot,
    dispose() {
      disposed = true
      cancelTimer()
    },
  }
}

export function timeoutNotice(timing: { resultMs?: number; firstOutputMs?: number; extended?: boolean }) {
  const stage =
    timing.resultMs != null
      ? '已收到结束帧，接入进程未正常结束'
      : timing.firstOutputMs != null
        ? '已开始输出，未收到完整回执'
        : '未观察到可确认的输出'
  return `等待超时（${(consultationLimitMs + (timing.extended ? graceMs : 0)) / 1000} 秒），${stage}。请核对用量，系统不会自动重发。`
}
