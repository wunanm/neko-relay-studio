import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { verifyKitResult } from './verify-kit-result.mts'

test('offline report binds versions, installations, replays and restore history to the local preview', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'neko-result-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'result.json')
  const old = { version: '3.6.0', sha256: '1'.repeat(64), mode: 'test' }
  const current = { version: '3.6.2', sha256: '2'.repeat(64), mode: 'test' }
  const reference = {
    installer: { ...current, platform: 'win32-x64' },
    runs: { upgrade: { installs: [old, current, old] } },
  }
  const one = 'a'.repeat(64),
    two = 'b'.repeat(64)
  const result = {
    system: '10.0.26100',
    arch: 'x64',
    version: current.version,
    previous: old.version,
    signature: 'test',
    status: 'passed',
    started: '2026-01-01T08:00:00Z',
    finished: '2026-01-01T08:01:00Z',
    independentEnvironmentConfirmed: false,
    checks: ['inventory', 'fresh', 'terminal', 'project', 'clean-upgrade'],
    runs: {
      fresh: {
        installs: [current],
        requests: 1,
        catalogs: 1,
        flow: [
          ['delivered', 1, 1, one],
          ['restarted', 1, 1, one],
        ],
      },
      'clean-upgrade': {
        installs: [old, current, old],
        requests: 1,
        catalogs: 1,
        flow: [
          ['upgraded', 1, 1, one],
          ['delivered', 2, 2, two],
          ['restored', 1, 1, one],
          ['undone', 2, 2, two],
          ['rolled-back', 1, 1, one],
        ],
      },
    },
  }
  type MalformedResult = Omit<typeof result, 'started'> & { started: string | number }
  const validate = async (data: unknown) => {
    await writeFile(file, JSON.stringify(data))
    return verifyKitResult(file, reference)
  }
  assert.equal((await validate(result)).independentEnvironmentConfirmed, false)
  for (const change of [
    (v: typeof reference) => v.runs.upgrade.installs.push(old),
    (v: typeof reference) => {
      v.runs.upgrade.installs[1].mode = 'release'
    },
    (v: typeof reference) => {
      v.installer.sha256 = old.sha256
    },
  ]) {
    const data = structuredClone(reference)
    change(data)
    await assert.rejects(verifyKitResult(file, data))
  }
  for (const change of [
    (v: MalformedResult) => {
      v.status = 'failed'
    },
    (v: MalformedResult) => {
      v.version = '3.6.1'
    },
    (v: MalformedResult) => {
      v.previous = '3.0.1'
    },
    (v: MalformedResult) => v.checks.pop(),
    (v: MalformedResult) => v.runs.fresh.requests++,
    (v: MalformedResult) => {
      v.runs.fresh.installs[0].sha256 = old.sha256
    },
    (v: MalformedResult) => v.runs['clean-upgrade'].installs.pop(),
    (v: MalformedResult) => {
      v.runs['clean-upgrade'].flow[2][3] = two
    },
    (v: MalformedResult) => {
      v.runs['clean-upgrade'].flow[4][1] = 2
    },
    (v: MalformedResult) => {
      v.runs['clean-upgrade'].flow[3][3] = one
    },
    (v: MalformedResult) => {
      v.independentEnvironmentConfirmed = true
    },
    (v: MalformedResult) => {
      v.system = '6.1.7601'
    },
    (v: MalformedResult) => {
      v.arch = 'arm64'
    },
    (v: MalformedResult) => {
      v.started = 1
    },
    (v: MalformedResult) => {
      v.started = '2026-01-01T08:02:00.000Z'
    },
    (v: MalformedResult) => {
      v.finished = '2026-02-31T12:00:00.000Z'
    },
    (v: MalformedResult) => {
      v.finished = 'invalid'
    },
  ]) {
    const data = structuredClone(result)
    change(data)
    await assert.rejects(validate(data))
  }
  await writeFile(file, '{')
  await assert.rejects(verifyKitResult(file, reference))
  await writeFile(file, ' '.repeat(65537))
  await assert.rejects(verifyKitResult(file, reference))
})
