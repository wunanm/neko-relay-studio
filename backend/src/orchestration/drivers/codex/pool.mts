import { required } from '../../../required.mts'
import { codexAgent } from './agent.mts'
import { codexModels } from './cli.mts'
import { codexConversations } from './conversationPool.mts'
export function codexPool({ env }: { env: NodeJS.ProcessEnv }, readModels = codexModels) {
  if (env.NEKO_CODEX_ENABLED !== '1') return
  const conversations = codexConversations()
  const initial = codexAgent({}, conversations)
  let previous: Parameters<typeof codexAgent>[0],
    current = initial
  return {
    members: [initial],
    name: 'codex',
    close: conversations.close,
    invalidate: conversations.invalidate,
    async refresh() {
      const agent = current
      const { gptModels } = await readModels()
      const size = gptModels.find((row) => row.id === agent.modelId)?.contextWindow
      if (agent !== current) return
      Object.assign(agent.capabilities, {
        contextWindow: Number.isSafeInteger(size) && required(size, 'size') > 0 ? size : undefined,
      })
    },
    configure(options: { codex?: Parameters<typeof codexAgent>[0] }) {
      if (options.codex !== previous) {
        previous = options.codex
        current = previous ? codexAgent(previous, conversations) : initial
      }
      return [current]
    },
  }
}
