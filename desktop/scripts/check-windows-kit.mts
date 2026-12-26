// Executes only from a verified, standalone kit. Keep all paths and private
// diagnostics outside result.json so it is practical to review in isolation.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, statfs, writeFile } from 'node:fs/promises'
import { release } from 'node:os'
import path from 'node:path'

const root = await realpath(path.resolve(import.meta.dirname, '../../..'))
const at = (...parts: string[]) => path.join(root, ...parts)
const dir = path.join(root, 'Verification')
const json = async (file: string) => JSON.parse(await readFile(file, 'utf8'))
const { version } = await json(at('app', 'desktop', 'package.json'))
const previous = '3.6.0'
assert.equal(process.platform, 'win32')
assert.equal(process.arch, 'x64')
assert.equal(process.version, 'v22.23.4')
assert.equal(await realpath(process.execPath), await realpath(at('node', 'node.exe')))
assert.match(root, /^[A-Za-z]:\\/)
assert(root.length <= 70, 'Please unpack to a shorter local directory')
assert.equal(process.env.NEKO_VERIFY_IN_TREE, undefined)
const initialData = {
  started: new Date().toISOString(),
  system: release(),
  arch: process.arch,
  version,
  previous,
  status: 'failed',
  signature: 'test',
  independentEnvironmentConfirmed: false,
  checks: [] as string[],
  runs: {} as Record<string, object>,
}
const data: typeof initialData & { failedStage?: string } = initialData
const verify = async (file: string) => {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}
const inventory = new Map(
  (await readFile(at('SHA256SUMS'), 'utf8'))
    .trimEnd()
    .split('\n')
    .map((line) => [line.slice(66), line.slice(0, 64)])
)
assert(inventory.size > 0)
for (const top of ['node', 'packages', 'app']) {
  assert((await lstat(at(top))).isDirectory())
  for (const file of await readdir(at(top), { recursive: true, withFileTypes: true })) {
    const full = path.join(file.parentPath, file.name)
    if (file.isDirectory()) continue
    const name = path.relative(root, full).replaceAll('\\', '/')
    if (name.startsWith('app/desktop/build/')) continue
    assert(file.isFile() && inventory.has(name), name)
    assert.equal(await verify(full), inventory.get(name), name)
    inventory.delete(name)
  }
}
assert.deepEqual([...inventory.keys()], ['README.md'])
assert.equal(await verify(at('README.md')), inventory.get('README.md'))
for (const name of ['Results', 'Verification', 'app/desktop/build']) {
  await mkdir(at(name), { recursive: true })
  assert.equal(await realpath(at(name)), at(name))
}
const output = await mkdtemp(at('Results', 'run-'))
const log = path.join(output, 'result.json')
const sys = process.env.SystemRoot ?? 'C:\\Windows'
const temp = await mkdtemp(at('Verification', 'scratch-'))
const env = {
  ...Object.fromEntries(
    [
      'SystemRoot',
      'windir',
      'ComSpec',
      'PATHEXT',
      'SystemDrive',
      'PROCESSOR_ARCHITECTURE',
      'NUMBER_OF_PROCESSORS',
      'ProgramFiles',
      'ProgramFiles(x86)',
      'ProgramW6432',
      'CommonProgramFiles',
      'ProgramData',
      'USERNAME',
      'USERDOMAIN',
    ]
      .map((k) => [k, process.env[k]])
      .filter(([, v]) => v)
  ),
  PATH: [sys, path.join(sys, 'System32'), path.join(sys, 'System32/WindowsPowerShell/v1.0')].join(';'),
  HOME: temp,
  USERPROFILE: temp,
  APPDATA: path.join(temp, 'Roaming'),
  LOCALAPPDATA: path.join(temp, 'Local'),
  TEMP: temp,
  TMP: temp,
  TMPDIR: temp,
  NEKO_CHECK_BASELINE: previous,
}
for (const p of [env.APPDATA, env.LOCALAPPDATA]) await mkdir(p)
let stage = 'preflight'
async function action(key: string, exe: string, script: string, args: string[], extra = {}) {
  stage = key
  console.log('Checking', stage)
  const run = spawnSync(exe, [path.join(import.meta.dirname, `${script}.mjs`), ...args], {
    env: { ...env, ...extra },
    cwd: root,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 900000,
    maxBuffer: 4 * 1024 * 1024,
  })
  await writeFile(path.join(output, `${key}.log`), `${run.stdout ?? ''}\n${run.stderr ?? ''}`, {
    flag: 'wx',
  })
  assert.equal(run.status, 0, `${stage} failed, see ${key}.log`)
  data.checks.push(key)
  return run.stdout
}
async function testDesktop(mode: string) {
  const text = await action(mode, process.execPath, 'verify-release-win', [mode, at('packages')])
  const folder = await realpath(text.match(/^Isolated run (.+)\r?$/m)?.[1].trim() ?? '')
  assert.equal(path.dirname(folder), dir)
  assert.match(path.basename(folder), /^win3-(?:fresh|upgrade)-[a-z0-9]{6}$/i)
  const result = await json(path.join(folder, 'report.json'))
  assert.equal(result.mode, mode)
  assert.deepEqual(result.errors, [])
  assert.equal(result.calls, 1)
  assert.equal(result.catalogs, 1)
  assert(result.releases.every((row: { mode: string }) => row.mode === 'test'))
  const versions = result.releases.map((r: { version: string }) => r.version)
  const flow: [string, number, number, string][] = result.flow.map(
    (r: { phase: string; tasks: number; calls: number; hash: string }) => [r.phase, r.tasks, r.calls, r.hash]
  )
  const fingerprints = flow.map((r) => r[3])
  for (const digest of fingerprints) assert.match(digest, /^[0-9a-f]{64}$/)
  if (mode === 'fresh') {
    assert.deepEqual(versions, [version])
    assert.deepEqual(
      flow.map((r) => r.slice(0, 3)),
      [
        ['delivered', 1, 1],
        ['restarted', 1, 1],
      ]
    )
    assert.equal(fingerprints[0], fingerprints[1])
    assert.match(text, /PASS missing toolchains explained/)
  } else {
    assert.deepEqual(versions, [previous, version, previous])
    assert.deepEqual(
      flow.map((r) => r.slice(0, 3)),
      [
        ['upgraded', 1, 1],
        ['delivered', 2, 2],
        ['restored', 1, 1],
        ['undone', 2, 2],
        ['rolled-back', 1, 1],
      ]
    )
    assert.equal(fingerprints[0], fingerprints[2])
    assert.equal(fingerprints[2], fingerprints[4])
    assert.equal(fingerprints[1], fingerprints[3])
    assert.notEqual(fingerprints[0], fingerprints[1])
  }
  data.runs[mode] = { installs: result.releases, flow, requests: result.calls, catalogs: result.catalogs }
  return path.join(folder, 'Neko Relay Studio', 'neko.exe')
}
try {
  const disk = await statfs(root)
  assert.ok(disk.bavail * disk.bsize >= 4 * 1024 ** 3, 'At least 4 GiB free space is required')
  data.checks.push('inventory')
  const exe = await testDesktop('fresh')
  const terminal = await action('terminal', exe, 'verify-terminal', [], { ELECTRON_RUN_AS_NODE: '1' })
  assert.match(terminal, /PASS packaged shell, PTY reattach and exit/)
  const project = await action('project', process.execPath, 'verify-win', [exe])
  assert.match(
    project,
    /PASS restart, four screenshots, ledger, one failed and one repaired attempt, no replay/
  )
  await testDesktop('clean-upgrade')
  data.status = 'passed'
} finally {
  if (data.status !== 'passed') data.failedStage = stage
  await writeFile(log, `${JSON.stringify({ ...data, finished: new Date().toISOString() }, null, 2)}\n`, {
    flag: 'wx',
  })
  console.log('Report:', log)
}
