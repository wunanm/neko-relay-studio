import { setTimeout as delay } from 'node:timers/promises'

type Metric = { pid: number; type: string; memory: { workingSetSize: number } }
export type EngineSample = { pid: number; bytes: number }

// Keep the original sum of all working sets. Do not silently drop a process
// when the layout or the names reported by Chromium change.
export function workingSets(rows: Metric[], renderer: number, engine: number, child?: EngineSample) {
  if (!rows.some((r) => r.pid === renderer)) throw Error('首屏渲染进程已退出')
  if (!Number.isSafeInteger(engine) || engine <= 1 || renderer === engine) throw Error('独立引擎标识无效')
  const byRole = { browser: 0, gpu: 0, engine: 0, renderer: 0, other: 0 }
  let total = 0
  for (const row of rows) {
    const size = row.memory.workingSetSize
    if (!Number.isSafeInteger(size) || size < 0) throw Error('进程内存样本无效')
    total += size
    if (row.pid === engine) byRole.engine += size
    else if (row.pid === renderer) byRole.renderer += size
    else if (row.type === 'Browser') byRole.browser += size
    else if (row.type === 'GPU') byRole.gpu += size
    else byRole.other += size
  }
  // A forked Windows Node runtime is outside Chromium's process list.
  // On Windows Node's RSS is the working set in bytes. Count it exactly once.
  if (!rows.some((r) => r.pid === engine)) {
    if (child?.pid !== engine || !Number.isSafeInteger(child.bytes) || child.bytes <= 0)
      throw Error('未采集到独立引擎')
    byRole.engine = Math.ceil(child.bytes / 1024)
    total += byRole.engine
  }
  if (!byRole.engine) throw Error('引擎内存样本无效')
  return { total, byRole }
}

// Only used by an isolated, hidden build with simulated workers. No new IPC
// surface and no user content collected. Wait for the lazy inbox, not just HTML.
export async function measureStartup(
  app: Electron.App,
  contents: Electron.WebContents,
  origin: string,
  engine: { enginePid: number | undefined; workingSet: () => Promise<EngineSample> },
  milestonesMs: Record<string, number>,
  markBoot: (key: string) => void
) {
  const { enginePid } = engine
  if (!enginePid) throw Error('无法定位引擎进程')
  if (new URL(contents.getURL()).origin !== origin) throw Error('验收窗口来源异常')
  const visible = `Boolean(document.querySelector('.ns5.n-app:not([hidden]) .n-rail')?.getClientRects().length)`
  const deadline = Date.now() + 20000
  while (!(await contents.executeJavaScript(visible))) {
    if (Date.now() > deadline) throw Error('工友群首屏未就绪')
    await delay(25)
  }
  markBoot('interactive')
  console.info('[neko-budget] interactive')
  await delay(3000)
  const samples = [],
    workingSetsKiB = [],
    pssSamplesKiB = []
  const readPss = process.platform === 'linux' ? (await import('./linux-pss.mts')).linuxPssKiB : undefined
  for (let i = 0; i < 5; i++) {
    if (i) await delay(500)
    const rows = app.getAppMetrics()
    const child = rows.some((row) => row.pid === enginePid) ? undefined : await engine.workingSet()
    const { total, byRole } = workingSets(rows, contents.getOSProcessId(), enginePid, child)
    samples.push(total)
    workingSetsKiB.push(byRole)
    if (readPss) pssSamplesKiB.push(await readPss(process.pid, rows.map((r) => r.pid).concat(enginePid)))
  }
  if (!(await contents.executeJavaScript(visible))) throw Error('首屏空闲检查失败')
  const assets = await contents.executeJavaScript(`performance.getEntriesByType('resource')
    .map(entry=>new URL(entry.name)).filter(url=>url.origin===location.origin && url.pathname.startsWith('/assets/'))
    .map(url=>url.pathname)`)
  const result = {
    samples,
    assets,
    version: app.getVersion(),
    workingSetsKiB,
    milestonesMs,
    ...(readPss ? { pssSamplesKiB } : {}),
  }
  console.info(`[neko-budget] measured ${JSON.stringify(result)}`)
}
