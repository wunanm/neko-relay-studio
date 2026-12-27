import { required } from '../required.mts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { mkdir, mkdtemp, readdir, readFile, writeFile, copyFile, rm } from 'node:fs/promises'
import { lockedPackages, prepareLockedPython, verifyLockedWheels } from './pythonLock.mts'
import { preparePython, pythonPlan } from './pythonEnv.mts'
import { sha256 } from './workspace/manifest.mts'
import { command } from './projectProcess.mts'

const pythonExecutable = process.env.NEKO_TEST_PYTHON,
  wheels = process.env.NEKO_TEST_WHEELS
function row(file: string, name: string, digest: string) {
  const [pkg, version] = name.split('-')
  const source =
    file === 'uv.lock'
      ? 'source={registry="https://pypi.org/simple"}\nwheels=[{url="https://files.pythonhosted.org/packages/' +
        name +
        '"'
      : `files=[{file="${name}"`
  return (
    '[[package]]\nname="' +
    pkg +
    '"\nversion="' +
    version +
    '"\n' +
    source +
    ',hash="sha256:' +
    digest +
    '"}]\n'
  )
}
test('lockfile rejects untrusted indexes, missing hashes, duplicate packages and unpinned wheels', () => {
  const s = row('uv.lock', 'pytest-8.3.4-py3-none-any.whl', 'a'.repeat(64))
  for (const body of [
    s.replace('pypi.org', 'example.invalid'),
    s.replace('sha256:', ''),
    s + s,
    s.replace('files.pythonhosted.org', 'bad.invalid'),
  ])
    assert.throws(() => lockedPackages('uv.lock', body), { code: 'PYTEST_REQUIREMENTS' })
  const packages = lockedPackages('uv.lock', s)
  assert.throws(() =>
    verifyLockedWheels({ packages }, [{ name: 'pytest-8.3.4-py3-none-any.whl', sha256: 'b'.repeat(64) }])
  )
})
for (const file of ['uv.lock', 'poetry.lock']) {
  test(`${file} prepare, reuse after reopening, isolate installed packages and refuse stale authorization`, {
    skip: !pythonExecutable || !wheels || (file === 'uv.lock' && !process.env.NEKO_TEST_UV),
    timeout: 180000,
  }, async (t) => {
    const original = process.env.NEKO_UV_EXECUTABLE
    if (file === 'uv.lock') process.env.NEKO_UV_EXECUTABLE = process.env.NEKO_TEST_UV
    else delete process.env.NEKO_UV_EXECUTABLE
    const base = await mkdtemp(path.join(tmpdir(), 'neko lock 中文-')),
      root = path.join(base, 'project'),
      pythonWheels = path.join(base, 'pool')
    t.after(async () => {
      if (original) process.env.NEKO_UV_EXECUTABLE = original
      else delete process.env.NEKO_UV_EXECUTABLE
      await rm(base, { recursive: true, force: true, maxRetries: 4 })
    })
    await mkdir(root)
    await mkdir(pythonWheels)
    let source = ''
    const names = (await readdir(required(wheels, 'wheels'))).filter((f) => f.endsWith('.whl'))
    for (const name of names)
      source += row(file, name, sha256(await readFile(path.join(required(wheels, 'wheels'), name))))
    const lock = path.join(root, file)
    await writeFile(lock, source)
    await writeFile(
      path.join(root, 'pyproject.toml'),
      '[project]\nname="test"\nversion="0.0.1"\ndependencies=["pytest"]\n'
    )
    const ctx = { root, pythonExecutable, pythonWheels, env: {}, signal: AbortSignal.timeout(150000) }
    const preview = await prepareLockedPython(ctx)
    assert.equal(preview.prepared, false)
    assert.equal(preview.engine, file === 'uv.lock' ? 'uv' : 'venv')
    const request = { confirmed: true, digest: preview.digest }
    await assert.rejects(prepareLockedPython(ctx, { ...request, online: true }), /授权/)
    await assert.rejects(prepareLockedPython(ctx, request), /wheel/)
    for (const name of names)
      await copyFile(path.join(required(wheels, 'wheels'), name), path.join(pythonWheels, name))
    const [one, two] = await Promise.all([
      prepareLockedPython(ctx, request),
      prepareLockedPython(ctx, request),
    ])
    assert.equal(one.prepared, true)
    assert.equal(two.digest, one.digest)
    assert.ok((await prepareLockedPython(ctx, request)).reused)
    const plan = await pythonPlan(ctx)
    assert.equal(plan.lockKey, request.digest)
    assert.ok(plan.cacheDigest)
    const env = await preparePython({ ...ctx, plan })
    try {
      assert.equal(env.reused, true)
      const test = await command(env.python, ['-I', '-B', '-c', 'import pytest;print(pytest.__version__)'], {
        env: env.env,
        cwd: env.dir,
      })
      assert.equal(test.exitCode, 0)
      assert.ok(test.stdout.trim())
    } finally {
      await env.dispose()
    }
    await writeFile(lock, `${source}\n# updated\n`)
    await assert.rejects(prepareLockedPython(ctx, request), /预览/)
    await assert.rejects(preparePython({ ...ctx, plan }), { code: 'PYTEST_CHANGED' })
  })
}

// Explicitly opt in to downloading just the pinned public pytest wheel into a
// fresh temporary pool. All other wheels and hashes come from the offline set.
if (process.env.NEKO_TEST_PYPI === '1')
  test('locked PyPI download and offline reuse after network permission is withdrawn', {
    timeout: 240000,
  }, async (t) => {
    assert.ok(pythonExecutable && wheels)
    const base = await mkdtemp(path.join(tmpdir(), 'neko-lock-online-'))
    t.after(() => rm(base, { recursive: true, force: true, maxRetries: 4 }))
    const root = path.join(base, 'sample'),
      pythonWheels = path.join(base, 'pool')
    await mkdir(root)
    await mkdir(pythonWheels)
    let source = '',
      missing = 0
    for (const name of (await readdir(wheels)).filter((f) => f.endsWith('.whl'))) {
      source += row('poetry.lock', name, sha256(await readFile(path.join(wheels, name))))
      if (name === 'pytest-8.3.4-py3-none-any.whl') missing++
      else await copyFile(path.join(wheels, name), path.join(pythonWheels, name))
    }
    assert.equal(missing, 1)
    await writeFile(path.join(root, 'poetry.lock'), source)
    await writeFile(
      path.join(root, 'pyproject.toml'),
      '[project]\nname="sample"\nversion="1.0.0"\ndependencies=["pytest"]\n'
    )
    const ctx = {
      root,
      pythonWheels,
      pythonExecutable,
      signal: AbortSignal.timeout(210000),
      env: { NEKO_PYTHON_ONLINE: '1' },
    }
    const plan = await prepareLockedPython(ctx)
    assert.equal(plan.online, true)
    assert.equal(plan.source, 'https://pypi.org/simple')
    const request = { confirmed: true, digest: plan.digest }
    await assert.rejects(prepareLockedPython(ctx, request), /本地 wheel 不完整/)
    assert.equal((await prepareLockedPython(ctx, { ...request, online: true })).prepared, true)
    const offlineCtx = { ...ctx, env: {} }
    const offline = await prepareLockedPython(offlineCtx, request)
    assert.equal(offline.reused, true)
    assert.equal(offline.online, false)
    const resolved = await pythonPlan(offlineCtx)
    assert.equal(resolved.lockKey, plan.digest)
    const env = await preparePython({ ...offlineCtx, plan: resolved })
    try {
      const result = await command(
        env.python,
        ['-I', '-B', '-c', 'import pytest;print(pytest.__version__)'],
        { env: env.env, cwd: env.dir }
      )
      assert.equal(result.exitCode, 0)
      assert.equal(result.stdout.trim(), '8.3.4')
    } finally {
      await env.dispose()
    }
  })
