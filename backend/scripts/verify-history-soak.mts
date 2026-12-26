// Local, synthetic telemetry only. No members are called.
import { verificationRoot } from './verification-temp.mjs'
import { createApiStore } from '../src/orchestration/apiStore.mjs'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
const dir = await mkdtemp(path.join(verificationRoot, 'journal-')),
  file = path.join(dir, 'orchestration.sqlite')
console.log(dir)
const store = createApiStore(file)
await store.open()
store.close()
const setup = new DatabaseSync(file)
setup.prepare('INSERT INTO core_tasks VALUES(?,?)').run('history', '{}')
setup.close()
const streams = Array.from({ length: 12 }, (_, i) => ({
  id: `c${i}`,
  agentId: `a${i}`,
  nodeId: `step${i}`,
  native: { id: `workspace${i}`, revision: 1, key: String(i) },
}))
const latencies = [],
  checks = [],
  t0 = Date.now()
for (let round = 0; round < 6; round++) {
  await store.open()
  const start = Date.now()
  for (let seq = round * 300 + 1; seq <= (round + 1) * 300; seq++) {
    for (const c of streams) {
      const packet = {
        taskId: 'history',
        invocationId: c.id,
        agentId: c.agentId,
        nodeId: c.nodeId,
        workspaceId: c.native.id,
        row: {
          seq,
          channel: 'message',
          at: new Date(t0 + seq * 12000).toISOString(),
          text: `${c.id} #${seq} ${'.'.repeat(90)}`,
        },
      }
      const begin = performance.now()
      assert(store.terminal.write(packet))
      latencies.push(performance.now() - begin)
    }
    if (seq % 20 === 0) await wait(5)
  }
  store.close()
  await store.open()
  const read = new DatabaseSync(file, { readOnly: true })
  const count = read.prepare('SELECT COUNT(*) AS n FROM core_terminal').get()?.n
  read.close()
  assert.equal(count, Math.min(16384, (round + 1) * 3600))
  let restored = 0
  for (const c of streams) {
    let before: number | undefined,
      expected = (round + 1) * 300
    for (;;) {
      const p = store.terminal.page('history', c, before)
      assert(p.archived)
      for (const row of p.rows.reverse()) {
        assert.equal(row.seq, expected--)
        assert('text' in row && typeof row.text === 'string' && row.text.startsWith(`${c.id} #${row.seq} `))
        restored++
      }
      if (!p.older) {
        assert.equal(p.missing, expected > 0)
        break
      }
      before = expected + 1
    }
  }
  assert.equal(restored, count)
  store.close()
  const part = {
    written: (round + 1) * 3600,
    restored,
    ms: Date.now() - start,
    size: (await stat(file)).size,
  }
  checks.push(part)
  console.log(part)
}
latencies.sort((a, b) => a - b)
const result = {
  checks,
  elapsedMs: Date.now() - t0,
  virtualHours: 6,
  streams: streams.length,
  p50: latencies[Math.floor(latencies.length * 0.5)],
  p99: latencies[Math.floor(latencies.length * 0.99)],
  max: latencies.at(-1),
}
await writeFile(path.join(dir, 'proof.json'), JSON.stringify(result, null, 2))
console.log('PASS six reopens, 12 streams, actual disk, retention and cursor checks')
