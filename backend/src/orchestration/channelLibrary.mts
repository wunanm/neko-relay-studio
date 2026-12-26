import type { AgentRun } from '../contracts.mjs'
import type { PreparedMessage } from './channels.mjs'

type Selection = Required<PreparedMessage> & { input: { libraryIds: string[] }; agent: { modelId: string } }

import { recordUsage, selectedMaterial } from '../library.mjs'
import { collaborationRecords, consultationContext } from './consultation.mjs'
import { fail } from './roomPrompt.mjs'

function validate(req: PreparedMessage): asserts req is Selection {
  const { task, input, group, agent } = req
  if (!input) fail(400, '请先选择资料。')
  const ids = input.libraryIds
  if (
    !task ||
    !agent?.modelId ||
    group.kind !== 'group' ||
    !input.target ||
    input.action ||
    input.relay ||
    input.batch ||
    input.thread ||
    input.quote ||
    input.regenerate ||
    input.resolveRound ||
    input.handoff ||
    input.explore ||
    input.attachment != null ||
    input.attachments != null ||
    input.groupHistory ||
    input.quickKey ||
    !Array.isArray(ids) ||
    !ids.length ||
    ids.length > 100 ||
    new Set(ids).size !== ids.length ||
    typeof input.message !== 'string' ||
    !input.message.trim() ||
    input.message.length > 32000
  )
    fail(400, '请在关联任务中单独点名一位成员并选择资料。')
  if (!input.contextAt || task.updatedAt !== input.contextAt) fail(409, '任务已更新，请重新核对资料。')
}

// The caller supplies only IDs, never excerpts, paths, or an authorization
// identity. Re-read the task and the exact route after asynchronous file I/O.
export async function prepareLibrary(current: () => PreparedMessage) {
  const original = current()
  validate(original)
  const { agent, task, input } = original
  const context = consultationContext(
    { ...task, collaborationRecords: collaborationRecords(task.orchestration) },
    input
  )
  const used = Buffer.byteLength(JSON.stringify([input.message, context]))
  const model = agent.modelId
  const selection = await selectedMaterial(
    task,
    input.libraryIds,
    model,
    input.message,
    used,
    agent.consultation.image
  )
  function verify(req: PreparedMessage): asserts req is Selection {
    validate(req)
    if (
      !selection.current() ||
      req.agent.modelId !== model ||
      req.task.workspacePath !== task.workspacePath ||
      req.agent.consultation.key !== agent.consultation.key
    )
      fail(409, '资料或成员权限已变化，请重新确认。')
  }
  return (req: PreparedMessage) => {
    verify(req)
    const bound = req.agent
    return {
      ...bound,
      library: { text: selection.text, count: selection.receipts.length, images: selection.images.length },
      async run(request: AgentRun) {
        const valid = () => {
          try {
            verify(current())
            return true
          } catch {
            return false
          }
        }
        if (!valid()) return { status: 'not_started' }
        const result = await bound.run({
          ...request,
          images: selection.images,
          bindAccount: (account) => valid() && request.bindAccount(account),
        })
        if (result && 'status' in result && result.status === 'succeeded')
          await recordUsage(task, model, selection.receipts, 'usage' in result ? result.usage : undefined)
        return result
      },
    }
  }
}
