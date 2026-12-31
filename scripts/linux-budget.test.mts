import assert from 'node:assert/strict'
import { test } from 'node:test'
import { violations } from './check-budgets.mts'
import { launchMetrics } from './sample-desktop.mts'

const parts = { browser: 180000, gpu: 100000, engine: 140000, renderer: 150000, other: 90000 }
const report = {
  samples: Array(5).fill(660000),
  workingSetsKiB: Array(5).fill(parts),
  milestonesMs: { ready: 1, maintenance: 2, window: 3, engine: 4, loaded: 5 },
}
const good = [410000, 419000, 420000, 425000, 470000]

test('Linux reports both PSS and RSS and checks all three PSS medians', () => {
  const first = launchMetrics(10, { ...report, pssSamplesKiB: good }, 'linux')
  assert.equal(first.idleKiB, 420000)
  assert.equal(first.rssKiB, 660000)
  assert.deepEqual(first.samples, report.samples)
  assert.deepEqual(first.pssSamplesKiB, good)
  const failed = launchMetrics(10, { ...report, pssSamplesKiB: Array(5).fill(460801) }, 'linux')
  assert.deepEqual(violations({}, { idleKiB: 460800 }, [first, failed, first]), [
    'idleKiB[2] 460801 > 460800',
  ])
  for (const os of ['win32', 'darwin']) {
    const run = launchMetrics(10, { ...report, pssSamplesKiB: good }, os)
    assert.equal(run.idleKiB, 660000)
    assert.equal(run.pssSamplesKiB, undefined)
  }
})

test('Linux rejects incomplete PSS and still verifies the independent working sets', () => {
  for (const pssSamplesKiB of [
    undefined,
    [],
    good.slice(1),
    [...good, 5],
    [...good.slice(1), 0],
    [...good.slice(1), 1.5],
  ]) {
    assert.throws(() => launchMetrics(10, { ...report, pssSamplesKiB }, 'linux'), /PSS|样本/)
  }
  assert.throws(
    () => launchMetrics(10, { ...report, pssSamplesKiB: good, samples: Array(5).fill(1) }, 'linux'),
    /分项/
  )
})
