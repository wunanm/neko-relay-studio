import { app } from 'electron'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const [base, dir] = process.argv.slice(-2)
app.disableHardwareAcceleration()
app.on('window-all-closed', () => {})
app.setPath('userData', dir)
async function verify() {
  await app.whenReady()
  const { runBrowserCase } = await import(
    pathToFileURL(path.join(base, 'desktop/browserAcceptance.mjs')).href
  )
  const { inputs, cases } = JSON.parse(await readFile(path.join(dir, 'mobile-input.json'), 'utf8'))
  const rows = []
  for (const [width, height] of [
    [360, 800],
    [414, 896],
  ]) {
    for (const [index, item] of cases.entries()) {
      const viewport = { width, height, name: '手机' }
      const { issues, jpeg, unavailable } = await runBrowserCase({
        inputs,
        item,
        viewport,
        signal: AbortSignal.timeout(25000),
      })
      const image = `mobile-${width}-${index}.jpg`
      if (jpeg) await writeFile(path.join(dir, image), jpeg)
      rows.push({ viewport, image, id: item.id, issues, passed: !!jpeg && !unavailable && !issues.length })
    }
  }
  await writeFile(path.join(dir, 'mobile.json'), JSON.stringify(rows, null, 2))
  const passed = rows.length > 0 && rows.every((r) => r.passed)
  console.log(passed ? 'PASS mobile' : 'FAIL mobile', rows.filter((r) => r.passed).length, rows.length)
  app.exit(passed ? 0 : 1)
}
verify().catch((e) => {
  console.error(e.message)
  app.exit(2)
})
