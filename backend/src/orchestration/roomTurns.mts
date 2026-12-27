import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { ChatBody, SqlStore } from '../contracts.mjs'
import type { Channel } from './channels.mts'
import { beginConsultation } from './consultation.mts'
import { consultationLimitMs, timeoutNotice } from './consultationDeadline.mts'
import { relayTool } from './drivers/relayTool.mts'
import type {
  Access,
  Bound,
  Change,
  Finish,
  Material,
  Message,
  RelayPlan,
  Result,
  Save,
  Timing,
  Turn,
} from './roomTypes.mjs'
export function reserve({
  input,
  agent,
  group,
  grant,
  target,
  peer,
  material,
  db,
  channelId,
  picture,
  id,
  prompt,
  key,
  save,
  entry,
}: {
  input: ChatBody
  agent: Bound
  group: Channel
  grant?: RelayPlan
  target: string
  peer: string
  material: Material
  db: SqlStore
  channelId: string
  picture?: Buffer[]
  id: string | null
  prompt: string
  key: string
  save: Save
  entry: Message
}) {
  const imageCount = picture?.length || agent.library?.images
  const finish = beginConsultation(
    db,
    id,
    agent.agentId,
    key,
    {
      ...(input.resolveRound && { resume: input.resolveRound }),
      ...(input.quickKey && { quick: true }),
      ...(!!input.explore && { explore: key, step: 1 }),
      ...(grant && {
        relay: grant.root,
        mode: grant.mode,
        stage: grant.stage,
        step: grant.index,
        limit: grant.limit,
        members: grant.members,
        reviewing: grant.reviewing,
        rework: grant.result.reworks,
        generation: grant.learning,
        route: group.members.find((m) => m.id === target)?.key,
      }),
      ...(agent.library && { library: agent.library.count }),
      history: material.history?.length ?? 0,
      records: material.context?.length ?? 0,
      bytes: Buffer.byteLength(prompt),
      ...(imageCount
        ? {
            images: imageCount,
            preset: agent.consultation?.textPreset ? agent.consultation.imagePreset : 'image',
          }
        : agent.consultation?.textPreset
          ? { preset: agent.consultation.textPreset }
          : {}),
    },
    () => save(entry),
    { ...agent, ...(!peer && { channelId }) }
  )

  return finish
}
export async function invoke({
  changed,
  signal,
  progress,
  agent,
  agents,
  bound,
  group,
  picture,
  turn,
  channelId,
  prompt,
  protocol,
  access,
  scope,
}: {
  changed: Change
  signal: AbortSignal
  progress: (step: string) => void
  agent: Bound
  agents: Bound[]
  bound?: Bound
  group: Channel
  picture?: Buffer[]
  turn: Turn
  channelId: string
  prompt: string
  protocol?: object
  access?: Access
  scope: object
}): Promise<Result> {
  let directory: string | undefined
  try {
    let result: Result
    try {
      const images = []
      if (picture) {
        directory = await mkdtemp(path.join(tmpdir(), 'neko-photo-'))
        for (const [position, bytes] of picture.entries()) {
          const extension = bytes[0] === 137 ? 'png' : bytes[0] === 255 ? 'jpg' : 'webp'
          const file = path.join(directory, `image-${position}.${extension}`)
          await writeFile(file, bytes, { flag: 'wx', mode: 0o600 })
          images.push(file)
        }
      }
      result = (await agent.run({
        prompt,
        ...protocol,
        ...(!protocol && (!turn.relay || agent.structuredConversation === true) && !images.length && scope),
        ...(turn.relay && { tools: [relayTool], outputSchema: relayTool.function.parameters }),
        images,
        signal,
        timeoutMs: consultationLimitMs,
        onProviderProgress: progress,
        ...(group &&
          !picture &&
          !turn.relay && {
            seatScope: JSON.stringify([channelId, group.revision, agent.consultation.key]),
            ...(group.kind === 'direct' && {
              directScope: JSON.stringify([channelId, group.revision, agent.consultation.key]),
            }),
          }),
        kind: 'consultation',
        effectivePermissions: { toolClasses: [] },
        bindAccount: () => {
          try {
            access?.check()
          } catch {
            return false
          }
          if (!signal.aborted) turn.phase = 'submitted'
          changed(channelId)
          return !signal.aborted && (bound ? !agent.current || agent.current() : agents.includes(agent))
        },
        onDelta: (chunk) => {
          if (
            !group ||
            protocol ||
            turn.relay ||
            signal.aborted ||
            chunk?.type !== 'message_delta' ||
            typeof chunk.textDelta !== 'string'
          )
            return
          if (chunk.textDelta && !turn.partial) progress('visible')
          turn.phase = 'streaming'
          if (turn.partial.length < 16000) {
            const offset = turn.partial.length
            turn.partial += chunk.textDelta.slice(0, 16000 - turn.partial.length)
            turn.seq++
            changed(channelId, [], { key: turn.key, offset, text: turn.partial.slice(offset) })
          }
        },
      })) as Result
    } catch {
      result = { status: 'unknown' }
    }

    return result
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {})
  }
}
function displayReply(
  ok: boolean,
  reply: string | undefined,
  result: Result,
  signal: AbortSignal,
  timing: Timing
) {
  if (timing.timeout) return timeoutNotice(timing)
  if (!ok && !signal.aborted && result?.reason === 'PROVIDER_OUTPUT_LIMIT')
    return '已达到模型输出上限，回复不完整。已停止本轮，不会自动重发。'
  if (!ok && !signal.aborted && result?.projectNotice) return result.projectNotice
  if (!ok && result?.status === 'not_started' && result.reason === 'MODEL_CATALOG_UNAVAILABLE')
    return '模型目录暂不可用，成员未启动。请稍后刷新接入。'
  return ok && reply !== undefined
    ? reply.slice(0, 32000) + (reply.length > 32000 ? '\n（过长回复已截断）' : '')
    : result?.status === 'not_started'
      ? '成员未启动，检查连接后再试。'
      : signal.aborted
        ? '已停止等待，请核对实际用量。'
        : '未收到完整回复，请核对调用，系统不会自动重发。'
}
function stopRelay(grant: RelayPlan, timing: Timing, signal: AbortSignal, result: Result) {
  grant.next = null
  if (timing.timeout) {
    grant.result.kind = 'timeout'
    grant.stop = '等待超时，未自动重发'
    return
  }
  if (signal.aborted) {
    grant.result.kind = 'cancelled'
    grant.stop = '已停止等待'
    return
  }
  grant.result.kind = 'failed'
  if (result?.reason === 'PROVIDER_OUTPUT_LIMIT') {
    grant.stop = '已达到模型输出上限，未自动重发'
    return
  }
  grant.stop =
    result?.reason === 'MODEL_CATALOG_UNAVAILABLE' ? '模型目录暂不可用，成员未启动' : '未收到完整回复'
}
export function settle({
  signal,
  timing,
  result,
  grant,
  target,
  key,
  db,
  save,
  finish,
  peer,
  thread,
  spec,
}: {
  signal: AbortSignal
  timing: Timing
  result: Result
  grant?: RelayPlan
  target: string
  key: string
  db: SqlStore
  save: Save
  finish: Finish
  peer: string
  thread: string | null
  spec: unknown
}) {
  const ok =
    !signal.aborted &&
    result?.status === 'succeeded' &&
    ((typeof result.summary === 'string' && !!result.summary.trim()) || !!(grant && result.toolCalls))
  if (grant && !ok) stopRelay(grant, timing, signal, result)
  const reply = ok && grant ? grant.decide(result, target, result.usage, key) : result?.summary
  const text = displayReply(ok, reply, result, signal, timing)
  db.exec('BEGIN IMMEDIATE')
  try {
    finish(result?.usage, result?.status === 'not_started', result?.billedMicros, timing, result?.completion)
    save(
      {
        key: `${key}-reply`,
        peer,
        thread,
        target: null,
        quote: key,
        sender: ok ? target : 'system',
        kind: ok ? 'reply' : 'notice',
        text,
        cards: ok && !!spec,
      },
      ok && grant?.original
    )
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
}
