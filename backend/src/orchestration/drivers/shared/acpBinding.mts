import { createHash } from 'node:crypto'
import type { RuntimeMember } from '../../../contracts.mjs'

// Desktop driver IDs are stable across a rebind. Consent must not be.
// Expose only an opaque version of the connection the user saw in the picker.
export function acpBinding(agent: RuntimeMember) {
  const { connection, agentId, providerId, modelId } = agent
  if (
    !agent.acpFiles ||
    !connection?.accountKey ||
    !connection.connectionId ||
    connection.configVersion == null ||
    connection.configVersion === '' ||
    !modelId ||
    !providerId
  )
    return
  return createHash('sha256')
    .update(
      JSON.stringify([
        agentId,
        providerId,
        modelId,
        connection.connectionId,
        connection.configVersion,
        connection.accountKey,
      ])
    )
    .digest('hex')
}
