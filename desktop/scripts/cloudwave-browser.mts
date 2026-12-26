import { app } from 'electron'
import { readFile, writeFile, rename } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
const [root, dir] = process.argv.slice(-2)
app.setPath('userData', dir)
app.disableHardwareAcceleration()
app.on('window-all-closed', () => {})
async function start() {
  await app.whenReady()
  const { runBrowserCase } = await import(
    pathToFileURL(path.join(root, 'desktop/browserAcceptance.mjs')).href
  )
  for (let i = 0; i < 64; i++) {
    const file = path.join(dir, String(i))
    let data: string | null = null
    for (let j = 0; j < 24000; j++) {
      data = await readFile(`${file}.in`, 'utf8').catch(() => null)
      if (data) break
      await delay(50)
    }
    if (!data) break
    const result = await runBrowserCase({ ...JSON.parse(data), signal: AbortSignal.timeout(25000) })
    await writeFile(
      `${file}.tmp`,
      JSON.stringify({
        ...result,
        detail: result.detail?.toString('base64'),
        jpeg: result.jpeg?.toString('base64'),
      })
    )
    await rename(`${file}.tmp`, `${file}.out`)
  }
  app.exit(0)
}
start().catch((e) => {
  console.error(e.message)
  app.exit(1)
})
