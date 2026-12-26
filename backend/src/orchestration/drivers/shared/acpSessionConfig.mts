import type { AcpReply } from '../../../acpSession.mjs'
function issue(code: string) {
  throw Object.assign(Error('ACP 未确认指定型号或权限。'), { code })
}
export function includesOption(option: NonNullable<AcpReply['configOptions']>[number], model: string) {
  return option.options?.some(
    (item) => item.value === model || item.options?.some((choice) => choice.value === model)
  )
}

// v1 uses session/set_config_option. Some agents expose the older
// session/set_model method. Matching is exact and includes the reasoning tier.
export async function bindAcpModel(
  rpc: (method: string, params: object) => Promise<AcpReply>,
  session: AcpReply,
  model: string
) {
  const { sessionId, configOptions, models } = session
  const selector = configOptions?.find((item) => item.category === 'model' || item.id === 'model')
  if (selector) {
    if (selector.currentValue === model) return
    if (!includesOption(selector, model)) issue('ACP_MODEL_UNAVAILABLE')
    const result = await rpc('session/set_config_option', { sessionId, configId: selector.id, value: model })
    if (!result?.configOptions?.some((item) => item.id === selector.id && item.currentValue === model))
      issue('ACP_MODEL_UNCONFIRMED')
    return
  }
  if (models?.currentModelId === model) return
  if (!models?.availableModels?.some((row) => row.modelId === model)) issue('ACP_MODEL_UNAVAILABLE')
  await rpc('session/set_model', { sessionId, modelId: model })
}
