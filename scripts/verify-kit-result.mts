// Read data only. A self-reported test result cannot prove how the machine was prepared.
import assert from 'node:assert/strict'
import { lstat, readFile } from 'node:fs/promises'
import path from 'node:path'

async function json(file: string) {
  const item = await lstat(file)
  assert(item.isFile() && item.size > 0 && item.size <= 65536, 'Expected a small JSON file')
  return JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''))
}

function utcTime(value: string) {
  assert.match(value, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/)
  const time = Date.parse(value)
  assert(Number.isFinite(time))
  assert.equal(new Date(time).toISOString(), value.replace(/(:\d\d)Z$/, '$1.000Z'))
  return time
}

type Installation = { version: string; sha256: string; mode: string }
type Reference = {
  runs: { upgrade: { installs: Installation[] } }
  installer: { version: string; sha256: string; platform: string }
}
export async function verifyKitResult(file: string, reference: Reference) {
  const result = await json(file)
  assert.equal(reference.runs.upgrade.installs.length, 3)
  const [before, installed, after] = reference.runs.upgrade.installs
  assert.deepEqual(before, after)
  assert.notEqual(before.version, installed.version)
  for (const item of [before, installed]) {
    assert.equal(item.mode, 'test')
    assert.match(item.sha256, /^[a-f0-9]{64}$/)
  }
  assert.equal(installed.version, reference.installer.version)
  assert.equal(installed.sha256, reference.installer.sha256)
  assert.equal(reference.installer.platform, 'win32-x64')
  assert.equal(result.version, installed.version)
  assert.equal(result.previous, before.version)
  assert.equal(result.signature, 'test')
  assert.equal(result.arch, 'x64')
  assert.equal(result.status, 'passed')
  assert.equal(result.independentEnvironmentConfirmed, false)
  // The kit targets Windows 10 and 11. The Windows kernel reports 10.0 on both.
  assert.match(result.system, /^10\.0\.\d+$/)
  assert(utcTime(result.finished) >= utcTime(result.started))
  assert.deepEqual(result.checks, ['inventory', 'fresh', 'terminal', 'project', 'clean-upgrade'])
  assert.deepEqual(Object.keys(result.runs).sort(), ['clean-upgrade', 'fresh'])
  const fresh = result.runs.fresh
  const upgraded = result.runs['clean-upgrade']
  assert.deepEqual(fresh.installs, [installed])
  assert.deepEqual(upgraded.installs, [before, installed, before])
  for (const run of [fresh, upgraded]) {
    assert.equal(run.requests, 1)
    assert.equal(run.catalogs, 1)
    for (const row of run.flow) {
      assert(Array.isArray(row) && row.length === 4)
      assert.match(row[3], /^[a-f0-9]{64}$/)
    }
  }
  assert.deepEqual(
    fresh.flow.map((row: unknown[]) => row.slice(0, 3)),
    [
      ['delivered', 1, 1],
      ['restarted', 1, 1],
    ]
  )
  assert.equal(fresh.flow[0][3], fresh.flow[1][3])
  assert.deepEqual(
    upgraded.flow.map((row: unknown[]) => row.slice(0, 3)),
    [
      ['upgraded', 1, 1],
      ['delivered', 2, 2],
      ['restored', 1, 1],
      ['undone', 2, 2],
      ['rolled-back', 1, 1],
    ]
  )
  const [up, delivered, restored, undone, rolledBack] = upgraded.flow.map((row: unknown[]) => row[3])
  assert.equal(up, restored)
  assert.equal(up, rolledBack)
  assert.equal(delivered, undone)
  assert.notEqual(up, delivered)
  return {
    system: result.system,
    version: result.version,
    baseline: result.previous,
    independentEnvironmentConfirmed: false,
  }
}

if (import.meta.main) {
  const root =
    path.basename(import.meta.dirname) === 'scripts'
      ? path.join(import.meta.dirname, '../desktop/build/final-delivery-3.6.2')
      : import.meta.dirname
  const [file, reference = path.join(root, 'win32-x64/installation-audit.json')] = process.argv.slice(2)
  if (!file) throw Error('Provide the result.json file produced by the Windows kit')
  try {
    const test = await verifyKitResult(file, await json(reference))
    console.log('PASS', test.system, test.baseline, '->', test.version, '->', test.baseline)
    console.log('The result matches the tested installers. Machine independence still needs confirmation.')
  } catch {
    console.error('The report is incomplete or inconsistent with the local Windows installation audit.')
    process.exitCode = 1
  }
}
