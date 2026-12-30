// Only engine startup may be retried. Never enqueue calls or replay an approval.
export function recoveryPolicy() {
  let restarts = 0,
    generation = 0,
    failed = false,
    protectedGeneration = 0
  function begin() {
    failed = false
    return ++generation
  }
  function lost(instance: number) {
    if (instance !== generation || failed) return 'ignore'
    failed = true
    if (restarts === 0) {
      restarts++
      return 'restart'
    }
    protectedGeneration = instance
    return 'protect'
  }
  function available(instance: number) {
    return generation === instance && !failed
  }
  // A user's choice starts only the engine. It never replenishes the
  // automatic restart allowance or revives requests from the old port.
  function reconnect(instance: number, confirmed: boolean) {
    if (!confirmed || !failed || instance !== generation || instance !== protectedGeneration) return false
    protectedGeneration = 0
    return true
  }
  return { begin, lost, available, reconnect }
}

export function offlinePage(restarting: boolean) {
  const heading = restarting ? '任务引擎已断开，正在恢复连接' : '已暂停任务操作'
  const note = restarting
    ? '恢复后请核对任务状态和费用。不会自动重发刚才的操作。'
    : '引擎暂时不可用。请重新打开 Neko，先核对写回记录与费用，再决定是否继续。'
  const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline'"><title>Neko · 连接保护</title><style>body{margin:0;display:grid;place-content:center;min-height:100vh;background:#15141a;color:#f7f5fc;font:16px/1.75 system-ui}main{max-width:32em;margin:2em}h1{font-size:1.6em}p{color:#ddd9ef}</style><main role="status"><strong>Neko</strong><h1>${heading}</h1><p>${note}</p></main></html>`
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`
}

// Launch-only values are removed from the process environment so terminals
// do not inherit them. Retain a private snapshot for subsequent engine starts.
export function engineEnvironment(env: NodeJS.ProcessEnv) {
  const { NEKO_WEBHOOKS, NEKO_WORKER_TOKEN } = env
  delete env.NEKO_WEBHOOKS
  delete env.NEKO_WORKER_TOKEN
  return (): NodeJS.ProcessEnv => ({
    NEKO_CODEX_ENABLED: '1',
    NEKO_BAILIAN_ENABLED: '1',
    NEKO_AGY_ENABLED: '1',
    ...env,
    ...(NEKO_WEBHOOKS !== undefined && { NEKO_WEBHOOKS }),
    ...(NEKO_WORKER_TOKEN !== undefined && { NEKO_WORKER_TOKEN }),
  })
}

// Liveness loss is not proof that the old process stopped. Never start a
// second writer, kill the old one or repeat a business operation on timeout.
export function watchHeartbeat(probe: (signal: AbortSignal) => Promise<unknown>, notify: () => void) {
  let misses = 0,
    busy = false,
    closed = false
  const timer = setInterval(async () => {
    if (closed || busy) return
    busy = true
    try {
      await probe(AbortSignal.timeout(4000))
      misses = 0
    } catch {
      if (!closed && ++misses === 3) notify()
    } finally {
      busy = false
    }
  }, 5000)
  timer.unref()
  return () => {
    closed = true
    clearInterval(timer)
  }
}
