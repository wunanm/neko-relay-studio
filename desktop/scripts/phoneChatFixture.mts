import assert from 'node:assert/strict'
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { phoneTls } from '../phoneTls.mts'
import { createRelayServer } from '../../backend/src/server.mts'
import { tcpPort } from '../../backend/src/tcpPort.mts'

const address = '127.0.0.1'
const title = '验收离线协作'
const usage = { input: 15, output: 3 }
const reply = (summary: string) => ({ status: 'succeeded', summary, usage })
const decision = (action: string, text: string, extras: object) =>
  reply(JSON.stringify({ action, text, question: '', to: '', options: [], ...extras }))

function fakeTeam() {
  const finished = Promise.withResolvers<void>()
  const calls: Array<string> = []
  const work: Array<string> = []
  const agents = ['codex', 'dsh'].map((agentId) => ({
    agentId,
    modelId: agentId,
    health: { status: 'available' },
    capabilities: { tags: ['text'] },
    async run(
      req: import('../../backend/src/contracts.mjs').AgentRun & { kind?: string; tools?: unknown[] }
    ) {
      if (req.kind !== 'consultation') {
        work.push(agentId)
        return reply('<<<FILE: home.mjs>>>\nexport default 2;\n<<<END_FILE>>>')
      }
      calls.push(agentId)
      if (req.tools?.length) {
        if (agentId === 'codex')
          return decision('next', '请同事核对部署顺序。', { to: 'dsh', question: '请核对先后顺序' })
        return decision('ask', '需要拍板', {
          question: '选哪种上线次序？',
          options: ['先试运行', '直接发布'],
        })
      }
      if (req.prompt.includes('手机流式验收')) {
        assert(req.onDelta)
        req.onDelta({ type: 'message_delta', textDelta: '正在逐段回复' })
        await finished.promise
        return reply('分段回复已抵达，喵~')
      }
      if (req.prompt.includes('手机私聊验收')) return reply('手机私聊已收到')
      if (req.prompt.includes('电脑私聊验收')) return reply('电脑私聊已收到')
      if (req.prompt.includes('先试运行')) return reply('已按拍板处理')
      return reply('已收到消息')
    },
  }))
  return { agents, calls, work, release: () => finished.resolve() }
}

// Only loopback listeners and deterministic in-process agents. The computer
// side uses the same API and desktopPhone entry point as a real installation.
export async function phoneFixture(folder: string) {
  const tls = await phoneTls(address)
  const spki = new X509Certificate(tls.cert).publicKey.export({ type: 'spki', format: 'der' })
  const pin = createHash('sha256').update(spki).digest('base64')
  let offset = 0
  const phone = {
    now: () => Date.now() + offset,
    addresses: () => [{ address, name: 'loopback' }],
    tls: async (ip: string) => {
      assert.equal(ip, address)
      return tls
    },
  }
  const team = fakeTeam()
  const workspacePath = await mkdtemp(path.join(folder, 'project-'))
  const file = path.join(workspacePath, 'home.mjs')
  await writeFile(file, 'export default 1;')
  const server = await createRelayServer({
    port: 0,
    env: {},
    projectRoot: folder,
    seedDemo: false,
    dataFile: path.join(folder, 'tasks.json'),
    orchestration: { phone, localAgents: team.agents },
  })
  const close = async () => {
    team.release()
    await server.shutdown()
  }
  try {
    const operation = server.desktopPhone
    if (!operation) throw Error('Phone endpoint not ready')
    const desk = async (input: Parameters<NonNullable<typeof operation>>[0]) => {
      const state = await operation(input)
      return { ...state, devices: state.devices ?? [] }
    }
    async function local(route: string, body?: object, status = 200) {
      const response = await fetch(
        `http://${address}:${tcpPort(server)}/api/orchestration/${route}`,
        body && {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }
      )
      const data = await response.json()
      assert.equal(
        response.status,
        status,
        `${route}: ${data.error?.message ?? data.error ?? response.status}`
      )
      return data
    }
    const { people } = await local('channels')
    const members = ['codex', 'dsh'].map((id) => ({
      id,
      key: people.find((person: { id: string }) => person.id === id).defaultKey,
    }))
    const create = async (title: string, kind: string, members: { id: string; key: string }[]) =>
      (await local('channels', { action: 'create', title, kind, members })).channel
    const group = await create('发布讨论群', 'group', members)
    const direct = await create('手机私聊', 'direct', [members[1]])
    const hidden = await create('未分享的会话', 'group', members)
    await local(`channels/${group.id}/preferences`, { action: 'pin', value: true })
    const { task } = await local(
      'tasks',
      {
        workspacePath,
        idempotencyKey: 'pwa',
        command: '修改首页',
        title,
        channelId: group.id,
        channelRevision: group.revision,
        mode: 'custom',
        project: { strategy: 'single', files: ['home.mjs'], members: ['codex'] },
      },
      201
    )
    const room = (channel: { id: string; revision?: number }, input?: object) =>
      local(`channels/${channel.id}/room`, input)
    const post = (channel: { id: string; revision?: number }, message: string) =>
      room(channel, {
        revision: channel.revision,
        key: randomUUID(),
        message,
        ...(channel === direct && { target: members[1].id, optionKey: members[1].key }),
      })
    const link = await desk({
      action: 'start',
      address,
      hours: 1,
      task: task.id,
      channels: [group.id, direct.id],
    })
    assert(link.code && link.url)
    return {
      desk,
      link: { ...link, url: link.url, code: link.code },
      group,
      direct,
      hidden,
      room,
      post,
      close,
      team,
      title,
      args: [`--ignore-certificate-errors-spki-list=${pin}`, '--disable-default-apps', '--no-first-run'],
      advance: (ms: number) => {
        offset += ms
      },
      async amend(id: string) {
        const route = `tasks/${id}`
        const { task } = await local(route)
        assert.equal(task.orchestration.status, 'awaiting_approval')
        await local(`${route}/amend`, {
          idempotencyKey: randomUUID(),
          expectedUpdatedAt: task.updatedAt,
          maxCalls: task.orchestration.policy.budgets.maxCalls,
          note: '在清单中补充交接人',
        })
      },
      status: async () => (await local(`tasks/${task.id}`)).task.orchestration.status,
      content: () => readFile(file, 'utf8'),
    }
  } catch (error) {
    await close()
    throw error
  }
}
