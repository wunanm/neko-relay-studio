import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:net'
import path from 'node:path'
import { test } from 'node:test'
import { engineFlags } from '../engineTransport.mts'
import {
  assertRecoveryTarget,
  assertWindowsGeneration,
  assertWindowsTarget,
  decodeIdentity,
  encodeIdentity,
  inspectionEnvironment,
  listenerOwners,
} from './recoveryTarget.mts'

const browser = { id: process.pid + 1, type: 'browser' }
const engine = { id: process.pid + 2, type: 'node.mojom.NodeService' }
const network = { id: process.pid + 3, type: 'network.mojom.NetworkService' }

test('Chromium reports the Electron engine by its Node service name', () => {
  assertRecoveryTarget([browser, network, engine], browser.id, engine.id)
})

test('a PID alone or an unrelated utility never authorizes the recovery drill', () => {
  for (const type of ['utility', 'renderer', network.type, 'node.mojom.NodeService.extra', '']) {
    assert.throws(() => assertRecoveryTarget([browser, { ...engine, type }], browser.id, engine.id))
  }
  assert.throws(() => assertRecoveryTarget([browser, engine, network], browser.id, network.id))
  assert.throws(() =>
    assertRecoveryTarget([browser, engine, { ...network, id: engine.id }], browser.id, engine.id)
  )
})

test('reject a different browser, a stale engine marker and unsafe process IDs', () => {
  const rows = [browser, engine]
  assert.throws(() => assertRecoveryTarget(rows, network.id, engine.id))
  assert.throws(() => assertRecoveryTarget(rows, undefined, engine.id))
  const restarted = { ...engine, id: engine.id + 2 }
  assert.throws(() => assertRecoveryTarget([browser, restarted], browser.id, engine.id))
  assertRecoveryTarget([browser, restarted], browser.id, restarted.id)
  for (const id of [browser.id, process.pid, 0, 1, -2, 1.5, Number.NaN]) {
    assert.throws(() => assertRecoveryTarget([browser, { ...engine, id }], browser.id, id))
  }
})

const exe = String.raw`D:\测试 App\neko.exe`
const entry = String.raw`D:\测试 App\resources\app\desktop\engineProcess.mjs`
const args = [String.raw`--user-data-dir=D:\验证 临时\profile`, '--remote-debugging-port=0']
const launched = Date.now() - 3000
const target = { exe, args, entry, launched, browser: browser.id, engine: engine.id, port: 3811 }
const snapshot = {
  browser: {
    pid: browser.id,
    parent: process.pid,
    exe,
    command: `"${exe}" "${args[0]}" ${args[1]}`,
    time: String((BigInt(launched) + 11644473600000n) * 10000n),
  },
  engine: {
    pid: engine.id,
    parent: browser.id,
    exe,
    command: `"${exe}" ${engineFlags.join(' ')} "${entry}"`,
    time: String((BigInt(launched + 1000) + 11644473600000n) * 10000n),
  },
  owners: [engine.id],
}

test('the Windows fork belongs to this isolated desktop session and its exact loopback listener', () => {
  assertWindowsTarget(snapshot, target)
  const cmd = `"${exe.toUpperCase()}" ${engineFlags.join(' ')} "${entry}"`
  assertWindowsTarget({ ...snapshot, engine: { ...snapshot.engine, command: cmd } }, target)
})

test('recovery identity preserves all fields and rejects malformed or ambiguous proofs', () => {
  const b64 = (text: string) => Buffer.from(text).toString('base64')
  const fields = [snapshot.browser, snapshot.engine].flatMap((item) => [
    item.pid,
    item.parent,
    b64(item.exe),
    b64(item.command),
    item.time,
  ])
  const raw = [...fields, engine.id].join('|')
  const proof = decodeIdentity(raw)
  assert.deepEqual(proof, snapshot)
  assertWindowsTarget(proof, target)
  for (const broken of [
    `${raw}|`,
    raw.slice(raw.indexOf('|') + 1),
    raw.replace(b64(exe), 'bad!'),
    raw.replace(b64(exe), '/w=='),
    `0${raw}`,
  ]) {
    assert.throws(() => decodeIdentity(broken))
  }
  assert.throws(() => assertWindowsTarget(decodeIdentity(`${raw},${engine.id}`), target))
  assert.throws(() => assertWindowsTarget(decodeIdentity(raw.replace(b64(exe), b64(`${exe}.old`))), target))
})

test('Windows can serialize identity with module autoload disabled', {
  skip: process.platform !== 'win32',
}, () => {
  const row = (p: typeof snapshot.browser) =>
    `[ordered]@{pid=${p.pid};parent=${p.parent};exe='${p.exe}';command='${p.command}';time='${p.time}'}`
  const command = `
$ErrorActionPreference = 'Stop'
$PSModuleAutoLoadingPreference = 'None'
$browser = ${row(snapshot.browser)}
$engine = ${row(snapshot.engine)}
$owners = @(${engine.id})
${encodeIdentity}
[Console]::WriteLine($proof)`
  const shell = path.join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32/WindowsPowerShell/v1.0/powershell.exe'
  )
  const result = spawnSync(
    shell,
    ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', command],
    {
      env: inspectionEnvironment(),
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
    }
  )
  if (result.error) throw result.error
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(decodeIdentity(result.stdout.trim()), snapshot)
})

test('the first Windows exit requires the initial process, then a newer fork from the same parent', () => {
  const next = { ...snapshot.engine, pid: network.id + 1, time: String(BigInt(snapshot.engine.time) + 1n) }
  const restarted = { ...snapshot, engine: next, owners: [next.pid] }
  assertWindowsGeneration(snapshot, snapshot, 0)
  assertWindowsGeneration(snapshot, restarted, 1)
  assert.throws(() => assertWindowsGeneration(snapshot, restarted, 0))
  assert.throws(() => assertWindowsGeneration(snapshot, snapshot, 1))
  const recycled = { ...snapshot, engine: { ...snapshot.engine, time: next.time } }
  for (const generation of [0, 1] as const)
    assert.throws(() => assertWindowsGeneration(snapshot, recycled, generation))
  const stale = { ...restarted, engine: { ...next, time: snapshot.engine.time } }
  assert.throws(() => assertWindowsGeneration(snapshot, stale, 1))
  const replacement = { ...restarted, browser: { ...snapshot.browser, time: next.time } }
  assert.throws(() => assertWindowsGeneration(snapshot, replacement, 1))
})

test('reject unrelated, recycled and ambiguous Windows process identities', () => {
  for (const change of [
    { pid: browser.id },
    { pid: process.pid },
    { parent: network.id },
    { exe: `${exe}.old` },
    { time: '0' },
    { time: 'not a timestamp' },
    { time: String(BigInt(snapshot.browser.time) - 1n) },
    { command: `"${exe}" ${engineFlags.join(' ')} "${entry}.old"` },
    { command: `"${exe}" ${engineFlags.join(' ')} "${entry}" --extra` },
    { command: `"${exe}" --optimize-for-size "${entry}"` },
    { command: `"${exe}" "--type=renderer" "${entry}"` },
    { command: `"${exe}" "${entry}"` },
    { command: null },
  ]) {
    const engine = { ...snapshot.engine, ...change }
    assert.throws(() => assertWindowsTarget({ ...snapshot, engine }, target))
  }
  for (const change of [
    { parent: network.id },
    { pid: network.id },
    { exe: `${exe}.other` },
    { time: '12345' },
    { command: `"${exe}" --user-data-dir=production` },
  ]) {
    const browser = { ...snapshot.browser, ...change }
    assert.throws(() => assertWindowsTarget({ ...snapshot, browser }, target))
  }
  for (const owners of [[], [browser.id], [engine.id, engine.id], [engine.id, network.id]])
    assert.throws(() => assertWindowsTarget({ ...snapshot, owners }, target))
  for (const port of [0, -1, 65536, 1.5, Number.NaN])
    assert.throws(() => assertWindowsTarget(snapshot, { ...target, port }))
  for (const invalid of [null, undefined, {}, { browser: snapshot.browser }, []])
    assert.throws(() => assertWindowsTarget(invalid, target))
})

test('recovery inspection can only resolve tools and providers inside the Windows system tree', {
  skip: process.platform !== 'win32',
}, () => {
  const env = inspectionEnvironment()
  const system = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
  const home = path.join(system, 'WindowsPowerShell/v1.0')
  assert.deepEqual(env.PATH.split(';'), [system, path.join(system, 'Wbem'), home])
  assert.equal(env.PSModulePath, path.join(home, 'Modules'))
  assert.equal(env.PATHEXT, '.EXE')
  assert.equal('NEKO_VERIFY_PROOF' in env, false)
})

test('Windows recovery checks can resolve the owner of their own listener in the restricted shell', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const server = createServer((socket) => socket.destroy())
  t.after(() => {
    server.close()
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const command = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
  ${listenerOwners}
[Console]::WriteLine(($owners -join ','))
`
  const shell = path.join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32/WindowsPowerShell/v1.0/powershell.exe'
  )
  const result = spawnSync(
    shell,
    ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', command],
    {
      input: '\n',
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
      env: { ...inspectionEnvironment(), NEKO_VERIFY_PORT: String(address.port) },
    }
  )
  if (result.error) throw result.error
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), String(process.pid))
})
