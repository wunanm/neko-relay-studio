import assert from 'node:assert/strict'
import { unlinkSync, writeFileSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { type TestContext, test } from 'node:test'
import { required } from '../required.mts'
import { hostTools } from './hostTools.mts'
import { startNativePreparation } from './nativePreparation.mts'
import { callFixture, stepFixture, taskFixture } from './sparseFixture.mts'
import { captureBaseline } from './workspace/baseline.mts'
import { listMemberWorkspaces } from './workspace/checkpoint.mts'
import { privateGit } from './workspace/gitSandbox.mts'
import { readRecord } from './workspace/journal.mts'
import { canUseNativePool } from './workspace/nativePool.mts'
import { prepareMemberWorkspace, type WorkspaceGrant } from './workspace/prepared.mts'

async function fixture(t: TestContext, count = 3) {
  const dir = await mkdtemp(path.join(tmpdir(), 'neko-preparation-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 6 }))
  const project = path.join(dir, 'project')
  const store = path.join(dir, 'base')
  const workspaces = path.join(dir, 'ws')
  for (const folder of [project, store, workspaces]) await mkdir(folder)
  const git = hostTools(project).find('git')
  if (git) await privateGit(git)(project, ['init', '--quiet', '--template=', '--initial-branch=main'])
  await writeFile(path.join(project, '.env'), 'private material')
  await writeFile(path.join(project, 'unlisted'), 'excluded')
  await mkdir(path.join(project, '模块'))
  await Promise.all(
    Array.from({ length: count }, (_, i) =>
      writeFile(path.join(project, '模块', `entry-${i}`), `record ${i}\n`)
    )
  )
  const receipt = required(
    await captureBaseline(project, store, { protectedPaths: [path.join(project, 'unlisted')] }),
    'receipt'
  )
  const controller = new AbortController()
  const grant: WorkspaceGrant = {
    taskId: 'task',
    memberId: 'author',
    nodeId: 'edit',
    callId: 'call',
    attemptId: 'one',
    planVersion: 2,
    planHash: 'plan',
    permissionsHash: 'scoped',
    signal: controller.signal,
    authorized: () => true,
    project,
    store,
    workspaces,
    receipt,
    git: git ?? null,
  }
  const none = async () => {
    assert.deepEqual(await listMemberWorkspaces(grant), [])
    assert.deepEqual(await readdir(workspaces), [])
    assert(!(await readdir(store)).some((x) => x.startsWith('.pending-')))
  }
  async function prepare() {
    const lease = required(await prepareMemberWorkspace(grant), 'prepared')
    const [id] = await readdir(workspaces)
    assert.match(id, /^w-[A-Za-z0-9]{6}$/)
    assert.deepEqual(await listMemberWorkspaces(grant), [])
    return { lease, root: path.join(workspaces, id) }
  }
  return { grant, dir, controller, none, prepare }
}

test('preparation / unsupported and Git-less paths do not create an untracked checkout', async (t) => {
  const f = await fixture(t)
  assert.equal(await prepareMemberWorkspace({ ...f.grant, git: null }), undefined)
  assert.equal(await prepareMemberWorkspace(f.grant, 1024), undefined)
  if (process.platform !== 'win32' || !canUseNativePool)
    assert.equal(await prepareMemberWorkspace(f.grant), undefined)
  await f.none()
})

if (process.platform === 'win32' && canUseNativePool) {
  test('preparation / only one claim gets verified bytes, private Git and a recoverable revision', async (t) => {
    const { grant, prepare } = await fixture(t)
    const { lease, root } = await prepare()
    const [first, second] = await Promise.allSettled([lease.claim(grant), lease.claim(grant)])
    assert.equal(second.status, 'rejected')
    if (first.status === 'rejected') throw first.reason
    const member = first.value
    assert.equal(member.root, root)
    const record = await readRecord(grant.store, member.id, 0)
    assert.equal(record.taskId, grant.taskId)
    assert.equal(record.memberId, grant.memberId)
    for (const rel of ['.env', 'unlisted', '.git/objects/info/alternates', '.git/hooks'])
      await assert.rejects(lstat(path.join(root, rel)), { code: 'ENOENT' })
    const git = privateGit(required(grant.git, 'git'))
    assert.equal((await git(root, ['remote'])).length, 0)
    assert.equal((await git(root, ['status', '--porcelain'])).length, 0)
    assert.equal((await git(root, ['rev-list', '--count', 'HEAD'])).toString().trim(), '1')
    await git(root, ['fsck', '--full', '--strict'])
    const file = path.join('模块', 'entry-0')
    await writeFile(path.join(root, file), 'changed')
    assert.equal(await readFile(path.join(grant.project, file), 'utf8'), 'record 0\n')
    await lease.dispose()
    await assert.rejects(lease.claim(grant), { code: 'PREPARED_REVOKED' })
    assert.equal(await readFile(path.join(root, file), 'utf8'), 'changed')
  })

  test('preparation / no grant can migrate to a different invocation or authority', async (t) => {
    const { grant, prepare, none } = await fixture(t)
    for (const update of [
      { taskId: 'other' },
      { memberId: 'other' },
      { nodeId: 'other' },
      { callId: 'other' },
      { attemptId: 'other' },
      { planVersion: 3 },
      { planHash: 'other' },
      { permissionsHash: 'other' },
      { authorized: () => false },
      { git: null },
      { signal: new AbortController().signal },
      { project: grant.workspaces },
      { store: grant.project },
      { workspaces: grant.project },
      { receipt: { ...grant.receipt, id: 'invalid' } },
      { receipt: { ...grant.receipt, manifestHash: 'bad' } },
      { receipt: { ...grant.receipt, baselineHash: 'bad' } },
    ]) {
      const { lease } = await prepare()
      await assert.rejects(lease.claim({ ...grant, ...update }), { code: 'PREPARED_REVOKED' })
      await assert.rejects(lease.claim(grant), { code: 'PREPARED_REVOKED' })
      await lease.dispose()
      await none()
    }
  })

  test('preparation / transient names, Git metadata and additional streams invalidate a claim', async (t) => {
    const { grant, prepare, none } = await fixture(t)
    for (const name of ['added', '.git/other', '.git/refs/heads/other', '模块:extra', '模块/entry-1:other']) {
      const { lease, root } = await prepare()
      const extra = path.join(root, name)
      await writeFile(extra, 'outside')
      if (name === 'added') await unlink(extra)
      await assert.rejects(lease.claim(grant), { code: 'PREPARED_CHANGED' })
      await lease.dispose()
      await none()
    }
  })

  test('preparation / reauthenticate the manifest and both pack files before publishing', async (t) => {
    const { grant, prepare, none } = await fixture(t)
    for (const file of ['manifest.json', 'git-hub/base.pack', 'git-hub/base.idx']) {
      const { lease } = await prepare()
      const target = path.join(grant.store, grant.receipt.id, file)
      const original = await readFile(target)
      const altered = Buffer.from(original)
      altered[0] ^= 1
      await writeFile(target, altered)
      await assert.rejects(lease.claim(grant), { code: 'BASELINE_CORRUPT' })
      await lease.dispose()
      await writeFile(target, original)
      await none()
    }
  })

  test('preparation / recheck revocation during verification, release and journal commit', async (t) => {
    const { grant, prepare, none } = await fixture(t)
    for (const rejectAt of [1, 2, 3, 4]) {
      const { lease } = await prepare()
      let checks = 0
      await assert.rejects(lease.claim({ ...grant, authorized: () => ++checks < rejectAt }), {
        code: 'PREPARED_REVOKED',
      })
      assert.equal(checks, rejectAt)
      await lease.dispose()
      await none()
    }
    // The second check follows the tree inventory. The third follows the
    // journal read-back. The last runs with file handles released but the
    // directory watch still active. A change at any boundary must fail.
    for (const [when, file] of [
      [2, 'extra'],
      [2, '.git/extra'],
      [3, 'late'],
      [3, '.git/refs/heads/late'],
      [4, '模块/entry-0'],
      [4, '.git/HEAD'],
      [4, '.git/transient'],
    ] as const) {
      const { lease, root } = await prepare()
      let checks = 0
      const authorized = () => {
        if (++checks === when) {
          const target = path.join(root, file)
          writeFileSync(target, 'late')
          if (file === '.git/transient') unlinkSync(target)
        }
        return true
      }
      await assert.rejects(lease.claim({ ...grant, authorized }), { code: 'PREPARED_CHANGED' })
      await lease.dispose()
      await none()
    }
  })

  test('preparation / disposal and mid-claim abort release every private handle', async (t) => {
    const { grant, prepare, controller, none } = await fixture(t)
    const first = await prepare()
    await first.lease.dispose()
    await assert.rejects(first.lease.claim(grant))
    await none()
    const { lease } = await prepare()
    const pending = lease.claim(grant)
    controller.abort()
    await assert.rejects(pending)
    await lease.dispose()
    await none()
  })

  test('preparation / native dispatcher binds live attempt, plan, scope and workspace', async (t) => {
    const { grant, dir, none } = await fixture(t, 257)
    const call = callFixture({
      id: grant.callId,
      kind: 'execution',
      nodeId: grant.nodeId,
      agentId: grant.memberId,
      attemptId: grant.attemptId,
      status: 'running',
      modelId: 'local',
      planVersion: grant.planVersion,
      effectivePermissions: { exec: 'native', permissionsHash: grant.permissionsHash, maxRuntimeMs: 60000 },
    })
    const node = stepFixture({ id: grant.nodeId, writeScope: ['模块/entry-0'], dependsOn: [] })
    const task = taskFixture({
      id: grant.taskId,
      workspacePath: grant.project,
      orchestration: {
        status: 'running',
        planVersion: grant.planVersion,
        planHash: grant.planHash,
        project: { nativeBase: grant.receipt },
        plan: { nodes: [node] },
        invocations: [call],
        nodeStates: { edit: { currentAttemptId: grant.attemptId } },
      },
    })
    const live = structuredClone(task)
    const start = () =>
      required(
        startNativePreparation(dir, task, call, grant.signal, () => live),
        'dispatch'
      )
    const stale = start()
    live.orchestration.nodeStates.edit.currentAttemptId = 'replaced'
    await assert.rejects(stale.claim(grant), { code: 'PREPARED_REVOKED' })
    await stale.dispose()
    await none()
    live.orchestration.nodeStates.edit.currentAttemptId = grant.attemptId
    const active = start()
    const member = required(await active.claim(grant), 'prebuilt workspace')
    assert.equal(member.taskId, task.id)
    assert.equal(member.memberId, call.agentId)
    await active.dispose()
    assert.equal((await listMemberWorkspaces(grant)).length, 1)
  })
}
