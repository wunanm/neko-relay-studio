import type { SqlStore, TokenCount } from '../contracts.mjs'
import type { Channel, PreparedMessage } from './channels.mts'
import { beginConsultation } from './consultation.mts'
import type { ChannelDirectory } from './drivers/channelMembers.mts'
import { createProjectReader } from './projectExplore.mts'
import { projectDecision, projectPrompt, projectProtocol } from './projectProtocol.mts'
import { fail } from './roomPrompt.mts'
import type { Access, Bound, Change, Deadline, Finish, Result, Turn } from './roomTypes.mjs'

// The grant is built only by the local channel API. No paths, profiles or
// callbacks from the client can become host capabilities.
export function authorizeProject(
  req: PreparedMessage,
  current: () => { channel: Channel; root?: string; route?: ReturnType<ChannelDirectory['routes']['get']> },
  options?: { protectedPaths?: string[] }
) {
  const { group, input, agent } = req
  const permission = input?.explore as { binding: string } | undefined
  if (
    !input ||
    !permission ||
    typeof permission !== 'object' ||
    Array.isArray(permission) ||
    Object.keys(permission).length !== 1 ||
    !permission.binding ||
    permission.binding !== group.preferences.project?.id ||
    group.kind !== 'group' ||
    !agent?.consultation?.canExplore ||
    input.action != null ||
    input.relay != null ||
    input.taskId != null ||
    input.quote != null ||
    input.attachment != null ||
    input.attachments != null ||
    input.batch != null ||
    input.handoff ||
    input.regenerate != null ||
    input.thread != null ||
    input.context ||
    input.quickKey != null ||
    input.resolveRound != null ||
    input.cards
  )
    fail(403, '请在已关联项目的群中单独点名一位工友并为本条消息授权。')
  const binding = permission.binding
  const authorizedInput = input,
    authorizedAgent = agent
  function resolve() {
    const { channel, root, route } = current()
    if (
      !root ||
      channel.preferences.project?.id !== binding ||
      channel.revision !== group.revision ||
      !route?.option.ready ||
      !route.option.canExplore ||
      route.profile.memberId !== authorizedInput.target ||
      (authorizedAgent.current && !authorizedAgent.current())
    )
      fail(409, '只读授权已经失效。')
    return root
  }
  const root = resolve()
  return {
    root,
    options,
    audit: { binding, records: [] as unknown[], steps: 0, bytes: 0 },
    check() {
      if (resolve() !== root) fail(409, '只读项目已改变。')
    },
  }
}
const stopped = (reason: string) => ({ status: 'failed', projectNotice: reason })
const metered = (usage?: TokenCount) =>
  [usage?.input, usage?.output].every((n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)
export async function exploreProject({
  access,
  question,
  agent,
  db,
  turn,
  deadline,
  initial,
  dispatch,
  changed,
}: {
  access: Access
  question: string
  agent: Bound
  db: SqlStore
  turn: Turn
  deadline: Deadline
  initial: Finish
  dispatch: (prompt: string, protocol: object) => Promise<Result>
  changed: Change
}): Promise<Result> {
  const { signal } = deadline
  const { key, channelId } = turn
  const { audit } = access
  const evidence: unknown[] = []
  let finish = initial
  const reader = createProjectReader({ root: access.root, options: access.options, signal })
  let prompt = projectPrompt(question, evidence)
  for (let step = 0; step <= 8; step++) {
    const callKey = step === 0 ? key : `${key}-read-${step}`
    try {
      signal.throwIfAborted()
      access.check()
    } catch {
      if (step === 0) finish(undefined, true)
      return stopped('只读探索已停止，授权已失效。')
    }
    if (step > 0) {
      try {
        finish = beginConsultation(
          db,
          null,
          agent.agentId,
          callKey,
          { explore: key, step: step + 1, bytes: Buffer.byteLength(prompt) },
          undefined,
          { ...agent, channelId }
        )
      } catch {
        return stopped('只读探索已停止，无法继续预留调用，请检查用量或预算。')
      }
    }
    if (step > 0) changed(channelId, [key, callKey])
    const clock = deadline.startStep()
    const result = await dispatch(prompt, projectProtocol(reader.tools, step === 8))
    finish(result?.usage, result?.status === 'not_started', result?.billedMicros, clock(), result?.completion)
    changed(channelId, [callKey])
    if (signal.aborted || result?.status !== 'succeeded') return result
    if (!metered(result.usage)) return stopped('缺少用量回执，已停止只读探索，不会自动重发。')
    try {
      access.check()
      const decision = projectDecision(result)
      if (decision?.answer) return { ...result, summary: decision.answer }
      if (!decision?.name || step >= 8) return stopped('已达到只读探索的 8 次工具上限，未继续调用。')
      const text = await reader.run(decision.name, decision.args)
      signal.throwIfAborted()
      access.check()
      evidence.push({ name: decision.name, args: decision.args, text })
      audit.steps = evidence.length
      audit.bytes += Buffer.byteLength(text)
      audit.records = reader.records
      // Keep the scope and line ranges across a crash, never raw source or model instructions.
      db.prepare(
        "UPDATE core_room SET profile=json_set(profile,'$.exploration',json(?)) WHERE channel_id=? AND id=?"
      ).run(JSON.stringify(audit), channelId, key)
      changed(channelId, [key])
      prompt = projectPrompt(question, evidence)
    } catch {
      return stopped('只读探索已停止，请核对请求格式、项目授权、文件范围和读取限额。')
    }
  }
  return stopped('已达到只读探索上限。')
}
