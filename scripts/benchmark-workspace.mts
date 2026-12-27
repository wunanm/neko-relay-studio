import assert from 'node:assert/strict'
import { lstat, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { captureBaseline } from '../backend/src/orchestration/workspace/baseline.mts'
import { privateGit } from '../backend/src/orchestration/workspace/gitSandbox.mts'
import { createMemberWorkspace } from '../backend/src/orchestration/workspace/materialize.mts'
import { required } from '../backend/src/required.mts'

// Run from source with Node 22.18+. Every timed dispatch starts without a
// checkout, including warm samples. Only the authenticated baseline is reused.
const files = 5000
const thresholdMs = 150
const warmRuns = 3
const parent = await realpath(tmpdir())
const root = await mkdtemp(path.join(parent, 'neko-tree-'))
const project = path.join(root, 'project')
const store = path.join(root, 'base')
const workspaces = path.join(root, 'ws')
const command = privateGit('git')
const ms = (start: number) => Math.round((performance.now() - start) * 100) / 100

async function fixture() {
  for (const dir of [project, store, workspaces]) await mkdir(dir)
  await command(project, ['init', '--quiet', '--template=', '--initial-branch=main'])
  for (let batch = 0; batch < files; batch += 100) {
    const dir = path.join(project, `module-${batch}`)
    await mkdir(dir)
    await Promise.all(
      Array.from({ length: 100 }, (_, j) => {
        const id = batch + j
        return writeFile(path.join(dir, `entry-${id}.js`), `export const value = ${id}\n`, {
          flag: 'wx',
        })
      })
    )
  }
  await command(project, ['-c', 'core.autocrlf=false', 'add', '-A'])
  await command(project, [
    '-c',
    'user.name=Neko',
    '-c',
    'user.email=benchmark@neko.invalid',
    '-c',
    'commit.gpgSign=false',
    'commit',
    '--quiet',
    '-m',
    'synthetic fixture',
  ])
}

try {
  await fixture()
  const coldStart = performance.now()
  const receipt = required(await captureBaseline(project, store), 'benchmark snapshot')
  const captureMs = ms(coldStart)
  console.error('Baseline captured in', captureMs, 'ms')
  const samples: number[] = []
  let coldTotalMs = 0
  for (let i = 0; i <= warmRuns; i++) {
    const start = performance.now()
    const member = await createMemberWorkspace({ project, store, workspaces, receipt })
    samples.push(ms(start))
    if (i === 0) coldTotalMs = ms(coldStart)
    console.error('Fully verified checkout', i + 1, 'in', samples[i], 'ms')
    assert.equal(member.mode, 'local-git')
    const entries = await readdir(member.root, { recursive: true, withFileTypes: true })
    const actual = entries.filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
    assert.equal(actual.length, files)
    assert.equal((await command(member.root, ['ls-files', '-z'])).toString().split('\0').length - 1, files)
    assert.equal((await command(member.root, ['status', '--porcelain'])).length, 0)
    assert.equal((await lstat(path.join(member.root, 'module-0', 'entry-0.js'))).nlink, 1)
  }
  const warmMs = samples.slice(1)
  const passed = coldTotalMs < thresholdMs && samples.every((value) => value < thresholdMs)
  console.log(
    JSON.stringify({
      platform: process.platform,
      node: process.version,
      volume: path.parse(root).root,
      files,
      captureMs,
      coldCheckoutMs: samples[0],
      coldTotalMs,
      warmMs,
      warmMedianMs: warmMs.toSorted((a, b) => a - b)[Math.floor(warmRuns / 2)],
      thresholdMs,
      passed,
    })
  )
  if (!passed) process.exitCode = 1
} finally {
  if ((await realpath(root)) === root && path.dirname(root) === parent)
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
}
