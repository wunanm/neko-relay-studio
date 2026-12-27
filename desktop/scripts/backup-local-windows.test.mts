import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

const script = (name: string) => path.join(import.meta.dirname, name)
const read = (file: string) => fs.readFileSync(file, 'utf8')
const sha = (text: string) => createHash('sha256').update(text).digest('hex')
function save(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

function runProcess(
  command: string,
  args: string[],
  options: import('node:child_process').SpawnSyncOptionsWithStringEncoding
) {
  return new Promise<{ status: number; stdout: string; stderr: string }>((resolve, reject) => {
    execFile(command, args, options, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number') return reject(error)
      resolve({
        status: typeof error?.code === 'number' ? error.code : 0,
        stdout: String(stdout),
        stderr: String(stderr),
      })
    })
  })
}
function fixture(t: import('node:test').TestContext) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'neko 备份-')))
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 }))
  const backup = path.join(base, 'Backups', 'before-v6.1.0-check_01')
  save(path.join(base, 'App', 'neko.exe'), 'fixture')
  save(path.join(base, 'App', 'packages', 'keep'), 'included')
  save(path.join(base, 'UserData', 'other', 'packages', 'keep'), 'user')
  save(path.join(base, 'UserData', 'maintenance', 'settings.json'), '{}')
  fs.mkdirSync(path.join(base, 'UserData', 'empty'))
  save(path.join(backup, 'dock_config.json'), 'unchanged')
  save(path.join(backup, 'Neko Relay Studio.lnk'), 'shortcut')
  async function audit(action: string, target = backup) {
    const result = await runProcess(
      process.execPath,
      [script('../../.dist-node/desktop/scripts/backup-check.mjs'), action, base, target],
      {
        encoding: 'utf8',
        windowsHide: true,
      }
    )

    return result
  }
  async function run(verify = false, processState = 'idle', target = backup) {
    // Direct only the process lookup to a fixture. Never depend on whether a
    // developer has an unrelated, sandboxed Neko process open during the test.
    const result = await runProcess(
      'pwsh.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        String.raw`
          function Get-Process {
            if ($env:TEST_PROCESS_STATE -eq 'running') {
              [pscustomobject]@{ProcessName='neko';Path=(Join-Path $env:TEST_BASE 'App\neko.exe')}
            } elseif ($env:TEST_PROCESS_STATE -eq 'unknown') {
              [pscustomobject]@{ProcessName='neko';Path=$null}
            }
          }
          & $env:TEST_SCRIPT -Base $env:TEST_BASE -Backup $env:TEST_BACKUP -VerifyOnly:($env:TEST_VERIFY -eq 'true')
        `,
      ],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 45000,
        env: {
          ...process.env,
          TEST_SCRIPT: script('backup-local-windows.ps1'),
          TEST_BASE: base,
          TEST_BACKUP: target,
          TEST_VERIFY: String(verify),
          TEST_PROCESS_STATE: processState,
        },
      }
    )

    if (processState === 'idle' || verify) assert.equal(result.status, 0, result.stderr || result.stdout)
    else {
      assert.notEqual(result.status, 0)
      assert.match(result.stderr, /Close Neko|Cannot verify/)
    }
  }
  return { base, backup, audit, run }
}

if (process.platform === 'win32') {
  test('Windows backup reuses the installer only across completed backups and keeps manifests independent', async (t) => {
    const { base, backup, run } = fixture(t)
    const second = path.join(base, 'Backups', 'before-v6.1.1-next')
    const name = 'Neko-Relay-Studio-6.0.1-win-x64.exe'
    const content = 'installer'
    const sha256 = sha(content)
    const installer = (root: string) => path.join(root, 'UserData', 'maintenance', 'packages', sha256, name)
    const sidecar = (root: string) => `${installer(root)}.update.json`
    const payload = JSON.stringify({
      product: 'neko-relay-studio',
      platform: 'win32-x64',
      version: '6.0.1',
      name,
      sha256,
      size: content.length,
    })
    save(installer(base), content)
    save(sidecar(base), JSON.stringify({ payload, signature: 'fixture' }))
    await run()
    await run(false, 'idle', second)
    const id = (file: string) => fs.statSync(file, { bigint: true }).ino
    assert.equal(id(installer(backup)), id(installer(second)))
    assert.notEqual(id(installer(base)), id(installer(second)))
    assert.notEqual(id(sidecar(backup)), id(sidecar(second)))
    save(installer(base), 'later')
    fs.unlinkSync(installer(backup))
    await run(true, 'idle', second)
    assert.equal(read(installer(second)), content)
  })
  test('Windows full backup preserves non-cache packages and accepts immutable offline verification', async (t) => {
    const { base, backup, audit, run } = fixture(t)
    await run()
    const index = path.join(backup, 'UserData-sha256.json')
    const records = JSON.parse(read(index))
    assert.ok(
      records.some(
        (record: { name: string; sha256: string }) =>
          record.name === 'other\\packages\\keep' && record.sha256 === sha('user')
      )
    )
    assert.ok(fs.statSync(path.join(backup, 'UserData', 'empty')).isDirectory())
    assert.equal(read(path.join(backup, 'App', 'packages', 'keep')), 'included')
    assert.equal(read(path.join(backup, 'dock_config.json')), 'unchanged')
    assert.ok(!fs.existsSync(path.join(backup, 'counts.json')))
    const stamp = fs.statSync(index, { bigint: true }).mtimeNs
    save(path.join(base, 'App', 'neko.exe'), 'later version')
    await run(true, 'running')
    assert.equal(fs.statSync(index, { bigint: true }).mtimeNs, stamp)
    assert.notEqual((await audit('preflight')).status, 0)
    save(path.join(backup, 'App', 'extra'), 'extra')
    assert.notEqual((await audit('verify')).status, 0)
    fs.unlinkSync(path.join(backup, 'App', 'extra'))
    save(path.join(backup, 'UserData', 'other', 'packages', 'keep'), 'edited')
    assert.notEqual((await audit('verify')).status, 0)
  })

  test('Windows backup rejects unknown contents, pending switches, redirects and caller-controlled paths', async (t) => {
    const { base, backup, audit, run } = fixture(t)
    await run(false, 'running')
    await run(false, 'unknown')
    const parent = path.dirname(backup)
    for (const target of [
      path.join(base, 'App'),
      path.join(parent, 'other'),
      path.join(backup, 'before-v1.2.3-nested'),
      `${parent}\\..\\Backups\\before-v1.2.3-aliased`,
    ]) {
      assert.notEqual((await audit('preflight', target)).status, 0)
    }
    save(path.join(backup, 'unknown'), 'keep me')
    assert.notEqual((await audit('preflight')).status, 0)
    assert.equal(read(path.join(backup, 'unknown')), 'keep me')
    fs.unlinkSync(path.join(backup, 'unknown'))
    const settings = path.join(base, 'UserData', 'maintenance', 'settings.json')
    save(settings, '{"pending":{}}')
    assert.notEqual((await audit('preflight')).status, 0)
    save(settings, '{}')
    const ready = await audit('preflight')
    assert.equal(ready.status, 0, ready.stderr)
    const redirect = path.join(parent, 'before-v1.2.3-link')
    fs.symlinkSync(backup, redirect, 'junction')
    assert.notEqual((await audit('preflight', redirect)).status, 0)
    fs.symlinkSync(backup, path.join(base, 'UserData', 'redirect'), 'junction')
    assert.notEqual((await audit('preflight')).status, 0)
  })

  test('Windows snapshot refuses live hard links and partial or mismatched copies before publishing either manifest', async (t) => {
    const { base, backup, audit } = fixture(t)
    fs.mkdirSync(path.join(backup, 'App'))
    const exe = path.join(backup, 'App', 'neko.exe')
    fs.linkSync(path.join(base, 'App', 'neko.exe'), exe)
    assert.notEqual((await audit('snapshot')).status, 0)
    fs.unlinkSync(exe)
    for (const part of ['App', 'UserData'])
      await fs.promises.cp(path.join(base, part), path.join(backup, part), { recursive: true })
    save(path.join(backup, 'UserData', 'other', 'packages', 'keep'), 'different')
    assert.notEqual((await audit('snapshot')).status, 0)
    for (const part of ['App', 'UserData'])
      assert.ok(!fs.existsSync(path.join(backup, `${part}-sha256.json`)))
  })
}
