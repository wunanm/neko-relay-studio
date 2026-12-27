// Windows prebuilt handoff. The cold benchmark stays separate and unchanged.
// Use the same 5,000-file fixture. Keep preparation, Git validation and the
// member process startup visible, outside the measured claim.
import assert from 'node:assert/strict'
import { fork, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { lstat, mkdir, mkdtemp, readdir, realpath, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { captureBaseline } from '../backend/src/orchestration/workspace/baseline.mts'
import { privateGit } from '../backend/src/orchestration/workspace/gitSandbox.mts'
import { readRecord } from '../backend/src/orchestration/workspace/journal.mts'
import {
  prepareMemberWorkspace,
  type WorkspaceGrant,
} from '../backend/src/orchestration/workspace/prepared.mts'
import { required } from '../backend/src/required.mts'

async function receiver() {
  const send = required(process.send?.bind(process), 'IPC')
  const timer = setTimeout(() => process.exit(1), 60000)
  const [start] = await once(process, 'message')
  assert.deepEqual(Object.keys(start).sort(), ['order', 'token'])
  const { order, token } = start
  const next = once(process, 'message')
  send({ ready: token, order })
  const [input] = await next
  assert.deepEqual(Object.keys(input).sort(), ['baseCommit', 'id', 'inode', 'order', 'root', 'token'])
  assert.equal(input.token, token)
  assert.deepEqual(input.order, order)
  const { root, id, inode, baseCommit } = input
  assert.match(id, /^w-[a-zA-Z0-9]{6}$/)
  assert.equal(path.basename(root), id)
  assert.equal(await realpath(root), root)
  const info = await lstat(root, { bigint: true })
  assert(info.isDirectory() && String(info.ino) === inode)
  const [head, data] = await Promise.all([
    readFile(path.join(root, '.git', 'HEAD'), 'utf8'),
    readFile(path.join(root, 'module-0', 'entry-0.js'), 'utf8'),
  ])
  assert.equal(head, `${baseCommit}\n`)
  assert.equal(data, 'export const value = 0\n')
  assert.equal(String((await lstat(root, { bigint: true })).ino), inode)
  clearTimeout(timer)
  send({ verified: token, id, order }, (error: Error | null) => {
    if (error) throw error
    process.disconnect?.()
  })
}

async function reply(child: ChildProcess, exit: Promise<number | null>) {
  return Promise.race([
    once(child, 'message').then(([m]) => m),
    exit.then((code) => {
      throw Error(`Member exited: ${code}`)
    }),
  ])
}

async function measure() {
  assert.equal(process.platform, 'win32')
  const files = 5000
  const thresholdMs = 150
  const runs = 8
  const parent = await realpath(tmpdir())
  const root = await mkdtemp(path.join(parent, 'neko-prepared-'))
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

  const samples: { preparationMs: number; claimMs: number }[] = []
  try {
    await fixture()
    const captureStart = performance.now()
    const receipt = required(await captureBaseline(project, store), 'benchmark snapshot')
    const captureMs = ms(captureStart)
    console.log('Baseline captured in', captureMs, 'ms')
    const ids = new Set<string>()
    for (let i = 0; i < runs; i++) {
      const start = performance.now()
      const token = randomUUID()
      const order = { taskId: 'benchmark', memberId: `member-${i}`, nodeId: 'edit', attemptId: randomUUID() }
      const child = fork(import.meta.filename, ['receiver'], {
        windowsHide: true,
        execArgv: [],
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
        timeout: 65000,
        env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
      })
      const exit = new Promise<number | null>((resolve, reject) => {
        child.once('exit', resolve)
        child.once('error', reject)
      })
      const grant: WorkspaceGrant = {
        ...order,
        callId: randomUUID(),
        project,
        store,
        workspaces,
        receipt,
        planVersion: 1,
        planHash: 'fixture-plan',
        permissionsHash: 'fixture-permissions',
        signal: new AbortController().signal,
        authorized: () => child.connected,
      }
      let lease: Awaited<ReturnType<typeof prepareMemberWorkspace>>
      try {
        const ready = reply(child, exit)
        child.send({ order, token })
        assert.deepEqual(await ready, { ready: token, order })
        lease = required(await prepareMemberWorkspace(grant), 'prepared member')
        const preparationMs = ms(start)
        const request = performance.now()
        const member = await lease.claim(grant)
        const record = await readRecord(store, member.id, 0)
        assert.equal(record.taskId, order.taskId)
        assert.equal(record.memberId, order.memberId)
        const received = reply(child, exit)
        child.send({
          token,
          order,
          id: member.id,
          baseCommit: member.baseCommit,
          root: member.root,
          inode: record.inode,
        })
        assert.deepEqual(await received, { verified: token, id: member.id, order })
        const claimMs = ms(request)
        assert.equal(await exit, 0)
        assert.equal(member.mode, 'local-git')
        assert(!ids.has(member.id))
        ids.add(member.id)
        const entries = await readdir(member.root, { recursive: true, withFileTypes: true })
        assert.equal(entries.filter((e) => e.isFile() && e.name.endsWith('.js')).length, files)
        assert.equal(
          (await command(member.root, ['ls-files', '-z'])).toString().split('\0').length - 1,
          files
        )
        assert.equal((await command(member.root, ['status', '--porcelain'])).length, 0)
        assert.equal((await lstat(path.join(member.root, 'module-0', 'entry-0.js'))).nlink, 1)
        await command(member.root, ['fsck', '--full', '--strict'])
        await writeFile(path.join(member.root, 'module-0', 'entry-0.js'), 'changed\n')
        assert.equal(
          await readFile(path.join(project, 'module-0', 'entry-0.js'), 'utf8'),
          'export const value = 0\n'
        )
        await assert.rejects(lease.claim(grant), { code: 'PREPARED_REVOKED' })
        samples.push({ preparationMs, claimMs })
        console.log('Verified writable checkout', i + 1, JSON.stringify({ preparationMs, claimMs }))
      } finally {
        if (child.exitCode === null && !child.killed) child.kill()
        await exit
        await lease?.dispose()
      }
    }
    const passed = samples.length === runs && samples.every((sample) => sample.claimMs < thresholdMs)
    console.log(
      JSON.stringify({
        platform: process.platform,
        node: process.version,
        volume: path.parse(root).root,
        files,
        thresholdMs,
        captureMs,
        samples,
        passed,
      })
    )
    if (!passed) process.exitCode = 1
  } finally {
    if ((await realpath(root)) === root && path.dirname(root) === parent)
      await rm(root, { recursive: true, force: true, maxRetries: 5 })
  }
}
if (process.argv[2] === 'receiver' && process.connected) await receiver()
else await measure()
