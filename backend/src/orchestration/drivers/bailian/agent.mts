import { textAgent } from '../shared/text.mts'
import { bailian, bailianModel } from './cli.mts'
import { rates } from './pricing.mts'
export function createAgent(
  binding: { providerId: string; connectionId: string; configVersion?: string; accountKey?: string | null },
  direct: { modelId: string; invoke: Parameters<typeof textAgent>[0]['invoke'] } | undefined,
  fishTurn?: Parameters<typeof textAgent>[0]['nativeTurn']
) {
  const { providerId, ...connection } = binding
  const options = {
    agentId: 'dsh',
    providerId,
    displayName: '大肥鱼',
    connection,
    metered: true,
    supportsEffort: true,
    nativeTurn: connection.connectionId === 'dsh-direct' ? fishTurn : undefined,
  }
  if (direct)
    return {
      ...textAgent({
        ...options,
        vision: direct.modelId === bailianModel,
        modelId: direct.modelId,
        invoke: direct.invoke,
        current: () => true,
      }),
      priced: true,
      billingRates: rates,
    }
  const key = process.env.BAILIAN_API_KEY
  if (key)
    return textAgent({
      ...options,
      vision: true,
      modelId: bailianModel,
      invoke: bailian,
      current: () => key === process.env.BAILIAN_API_KEY,
    })
}
