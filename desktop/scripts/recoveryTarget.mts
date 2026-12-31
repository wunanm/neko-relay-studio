import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { engineFlags } from '../engineTransport.mts'

type ProcessRow = { id: number; type: string }

function assertIds(browser: number | undefined, engine: number) {
  assert.ok(browser && Number.isSafeInteger(browser) && browser > 1 && browser !== process.pid)
  assert.ok(Number.isSafeInteger(engine) && engine > 1 && engine !== process.pid && engine !== browser)
}

export function assertRecoveryTarget(rows: ProcessRow[], browser: number | undefined, engine: number) {
  assertIds(browser, engine)
  assert.deepEqual(
    rows.filter((row) => row.id === browser).map((row) => row.type),
    ['browser']
  )
  // CDP uses Chromium's metrics_name for child processes, not Electron's display name or generic type.
  assert.deepEqual(
    rows.filter((row) => row.id === engine).map((row) => row.type),
    ['node.mojom.NodeService']
  )
}

type Target = {
  browser: number
  engine: number
  exe: string
  entry: string
  args: string[]
  launched: number
  port: number
}
type Identity = { pid: number; parent: number; exe: string; command: string; time: string }
type Proof = { browser: Identity; engine: Identity; owners: number[] }

function checkTarget(target: Target) {
  assertIds(target.browser, target.engine)
  assert.ok(Number.isInteger(target.port) && target.port > 0 && target.port <= 65535)
  assert.ok(Number.isSafeInteger(target.launched) && target.launched > 0)
  assert.ok(path.win32.isAbsolute(target.exe) && path.win32.isAbsolute(target.entry))
  assert.equal(path.win32.basename(target.entry), 'engineProcess.mjs')
}

function checkImage(row: Identity, args: string[], pid: number, parent: number) {
  assert.equal(row.pid, pid)
  assert.equal(row.parent, parent)
  assert.equal(row.exe.toLowerCase(), args[0].toLowerCase())
  // Only the known, simple launcher arguments are accepted. Reject all additional
  // switches, ambiguous quoting or a command where the expected entry is a substring.
  const parts = row.command.match(/"[^"]*"|[^\s"]+/g)
  assert.ok(parts && parts.join(' ') === row.command && parts.length === args.length)
  assert.ok(parts.every((item, i) => item.replace(/^"|"$/g, '').toLowerCase() === args[i].toLowerCase()))
  assert.ok(typeof row.time === 'string' && /^\d{17,18}$/.test(row.time))
  return BigInt(row.time)
}

export function assertWindowsTarget(value: unknown, target: Target): asserts value is Proof {
  checkTarget(target)
  const proof = value as Proof
  assert.ok(proof?.browser && proof.engine)
  const desktop = checkImage(proof.browser, [target.exe, ...target.args], target.browser, process.pid)
  const engine = checkImage(
    proof.engine,
    [target.exe, ...engineFlags, target.entry],
    target.engine,
    target.browser
  )
  // Windows FILETIME is measured in 100 ns ticks from 1601. Retain the exact
  // value for identity checks, allowing clock granularity only at the JS boundary.
  const ticks = (ms: number) => (BigInt(ms) + 11644473600000n) * 10000n
  assert.ok(
    desktop >= ticks(target.launched - 1000) && engine >= desktop && engine <= ticks(Date.now() + 1000)
  )
  assert.deepEqual(proof.owners, [target.engine])
}

// The Windows engine is a standalone Node child and does not appear in CDP.
// A first invocation can only inspect. Only a fresh, identical OS snapshot on
// held process handles can authorize a simulated crash in the second invocation.
export const listenerOwners = String.raw`$pattern = '^\s*TCP\s+127\.0\.0\.1:' + [int]$env:NEKO_VERIFY_PORT + '\s+0\.0\.0\.0:0\s+.+?\s+(\d+)\s*$'
  $owners = @(& ([IO.Path]::Combine([Environment]::SystemDirectory, 'netstat.exe')) -ano -p TCP |
    ForEach-Object { if ($_ -match $pattern) { [int]$Matches[1] } })
  if ($LASTEXITCODE -ne 0) { throw 'Cannot verify loopback owner' }`

// Keep the critical section independent of PowerShell module discovery.
// Each variable-length field is strict UTF-8 in a delimiter-safe alphabet.
export const encodeIdentity = `
  $utf8 = [Text.UTF8Encoding]::new($false, $true)
  $fields = foreach ($item in @($browser, $engine)) {
    [string]$item.pid
    [string]$item.parent
    [Convert]::ToBase64String($utf8.GetBytes([string]$item.exe))
    [Convert]::ToBase64String($utf8.GetBytes([string]$item.command))
    [string]$item.time
  }
  $proof = ($fields -join '|') + '|' + ($owners -join ',')`

export function decodeIdentity(raw: string): Proof {
  const fields = raw.split('|')
  assert.equal(fields.length, 11)
  function pid(s: string) {
    assert.ok(/^[1-9]\d*$/.test(s) && Number.isSafeInteger(Number(s)))
    return Number(s)
  }
  function field(s: string) {
    const bytes = Buffer.from(s, 'base64')
    assert.ok(bytes.length && bytes.toString('base64') === s)
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  }
  const row = (i: number) => ({
    pid: pid(fields[i]),
    parent: pid(fields[i + 1]),
    exe: field(fields[i + 2]),
    command: field(fields[i + 3]),
    time: fields[i + 4],
  })
  return { browser: row(0), engine: row(5), owners: fields[10].split(',').map(pid) }
}

const inspect = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::WriteLine('probe handles')
$expected = $env:NEKO_VERIFY_PROOF
$b = [Diagnostics.Process]::GetProcessById([int]$env:NEKO_VERIFY_BROWSER)
$e = [Diagnostics.Process]::GetProcessById([int]$env:NEKO_VERIFY_ENGINE)
function Get-TargetIdentity($p, $role) {
  [Console]::WriteLine('probe ' + $role)
  $row = [wmi]('Win32_Process.Handle="' + $p.Id + '"')
  if ($row.ProcessId -ne $p.Id -or $p.HasExited) { throw 'Missing process' }
  if ($p.MainModule.FileName -ine $row.ExecutablePath) { throw 'Inconsistent image' }
  [ordered]@{pid=$row.ProcessId; parent=$row.ParentProcessId; exe=$row.ExecutablePath
    command=$row.CommandLine; time=$p.StartTime.ToFileTimeUtc().ToString()}
}
try {
  [void]$b.Handle
  [void]$e.Handle
  $browser = Get-TargetIdentity $b 'browser'
  $engine = Get-TargetIdentity $e 'engine'
  [Console]::WriteLine('probe listener')
  ${listenerOwners}
  [Console]::WriteLine('probe proof')
  ${encodeIdentity}
  if ($b.HasExited -or $e.HasExited) { throw 'Process already exited' }
  if (!$expected) { [Console]::WriteLine($proof) }
  else {
    $current = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($proof))
    if (![String]::Equals($expected,$current,[StringComparison]::Ordinal)) { throw 'Process changed' }
    if ($b.HasExited -or $e.HasExited) { throw 'Process already exited' }
    $e.Kill()
    if (!$e.WaitForExit(10000)) { throw 'Engine did not exit' }
    [Console]::WriteLine('exited')
  }
} finally {
  $b.Dispose()
  $e.Dispose()
}
`

const system = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
const windowsHome = path.join(system, 'WindowsPowerShell/v1.0')
export function inspectionEnvironment() {
  return {
    SystemRoot: process.env.SystemRoot,
    windir: process.env.windir,
    USERPROFILE: process.env.USERPROFILE,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    PATH: [system, path.join(system, 'Wbem'), windowsHome].join(';'),
    // Windows PowerShell otherwise treats even an absolute netstat.exe path as a document.
    PATHEXT: '.EXE',
    PSModulePath: path.join(windowsHome, 'Modules'),
  }
}

function inspectWindows(target: Target, verified = '') {
  assert.equal(process.platform, 'win32')
  checkTarget(target)
  const child = spawnSync(
    path.join(windowsHome, 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', inspect],
    {
      cwd: windowsHome,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      encoding: 'utf8',
      timeout: 30000,
      env: {
        ...inspectionEnvironment(),
        NEKO_VERIFY_BROWSER: String(target.browser),
        NEKO_VERIFY_ENGINE: String(target.engine),
        NEKO_VERIFY_PORT: String(target.port),
        NEKO_VERIFY_PROOF: verified,
      },
    }
  )
  const lines = (child.stdout ?? '').trim().split(/\r?\n/)
  const stages = ['handles', 'browser', 'engine', 'listener', 'proof']
  let stage = 'launch'
  for (const next of stages) {
    if (lines[0] !== `probe ${next}`) break
    stage = next
    lines.shift()
  }
  if (child.error) throw Error(`Windows engine inspection stopped at ${stage}`, { cause: child.error })
  if (child.status !== 0 || child.stderr.trim())
    throw Error(`Windows engine check failed at ${stage}: ${child.stderr.split(/\r?\n/)[0].slice(0, 160)}`)
  assert.equal(stage, 'proof')
  assert.equal(lines.length, 1)
  return lines[0]
}

function readIdentity(target: Target) {
  const raw = inspectWindows(target)
  const proof = decodeIdentity(raw)
  assertWindowsTarget(proof, target)
  return { proof, raw }
}

export function verifyWindowsEngine(target: Target) {
  return readIdentity(target).proof
}

export function assertWindowsGeneration(first: Proof, current: Proof, index: 0 | 1) {
  assert.deepEqual(current.browser, first.browser)
  if (index === 0) assert.deepEqual(current.engine, first.engine)
  else {
    assert.equal(index, 1)
    assert.notEqual(current.engine.pid, first.engine.pid)
    assert.ok(BigInt(current.engine.time) > BigInt(first.engine.time))
  }
}

export function simulateWindowsEngineExit(target: Target, first: Proof, index: 0 | 1) {
  const { proof, raw } = readIdentity(target)
  assertWindowsGeneration(first, proof, index)
  assert.equal(inspectWindows(target, Buffer.from(raw).toString('base64')), 'exited')
}
