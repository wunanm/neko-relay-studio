import { createHash } from 'node:crypto'
import { completion } from '../shared/completion.mjs'
import { textAgent } from '../shared/text.mjs'
export function localAgent(env: NodeJS.ProcessEnv) {
  const model = env.NEKO_LOCAL_MODEL?.trim()
  const port = Number(env.NEKO_LOCAL_PORT || 11434)
  if (model && Number.isInteger(port) && port > 0 && port <= 65535) {
    const endpoint = `http://127.0.0.1:${port}/v1/chat/completions`
    const configVersion = createHash('sha256').update(`${endpoint}:${model}`).digest('hex')
    return {
      endpoint: endpoint.replace('/chat/completions', ''),
      ...textAgent({
        agentId: 'local-text',
        providerId: 'local',
        displayName: '本机模型',
        modelId: model,
        metered: false,
        connection: { connectionId: 'local-text', configVersion, accountKey: 'local' },
        invoke: (request) => completion(endpoint, 'local', model, request, '本机模型'),
      }),
    }
  }
}
