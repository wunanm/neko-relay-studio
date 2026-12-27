import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import https from 'node:https'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { phoneTls } from '../../../desktop/phoneTls.mts'
import { channelDirectory } from './drivers/channelMembers.mts'
import { mobileChannels } from './mobileChannels.mts'
import { mobileAvatar, portraitReader } from './mobilePortraits.mts'
import { remoteGate } from './remoteGate.mts'

const sprites = {
  carbon: 'carbon-idle',
  neon: 'neon-idle',
  hydrogen: 'hydrogen-idle',
  helium: 'helium-atlas',
  gpt: 'gpt-idle',
  claude: 'claude-idle',
  fish: 'fish-atlas',
  star: 'star-gem',
}
const artwork = (name: string) =>
  readFile(new URL(`../../../frontend/public/sprites/${name}.webp`, import.meta.url))

test('手机共享席位只传头像标识，不传厂商选项、模型和连接资料', () => {
  const cases = [
    ['codex', 'gpt'],
    ['opencode', 'gpt'],
    ['neko:claude-opus-4-5-high', 'claude'],
    ['claude', 'claude'],
    ['dsh', 'fish'],
    ['kimi', 'kimi'],
    ['neko:gemini-4-carbon-medium', 'carbon'],
    ['neko:gemini-4-neon-low', 'neon'],
    ['neko:gemini-4-hydrogen-high', 'hydrogen'],
    ['neko:gemini-helium-xhigh', 'helium'],
    ['neko:gemini-unrecognized-high', 'star'],
  ]
  const directory = channelDirectory(
    cases.map(([agentId]) => ({
      agentId,
      modelId: `private-${agentId}`,
      connection: { connectionId: 'sensitive', accountKey: 'secret' },
    }))
  )
  const seats = cases.map(([agentId]) => {
    const found = [...directory.routes].find(([, route]) => route.agent.agentId === agentId)
    assert(found)
    const [key, route] = found
    return { id: route.profile.memberId, key, channelId: 'group', lead: 0 }
  })
  const unexpected = () => assert.fail('unexpected channel operation')
  const channels = mobileChannels({
    open: async () => assert.fail('unexpected open'),
    runtime: { refreshMember: async () => assert.fail('unexpected refresh') },
    directoryForChat: () => directory,
    store: {
      recycle: unexpected,
      channelFeed: unexpected,
      channelRoom: unexpected,
      channel: unexpected,
      pendingDecision: unexpected,
      channelActivity: unexpected,
      mobileHandoffs: unexpected,
      watchChannelIndex: unexpected,
      sharedIndex: () => [{ id: 'group', title: 'group', revision: 1, kind: 'group', pin: 0 }],
      sharedSeats: () => seats,
    },
  })
  const [group] = channels.list({ channels: ['group'] })
  assert.deepEqual(
    group.members.map((member: { avatar: unknown }) => member.avatar),
    cases.map(([, avatar]) => avatar)
  )
  for (const member of group.members)
    assert.deepEqual(Object.keys(member).sort(), ['avatar', 'canRelay', 'id', 'key', 'name', 'ready'])
  assert.doesNotMatch(
    JSON.stringify(group),
    /neko:|gemini|private-|sensitive|secret|modelId|profile|agentId|accountRef|connectionId/
  )
  directory.routes.clear()
  const [offline] = channels.list({ channels: ['group'] })
  assert.ok(offline.members.every((member: { ready: boolean }) => member.ready === false))
  assert.equal(offline.members.at(-1)?.avatar, 'carbon')
  assert.equal(mobileAvatar('氦猫猫 · 高'), 'helium')
  assert.equal(mobileAvatar('猫猫'), 'carbon')
  assert.equal(mobileAvatar('DeepSeek'), 'fish')
  assert.equal(mobileAvatar('Moonshot'), 'kimi')
})

test('头像优先使用安装包资源，开发环境缺失时回退；损坏资源不返回，重复读取共享图片', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'neko-portraits-')))
  t.after(() => rm(root, { force: true, recursive: true }))
  const file = (source: string) => path.join(root, source, 'sprites', 'gpt-idle.webp')
  const route = '/portraits/gpt.webp'
  const get = portraitReader(root)
  assert.equal(await get(route), undefined)
  for (const source of ['dist', 'public']) await mkdir(path.dirname(file(source)), { recursive: true })
  const fallback = await artwork('star-gem')
  const installed = await artwork('gpt-idle')
  await writeFile(file('public'), fallback)
  assert.deepEqual(await get(route), fallback)
  await writeFile(file('dist'), 'sensitive')
  const reader = portraitReader(root)
  assert.equal(await reader(route), undefined)
  await writeFile(file('dist'), installed)
  const [first, second] = await Promise.all([reader(route), reader(route)])
  assert.equal(first, second)
  assert.deepEqual(first, installed)
  assert.equal(await reader(route), first)
})

test('手机 HTTPS 仅向本机共享地址提供八个静态头像，限制缓存和路径', async (t) => {
  const address = '127.0.0.1'
  const tls = await phoneTls(address)
  const gate = remoteGate({
    addresses: () => [{ name: 'test', address }],
    tls: async () => tls,
    describe: async () => ({ title: 'test' }),
    perform: () => assert.fail('Unexpected command'),
    members: () => [],
  })
  t.after(() => gate.close())
  const link = await gate.desktop({ action: 'start', address, hours: 1, task: 'test' })
  assert(link.url)
  const origin = link.url
  const get = (url: string, method = 'GET', headers = {}) =>
    new Promise<{ status: number; headers: import('node:http').IncomingHttpHeaders; body: Buffer }>(
      (resolve, reject) => {
        const request = https.request(
          origin,
          { method, path: url, ca: tls.cert, agent: false, headers },
          (res) => {
            const chunks: Buffer[] = []
            res.on('data', (chunk) => chunks.push(chunk))
            res.on('error', reject)
            res.on('end', () =>
              resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) })
            )
          }
        )
        request.on('error', reject)
        request.end()
      }
    )
  for (const [avatar, file] of Object.entries(sprites)) {
    const result = await get(`/portraits/${avatar}.webp`)
    assert.equal(result.status, 200)
    assert.equal(result.headers['content-type'], 'image/webp')
    assert.equal(result.headers['cache-control'], 'private, max-age=3600')
    assert.equal(result.headers['cross-origin-resource-policy'], 'same-origin')
    assert.equal(result.headers['set-cookie'], undefined)
    assert.deepEqual(result.body, await artwork(file))
  }
  const worker = await get('/phone.sw.js')
  assert.equal(worker.headers['cache-control'], 'no-store')
  assert.doesNotMatch(worker.body.toString(), /portraits/)
  for (const suffix of [
    '',
    'kimi.webp',
    'gpt-idle.webp',
    'Gpt.webp',
    'gpt.webp?token=0',
    '../phone.js',
    '%2e%2e%2fphone.js',
    '%67pt.webp',
    '../sprites/star-gem.webp',
    '__proto__',
  ]) {
    const result = await get(`/portraits/${suffix}`)
    assert.equal(result.status, 404, suffix)
    assert.equal(result.headers['cache-control'], 'no-store')
  }
  assert.equal((await get('/portraits/gpt.webp', 'POST')).status, 404)
  assert.equal((await get('/portraits/gpt.webp', 'GET', { Host: address })).status, 403)
})
