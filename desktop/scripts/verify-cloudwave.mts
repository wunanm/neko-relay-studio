import { app } from 'electron'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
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
  const { reviewPairs } = await import(
    pathToFileURL(path.join(base, 'backend/src/orchestration/visualPairs.mjs')).href
  )
  const { viewports } = await import(
    pathToFileURL(path.join(base, 'backend/src/orchestration/browserCases.mjs')).href
  )
  const json = async (file: string) => JSON.parse(await readFile(path.join(dir, `${file}.json`), 'utf8'))
  const task = await json('task'),
    inputs: Record<string, string> = {}
  for (const name of ['art.js', 'styles.css', 'music.js'])
    inputs[name] = await readFile(path.join(dir, 'original', name), 'utf8')
  for (const [id, name] of [
    ['work1', 'shelf.js'],
    ['work2', 'index.html'],
    ['work3', 'app.js'],
  ])
    inputs[name] = (await json(id)).files[name]
  const output = path.join(dir, 'candidate')
  await mkdir(output, { recursive: true })
  for (const [name, data] of Object.entries(inputs)) await writeFile(path.join(output, name), data)
  const cases = []
  for (const [i, item] of task.orchestration.project.suite.cases.entries()) {
    for (const viewport of viewports) {
      const { issues, jpeg, unavailable, layoutOnly, blockedByLayout } = await runBrowserCase({
        inputs,
        item,
        viewport,
        signal: AbortSignal.timeout(30000),
      })
      const image = `${i}-${viewport.width}.jpg`
      if (jpeg) await writeFile(path.join(dir, image), jpeg)
      cases.push({
        image,
        caseId: item.id,
        layoutOnly,
        blockedByLayout,
        issues,
        passed: !!jpeg && !unavailable && !issues.length,
      })
    }
  }
  await writeFile(path.join(dir, 'browser.json'), JSON.stringify(cases, null, 2))
  console.log('Cloudwave', cases.filter((c) => c.passed).length, '/', cases.length)
  // Read independent observations from the isolated browser world.
  const detailTitles = reviewPairs({ project: { references: Object.keys(inputs), source: inputs } }).map(
    (p: { title: string }) => p.title
  )
  const covers = []
  for (const viewport of viewports) {
    const item = { ...task.orchestration.project.suite.cases[0], input: [] }
    const { issues, jpeg, unavailable, artwork, detail, inventory } = await runBrowserCase({
      inputs,
      item,
      viewport,
      detailTitles,
      inspectArtwork: true,
      signal: AbortSignal.timeout(30000),
    })
    if (detail) await writeFile(path.join(dir, 'detail.jpg'), detail)
    const pairs = artwork ?? []
    covers.push({
      width: viewport.width,
      issues,
      pairs,
      inventory,
      passed:
        !!jpeg &&
        !unavailable &&
        !issues.length &&
        pairs.length > 0 &&
        pairs.every((p: { matches: boolean }) => p.matches),
    })
  }
  await writeFile(path.join(dir, 'covers.json'), JSON.stringify(covers, null, 2))
  console.log(
    'Covers',
    covers.map((c) => [c.width, c.pairs.length, c.passed])
  )
  app.exit([...cases, ...covers].every((c) => c.passed) ? 0 : 1)
}
verify().catch((error) => {
  console.error(error.message)
  app.exit(2)
})
