import net from 'node:net'
import { isValidGptModelId } from './bridges.mjs'
import { fishMode } from './fish.mjs'
import { normalizeRelativePath } from './handoffBuilder.mjs'
import { FISH_REASONING_EFFORTS } from './orchestration/drivers/fish.mjs'
import { proxyPort } from './orchestration/drivers/shared/proxy.mjs'
import { httpError } from './store.mjs'

export { proxyPort }
export function workerModel(model: string) {
  if (typeof model !== 'string' || model.trim() !== model) throw httpError(400, '模型标识无效')
  if (model === 'acp' || model === 'kimi' || model === 'neko') return model
  if (!/^neko:[a-zA-Z0-9._-]{2,80}$/.test(model) && model !== 'dsh' && !isValidGptModelId(model))
    throw httpError(400, '请选择有效执行模型')
  return model
}
export function teamSettings(input: {
  files: string[]
  retroMode?: string
  retro?: boolean
  fishMode?: string
  directBailian?: boolean
  fishReasoningEffort?: string
  members?: string[]
  solo?: boolean
  worker?: string
  meeting?: boolean
  planner?: string
  reviewer?: string
  personal?: boolean
  useRules?: boolean
  blindReview?: boolean
  cap?: number
  maxFixes?: number
}) {
  if (!Array.isArray(input?.files) || !input.files.length || input.files.length > 100)
    throw httpError(400, '请指定 1–100 个允许修改的文件')
  const files = input.files.map((p) => normalizeRelativePath(p))
  if (
    new Set(files.map((f: string) => f.toLowerCase())).size !== files.length ||
    files.some((f) =>
      /(^|\/)(\.|node_modules\/|dist\/|credentials|secrets?|id_rsa)|\.(pem|key|pfx|p12|kdbx)$/i.test(f)
    )
  )
    throw httpError(400, '请勿选择重复路径、隐藏文件、密钥或依赖目录。')
  const retroMode = input.retroMode ?? (input.retro === true ? 'team' : 'local')
  if (!['local', 'auto', 'single', 'team'].includes(retroMode)) throw httpError(400, '复盘模式无效')
  const fishReasoningEffort = input.fishReasoningEffort ?? 'high'
  if (!FISH_REASONING_EFFORTS.includes(fishReasoningEffort))
    throw httpError(400, `大肥鱼思考档位应为 ${FISH_REASONING_EFFORTS.join(' / ')}。`)
  let members: string[] | undefined
  if (input.members != null && !input.solo) {
    if (!Array.isArray(input.members) || input.members.length < 1 || input.members.length > 6)
      throw httpError(400, '请选 1–6 名成员')
    members = [...new Set(input.members.map(workerModel))]
  }
  return {
    members,
    files,
    worker: workerModel(input.worker || 'dsh'),
    solo: input.solo === true,
    meeting: input.solo !== true && input.meeting !== false,
    planner:
      input.solo === true
        ? workerModel(input.worker || 'dsh')
        : input.planner
          ? workerModel(input.planner)
          : undefined,
    reviewer:
      input.solo === true
        ? workerModel(input.worker || 'dsh')
        : input.reviewer
          ? workerModel(input.reviewer)
          : undefined,
    retroMode,
    retro: retroMode !== 'local',
    personal: input.personal === true,
    useRules: input.useRules === true,
    fishMode: fishMode(input),
    fishReasoningEffort,
    directBailian: fishMode(input) === 'direct',
    blindReview: input.blindReview === true,
    cap: input.cap,
    maxFixes: input.maxFixes === 1 ? 1 : 0,
    phase: 'plan',
    calls: 0,
    fixes: 0,
    events: [],
    paused: false,
  }
}
export function failureReason(err: { message?: string }) {
  const msg = String(err?.message ?? err)
  if (/429|quota|usage.limit|rate.limit|insufficient.balance|余额不足|额度|限流|用量上限/i.test(msg))
    return '额度或速率受限。请等待恢复，或手动更换此步骤的模型。'
  if (/max-tokens|输出上限/.test(msg)) return '输出达到模型上限，已停止，建议缩小单步范围。'
  if (/\b(?:401|403)\b|authentication|login|sign in|登录|api.key/i.test(msg))
    return '请确认对应客户端已登录并有模型访问权限。'
  return msg.replace(/Bearer\s+\S+|sk-[\w-]{8,}/gi, '[已隐藏]').slice(0, 400)
}
export function checkProxy(port: number) {
  if (!proxyPort(port)) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port })
    const fail = () => {
      socket.destroy()
      reject(Error(`本地代理未监听端口 ${port}，请检查 HTTP / Mixed 代理。`))
    }
    socket
      .setTimeout(2000, fail)
      .once('error', fail)
      .once('connect', () => {
        socket.destroy()
        resolve(undefined)
      })
  })
}
export const supportsImages = (model: string, direct = false) =>
  model === 'dsh'
    ? direct
    : model === 'kimi'
      ? /k2\.[5-9]|vision|vl/i.test(process.env.KIMI_MODEL || '')
      : !['acp', 'neko-acp'].includes(model)
export * from './orchestration/drivers/bailian/cli.mjs'
