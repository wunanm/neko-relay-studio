import type { Seat, Member, Message } from './verification-evidence.mts'
import { evidence as readEvidence } from './verification-evidence.mts'
import { createOrchestrationApi } from '../src/orchestration/api.mts'
import { bailianResources } from '../src/orchestration/ledger.mts'
import { mkdtemp } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import os from 'node:os'
const flags = process.argv.slice(2)
if (!flags.includes('--live') && !flags.includes('--probe')) throw Error('Use --probe or --live [member ids]')
const env = { ...process.env, NEKO_CODEX_ENABLED: '1', NEKO_AGY_ENABLED: '1', NEKO_BAILIAN_ENABLED: '1' }
const resources = await bailianResources(env)
const root = await mkdtemp(path.join(os.tmpdir(), 'neko-relay-smoke-'))
const api = createOrchestrationApi({
  dataFile: path.join(root, 'tasks.json'),
  broadcast() {},
  env,
  resources,
})
const base = '/api/orchestration/channels'
async function call(suffix = '', body?: Record<string, unknown>) {
  const result = await api.handle(body ? 'POST' : 'GET', base + suffix, body)
  if (result.status >= 400)
    throw Error([result.status, result.body.code, String(result.body.error ?? '').slice(0, 100)].join(' '))
  return readEvidence(result.body)
}
try {
  await api.start()
  const { people }: { people: Member[] } = await call()
  const ids = ['neko', 'codex', 'claude', 'dsh']
  const members: Seat[] = []
  for (const id of ids) {
    const person = people.find((item) => item.id === id)
    const option = person?.options.find((item) => item.key === person.defaultKey)
    console.log(id, option?.modelId, option?.driver, option?.ready, option?.reason, option?.canRelay)
    if (option?.ready && option.canRelay) members.push({ id, key: option.key })
  }
  if (flags.includes('--live')) {
    const requested = flags.length === 1 ? ids : flags.filter((flag) => flag !== '--live')
    if (members.length < 2 || requested.some((id) => !members.some((member) => member.id === id)))
      throw Error('A requested member is not ready')
    const { channel } = await call('', { action: 'create', kind: 'group', title: '独立合成题', members })
    for (const seat of members) {
      if (flags.length > 1 && !flags.includes(seat.id)) continue
      const reviewer = members.find((item) => item !== seat)
      const before = (await call(`/${channel.id}/room`)).messages.length
      try {
        const result = await call(`/${channel.id}/room`, {
          key: randomUUID(),
          revision: channel.revision,
          target: seat.id,
          optionKey: seat.key,
          message:
            '独立完成算术 17 + 25，直接交付。正文只填十进制答案，无需解释、工具检索、交接或提问。交接决定为 done。',
          relay: { members: [seat, reviewer], limit: 2 },
        })
        const messages: Message[] = result.messages.slice(before)
        console.log(
          'RESULT',
          seat.id,
          messages.map((item) => [
            item.kind,
            item.relay?.kind,
            item.text === '42' ? '42' : item.kind === 'notice' ? item.text.slice(0, 78) : item.text.length,
          ]),
          'receipts',
          result.receipts.length
        )
        if (
          !messages.some((item) => item.kind === 'reply' && item.text.trim() === '42') ||
          !messages.some((item) => item.relay?.kind === 'candidate')
        )
          process.exitCode = 1
      } catch (error) {
        console.error('FAILED', seat.id, error instanceof Error ? error.message : 'Unknown error')
        process.exitCode = 1
      }
    }
  }
} finally {
  await api.close()
}
