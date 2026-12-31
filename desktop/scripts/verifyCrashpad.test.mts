import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  crashpadPipeObserver,
  standaloneEnvironment,
  terminalVerificationEnv,
  watchInstalledLaunch,
} from './verifyCrashpad.mts'

test('standalone app launches are outside their host Electron session and Node mode', () => {
  const base = { Path: 'fixture', ELECTRON_ENABLE_LOGGING: '1' }
  const child = standaloneEnvironment({
    ...base,
    CHROME_CRASHPAD_PIPE_NAME: 'foreign',
    ELECTRON_RUN_AS_NODE: '1',
  })
  assert.deepEqual(child, base)
  assert.deepEqual(standaloneEnvironment(child), child)
})

test('the standalone Windows PTY check ignores foreign Crashpad pipes without mutating its parent', () => {
  const parent = Object.freeze({
    CHROME_CRASHPAD_PIPE_NAME: 'foreign',
    Chrome_Crashpad_Pipe_Name: 'duplicate',
    electron_run_as_node: '0',
    ELECTRON_ENABLE_LOGGING: '1',
    CHROME_CRASHPAD_PIPE_NAME_EXTRA: 'keep',
    NEKO_HOME: 'isolated',
    Path: 'fixture',
  })
  assert.deepEqual(terminalVerificationEnv(parent), {
    ELECTRON_RUN_AS_NODE: '1',
    ELECTRON_ENABLE_LOGGING: '1',
    CHROME_CRASHPAD_PIPE_NAME_EXTRA: 'keep',
    NEKO_HOME: 'isolated',
    Path: 'fixture',
  })
  assert.equal(parent.CHROME_CRASHPAD_PIPE_NAME, 'foreign')
})

const line = String.raw`[1230/164233.200:ERROR:third_party\crashpad\crashpad\util\win\registration_protocol_win.cc:136] TransactNamedPipe: 管道的另一端上无任何进程。 (0xE9)`

test('Studio catches a registration error once even across arbitrary stderr chunk boundaries', () => {
  const bytes = Buffer.from(line)
  for (let i = 0; i <= bytes.length; i++) {
    let calls = 0
    const observe = crashpadPipeObserver(() => calls++)
    observe(bytes.subarray(0, i))
    observe(bytes.subarray(i))
    assert.equal(calls, 1, String(i))
    observe(line)
    assert.equal(calls, 1)
  }
})

test('unrelated pipe errors on separate lines do not trigger the Crashpad check', () => {
  let calls = 0
  const observe = crashpadPipeObserver(() => calls++)
  observe(line.replace('0xE9', '0x6D'))
  observe('\r\nOther TransactNamedPipe: (0xE9)\n')
  observe('Crashpad is running\nTransactNamedPipe: (0xE9)\n')
  assert.equal(calls, 0)
})

test('a long Chromium message cannot push the registration prefix out of the observer', () => {
  let calls = 0
  const observe = crashpadPipeObserver(() => calls++)
  const extended = line.replace('TransactNamedPipe', `${'x'.repeat(70000)}TransactNamedPipe`)
  for (let i = 0; i < extended.length; i += 127) observe(extended.slice(i, i + 127))
  assert.equal(calls, 1)
})

test('verification fails for either channel but never combines stdout and stderr', () => {
  const fixture = `
    import { PassThrough } from 'node:stream'
    import { watchCrashpad } from ${JSON.stringify(import.meta.url.replace('.test.', '.'))}
    const out = new PassThrough(), err = new PassThrough()
    watchCrashpad('fixture', out, err)
    const line = ${JSON.stringify(line)}
    const split = line.indexOf('TransactNamedPipe')
    const channel = process.argv[1]
    const target = channel === 'stderr' ? err : out
    target.write(line.slice(0,split))
    const rest = channel === 'separate' ? err : target
    rest.write(line.slice(split))
    out.end()
    err.end()
  `
  for (const channel of ['separate', 'stdout', 'stderr']) {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', fixture, channel], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 10000,
    })
    assert.equal(child.status, channel === 'separate' ? 0 : 1, child.stderr)
    if (channel !== 'separate') assert.match(child.stderr, /\[fixture\] Crashpad registration failed.*0xE9/)
  }
})

test('standalone PTY smoke fails on either channel even on exit zero, without swallowing output', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'neko-pty-check-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const script = path.join(dir, 'smoke.mjs')
  const fixture = `
    import { verifyTerminal } from ${JSON.stringify(import.meta.url.replace('.test.', '.'))}
    await verifyTerminal(process.execPath, process.argv[1])
  `
  async function smoke(out: string, err: string, code = 0) {
    await writeFile(
      script,
      `
      if (process.env.CHROME_CRASHPAD_PIPE_NAME || process.env.ELECTRON_RUN_AS_NODE !== '1') process.exit(88)
      process.stdout.write(${JSON.stringify(out)})
      process.stderr.write(${JSON.stringify(err)})
      process.exitCode = ${code}
    `
    )
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', fixture, script], {
      env: { ...process.env, CHROME_CRASHPAD_PIPE_NAME: 'external' },
      windowsHide: true,
      timeout: 10000,
      encoding: 'utf8',
    })
    assert.ifError(result.error)
    assert.ok(result.stdout.includes(out))
    assert.ok(result.stderr.includes(err))
    return result
  }
  const split = line.indexOf('TransactNamedPipe')
  const clean = await smoke(line.slice(0, split), line.slice(split))
  assert.equal(clean.status, 0, clean.stderr)
  assert.match(clean.stdout, /\[verify-terminal\] Crashpad stdout\/stderr checked/)
  for (const bad of [await smoke(line, ''), await smoke('PASS packaged shell', line)]) {
    assert.equal(bad.status, 1)
    assert.match(bad.stderr, /\[verify-terminal\] Crashpad registration failed/)
    assert.doesNotMatch(bad.stdout, /stdout\/stderr checked/)
  }
  const failed = await smoke('started', 'test failed', 7)
  assert.equal(failed.status, 1)
  assert.match(failed.stderr, /exit.*7/)
})

test('installed verification scans each Chromium log after close and keeps all three sources separate', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'neko-chromium-check-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  let count = 0
  async function launch(contents: string | null, out = '', err = '', code = 0) {
    const file = path.join(dir, `chromium-${++count}.log`)
    if (contents !== null) await writeFile(file, contents)
    const child = spawn(
      process.execPath,
      [
        '-e',
        `
      process.stdout.write(${JSON.stringify(out)})
      process.stderr.write(${JSON.stringify(err)})
      process.exitCode = ${code}
    `,
      ],
      { windowsHide: true }
    )
    const stop = watchInstalledLaunch(child, file)
    await once(child, 'close')
    return stop
  }
  const split = line.indexOf('TransactNamedPipe')
  await (await launch(line.slice(split), line.slice(0, split), ''))()
  const fileOnly = await launch('x'.repeat(65535) + line)
  await assert.rejects(fileOnly(), /Crashpad registration failed/)
  await fileOnly() // a second cleanup in finally must not replace a primary error
  await assert.rejects((await launch('', line))(), /Crashpad registration failed/)
  await assert.rejects((await launch('', '', line))(), /Crashpad registration failed/)
  await assert.rejects((await launch(null))(), { code: 'ENOENT' })
  await assert.rejects((await launch('', '', '', 7))(), /exit.*7/)
  await (await launch(''))()
})

test('a stopped live process is reaped before checking its log and restarting', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'neko-stop-check-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  for (const id of ['first', 'restart']) {
    const file = path.join(dir, `chromium-${id}.log`)
    const script = `
      require('node:fs').writeFileSync(process.argv[1], process.argv[2])
      console.log('ready')
      setTimeout(() => process.exit(99), 10000)
    `
    const child = spawn(process.execPath, ['-e', script, file, id === 'first' ? line : 'ok'], {
      windowsHide: true,
    })
    let closed = false
    child.once('close', () => {
      closed = true
    })
    const stop = watchInstalledLaunch(child, file)
    await once(child.stdout, 'data')
    if (id === 'first') await assert.rejects(stop(), /Crashpad registration failed/)
    else await stop()
    assert.ok(closed && child.killed)
    await stop()
  }
})

test('a failed spawn is retained even when the Chromium file was not created', async (t) => {
  // A non-directory parent makes POSIX spawn throw ENOTDIR before a child exists.
  const dir = await mkdtemp(path.join(tmpdir(), 'neko-missing-launch-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const missing = path.join(dir, 'absent.exe')
  const child = spawn(missing, [], { windowsHide: true })
  const stop = watchInstalledLaunch(child, `${missing}.log`)
  await assert.rejects(stop(), { code: 'ENOENT', path: missing, syscall: `spawn ${missing}` })
  await stop()
})
