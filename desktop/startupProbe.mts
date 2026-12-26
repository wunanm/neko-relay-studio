import { setTimeout as delay } from 'node:timers/promises'

// Only used by an isolated, hidden build with simulated workers. No new IPC
// surface and no user content collected. Wait for the lazy inbox, not just HTML.
export async function measureStartup(app: Electron.App, contents: Electron.WebContents, origin: string) {
  if (new URL(contents.getURL()).origin !== origin) throw Error('验收窗口来源异常')
  const visible = `Boolean(document.querySelector('.ns5.n-app:not([hidden]) .n-rail')?.getClientRects().length)`
  const deadline = Date.now() + 20000
  while (!(await contents.executeJavaScript(visible))) {
    if (Date.now() > deadline) throw Error('工友群首屏未就绪')
    await delay(25)
  }
  console.info('[neko-budget] interactive')
  await delay(3000)
  const samples = []
  for (let i = 0; i < 5; i++) {
    if (i) await delay(500)
    const rows = app.getAppMetrics()
    if (!rows.some((row) => row.pid === contents.getOSProcessId())) throw Error('首屏渲染进程已退出')
    samples.push(rows.reduce((sum, row) => sum + row.memory.workingSetSize, 0))
  }
  if (!(await contents.executeJavaScript(visible))) throw Error('首屏空闲检查失败')
  const assets = await contents.executeJavaScript(`performance.getEntriesByType('resource')
    .map(entry=>new URL(entry.name)).filter(url=>url.origin===location.origin && url.pathname.startsWith('/assets/'))
    .map(url=>url.pathname)`)
  console.info(`[neko-budget] measured ${JSON.stringify({ samples, assets, version: app.getVersion() })}`)
}
