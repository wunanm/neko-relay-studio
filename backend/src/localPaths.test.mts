import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { localPaths } from './localPaths.mts'

const ext = process.platform === 'win32' ? '.exe' : ''

async function fixture(t: import('node:test').TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neko-local-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const profile = path.join(root, '用户 资料')
  await mkdir(profile)
  async function binary(dir: string, name: string) {
    const bin = path.join(dir, name + ext)
    await mkdir(dir, { recursive: true })
    await writeFile(bin, '')
    return bin
  }
  return { root, profile, binary, env: { NEKO_HOME: profile } as NodeJS.ProcessEnv }
}

test('可选费用凭据默认位于用户目录，缺少外部程序仍可启动', async (t) => {
  const { env, root, profile } = await fixture(t)
  assert.deepEqual(localPaths(env, root), {
    agy: undefined,
    gh: undefined,
    credentials: path.join(profile, 'aliyun-credentials.json'),
  })
})

test('优先使用显式配置，兼容原安装位置，忽略相对路径', async (t) => {
  const { root, profile, binary, env } = await fixture(t)
  const old = await binary(path.join(root, 'backend', 'src'), 'agy')
  const bin = await binary(path.join(root, '.relay', 'bin'), 'gh')
  assert.equal(localPaths(env, root).agy, old)
  assert.equal(localPaths(env, root).gh, bin)
  const newer = await binary(path.join(root, 'tools'), 'agy')
  env.PATH = ['.', path.dirname(newer)].join(path.delimiter)
  assert.equal(localPaths(env, root).agy, newer)
  const external = path.join(root, '账单.json')
  await writeFile(
    path.join(profile, 'local-paths.json'),
    `\uFEFF${JSON.stringify({ agy: old, aliyunCredentials: external })}`
  )
  assert.deepEqual(localPaths(env, root), { agy: old, gh: bin, credentials: external })
  assert.equal(localPaths({ ...env, NEKO_AGY_PATH: newer }, root).agy, newer)
  assert.equal(localPaths({ ...env, NEKO_AGY_PATH: `./agy${ext}` }, root).agy, undefined)
  assert.equal(localPaths({ ...env, NEKO_ALIYUN_CREDENTIALS: './keys.json' }, root).credentials, undefined)
})
