import { completion } from '../shared/completion.mjs'
export const kimiReady = () =>
  !!(process.env.MOONSHOT_API_KEY && /^[\w.-]+$/.test(process.env.KIMI_MODEL || ''))

export async function runKimi({
  handoffPrompt,
  signal,
  onDelta = undefined,
  images = [],
  tools = undefined,
}: {
  handoffPrompt?: string
  signal: AbortSignal
  onDelta?: Parameters<typeof completion>[3]['onDelta']
  images?: string[]
  tools?: object[]
}) {
  if (!kimiReady() || !process.env.MOONSHOT_API_KEY || !process.env.KIMI_MODEL)
    throw Error('Kimi 未配置 MOONSHOT_API_KEY 和 KIMI_MODEL')
  return completion(
    'https://api.moonshot.cn/v1/chat/completions',
    process.env.MOONSHOT_API_KEY,
    process.env.KIMI_MODEL,
    { handoffPrompt, signal, onDelta, images, tools },
    'Kimi'
  )
}
