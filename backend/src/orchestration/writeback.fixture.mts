// Dedicated, disposable child for the writeback crash matrix.
import { createOrchestrationApi } from './api.mts'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
const [dir, stop, action] = process.argv.slice(2)
assert.equal(path.dirname(dir), tmpdir())
assert(/^neko-delivery-[\w-]+$/.test(path.basename(dir)))
const api = createOrchestrationApi({
  dataFile: path.join(dir, 'tasks.json'),
  env: {},
  broadcast() {},
  onWriteback(e) {
    if (e.phase !== stop || (['recorded', 'installed'].includes(stop) && e.kind !== 'file')) return
    writeFileSync(path.join(dir, `stop-${stop}.json`), JSON.stringify(e), { flag: 'wx' })
    process.kill(process.pid, 'SIGKILL')
  },
})
await api.start()
if (action === 'merge')
  await api.desktopProject(JSON.parse(readFileSync(path.join(dir, 'merge.json'), 'utf8')))
throw Error(`Did not reach ${stop}`)
