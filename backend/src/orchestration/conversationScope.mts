import { createHash } from 'node:crypto'

const digest = (value: unknown[]) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

type ScopeInput = {
  input: {
    explore?: unknown
    context?: unknown
    attachment?: unknown
    attachments?: readonly unknown[]
    resolveRound?: unknown
    handoff?: unknown
    fresh?: boolean
    quote?: unknown
    thread?: string | null
    batch?: unknown
    groupHistory?: boolean
  }
  group?: { kind: string; revision: number }
  agent: { consultation?: { key: string }; library?: unknown; structuredConversation?: boolean }
  target: string
  channelId: string
  material: { message: string; history?: unknown[] }
  spec?: string
  grant?: unknown
  access?: unknown
  picture?: unknown
  prompt: string
}
type Conversation = {
  conversationScope?: string
  conversationChain?: { before: string; prompt: string; after: (answer: string) => string }
}

// Authority is the host-selected transcript, never a session id supplied by the caller.
// A withdrawn, trimmed or hidden turn breaks the chain. A fresh send, attachment,
// shared task or disabled history always starts a new ACP session.
export function consultationScope({
  input,
  group,
  agent,
  target,
  channelId,
  material,
  spec,
  grant,
  access,
  picture,
  prompt,
}: ScopeInput): Conversation {
  if (
    !group ||
    !agent?.consultation?.key ||
    (grant && agent.structuredConversation !== true) ||
    access ||
    picture ||
    agent.library ||
    input.explore ||
    input.context ||
    input.attachment ||
    input.attachments?.length ||
    input.resolveRound ||
    input.handoff
  )
    return {}
  const conversationScope = digest([
    channelId,
    group.revision,
    agent.consultation.key,
    input.thread ?? null,
    grant ? 'structured' : 'chat',
    grant ? '' : (spec ?? ''),
  ])
  // A structured turn may only reuse the transport. Never attach its transcript.
  if (grant) return { conversationScope }
  if (
    input.fresh ||
    input.quote ||
    input.thread ||
    input.batch ||
    spec ||
    (group.kind !== 'direct' && input.groupHistory !== true)
  )
    return { conversationScope }
  const history = material.history ?? []
  const compact = { ...material }
  delete compact.history
  return {
    conversationScope,
    conversationChain: {
      before: digest(history),
      prompt: prompt.slice(0, prompt.lastIndexOf('\n') + 1) + JSON.stringify(compact),
      after: (answer) => digest([...history, ['user', material.message], [target, answer]]),
    },
  }
}
