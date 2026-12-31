import assert from 'node:assert/strict'
import { test } from 'node:test'
import { measureLinuxPss } from '../desktop/linux-pss.mts'

function fixture() {
  const files = new Map<string, string>()
  const threads = new Map<string, string[]>()
  for (const [pid, parent] of [
    [10, 1],
    [20, 10],
    [30, 10],
    [40, 30],
  ]) {
    const base = `/proc/${pid}`
    files.set(`${base}/stat`, `${pid} (neko ) worker) S ${parent} ${'0 '.repeat(17)}${pid}00 122 87`)
    threads.set(`${base}/task`, [String(pid)])
    files.set(`${base}/task/${pid}/children`, pid === 10 ? '20 ' : pid === 30 ? '40 ' : '')
    files.set(`${base}/smaps_rollup`, `Rss: 500 kB\nPss_Dirty: 1 kB\nPss:   ${pid} kB\nPss_Anon: 10 kB\n`)
  }
  threads.set('/proc/10/task', ['10', '11'])
  files.set('/proc/10/task/11/children', '30 ')
  const run = (hook?: (path: string) => void, root = 10, required: number[] = []) =>
    measureLinuxPss(
      root,
      async (path) => {
        hook?.(path)
        const text = files.get(path)
        if (text === undefined) throw Object.assign(Error('gone'), { code: 'ENOENT' })
        return text
      },
      async (path) => threads.get(path) ?? [],
      required
    )
  return { files, threads, run }
}
test('Linux PSS counts one rollup per process including a grandchild and a non-leader thread child', async () => {
  const { run } = fixture()
  const rollups: string[] = []
  assert.equal(
    await run((path) => {
      if (path.endsWith('smaps_rollup')) rollups.push(path)
    }),
    100
  )
  assert.equal(rollups.length, 4)
  assert.equal(new Set(rollups).size, 4)
  await assert.rejects(run(undefined, 10, [10, 40, 50]), /omitted/)
})
test('Linux PSS rejects missing, ambiguous, invalid and wrongly dimensioned samples', async () => {
  for (const text of [
    '',
    'Pss_Dirty: 4 kB',
    'Pss: 1 kB\nPss: 2 kB',
    'Pss: -1 kB',
    'Pss: 0 kB',
    'Pss: 1.2 kB',
    'Pss: 1 KB',
    'Pss: 99999999999999999999 kB',
  ]) {
    const { files, run } = fixture()
    files.set('/proc/40/smaps_rollup', text)
    await assert.rejects(run(), /Pss.*40/)
  }
})
test('Linux PSS rejects PID reuse, reparenting and processes leaving or joining during measurement', async () => {
  for (const change of ['reuse', 'parent', 'leave', 'join']) {
    const { files, run } = fixture()
    await assert.rejects(
      run((path) => {
        if (path !== '/proc/20/smaps_rollup') return
        const stat = '/proc/40/stat'
        if (change === 'reuse') files.set(stat, files.get(stat)?.replace('4000', '4001') ?? '')
        if (change === 'parent') files.set(stat, files.get(stat)?.replace('S 30', 'S 20') ?? '')
        if (change === 'leave') files.set('/proc/30/task/30/children', '')
        if (change === 'join') files.set('/proc/30/task/30/children', '40 50 ')
      })
    )
  }
})
test('Linux PSS refuses partial trees, malformed PIDs, duplicates and unreadable files', async () => {
  for (const children of ['', '20', '30 30', '10', '../30']) {
    const { files, run } = fixture()
    files.set('/proc/10/task/11/children', children)
    await assert.rejects(run())
  }
  const { files, threads, run } = fixture()
  for (const pid of [0, 1, -1, 1.1, NaN]) await assert.rejects(run(undefined, pid))
  await assert.rejects(
    run((path) => {
      if (path === '/proc/30/smaps_rollup') throw Object.assign(Error('access'), { code: 'EACCES' })
    }),
    /30.*smaps_rollup.*EACCES/
  )
  files.delete('/proc/40/smaps_rollup')
  await assert.rejects(run(), /40.*smaps_rollup.*ENOENT/)
  threads.delete('/proc/30/task')
  await assert.rejects(run(), /task/)
})
