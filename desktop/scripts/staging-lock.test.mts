import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { createStage, retireStage, sweepStages } from './staging-cleanup.mjs'

// Hold an ordinary, readable file without FILE_SHARE_DELETE. Closing the input
// pipe releases the lock even if the test process exits unexpectedly.
async function withWindowsLock(file: string, exercise: () => Promise<unknown>) {
  const shell = path.join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  )
  const command = `
    $ErrorActionPreference = 'Stop'
    $file = [IO.File]::Open($env:NEKO_STAGE_LOCK, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    try {
      [Console]::WriteLine('READY')
      [Console]::Out.Flush()
      [void][Console]::ReadLine()
    } finally {
      $file.Dispose()
    }
  `
  const child = spawn(
    shell,
    ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', command],
    {
      windowsHide: true,
      timeout: 90000,
      env: { ...process.env, NEKO_STAGE_LOCK: file },
    }
  )
  const closed = once(child, 'close')
  const lines = createInterface({ input: child.stdout })
  let errors = ''
  child.stderr.on('data', (chunk) => {
    errors += chunk
  })
  try {
    const ready = await Promise.race([once(lines, 'line'), closed])
    assert.equal(ready[0], 'READY', errors || 'PowerShell exited before acquiring the file lock')
    await exercise()
    assert.equal(child.exitCode, null, 'the lock must still be held after retirement')
  } finally {
    child.stdin.end()
    lines.close()
    const [code] = await closed
    assert.equal(code, 0, errors || 'PowerShell did not release the file cleanly')
  }
}

test('staging / a locked Electron DLL is reclaimed after the owner releases it', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'neko-stage-lock-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const desktop = path.join(root, 'desktop')
  const dist = path.join(desktop, 'node_modules', 'electron', 'dist')
  await mkdir(dist, { recursive: true })
  await mkdir(path.join(desktop, 'build'))
  const source = path.join(dist, 'ffmpeg.dll')
  const content = 'isolated staging test data'
  await writeFile(source, content)
  const stage = await createStage(desktop)
  const copy = path.join(stage.dir, 'ffmpeg.dll')
  await copyFile(source, copy)
  if (process.platform === 'win32') {
    await withWindowsLock(copy, async () => {
      assert.equal(await retireStage(desktop, stage), false)
      assert.equal(await readFile(copy, 'utf8'), content)
    })
  } else {
    assert.equal(await retireStage(desktop, stage), true)
  }
  assert.deepEqual(await sweepStages(desktop), [])
  await assert.rejects(stat(stage.dir), { code: 'ENOENT' })
  assert.equal(await readFile(source, 'utf8'), content)
  assert.deepEqual(await sweepStages(desktop), [])
})
