import { statSync } from 'node:fs'
import path from 'node:path'
import { acpConnection } from './acpSession.mts'
import { runtimePaths } from './localPaths.mts'
import { httpError } from './storage.mts'

export const nekoAcpReady = () => !!runtimePaths.agy
function configuration() {
  const file = process.env.RELAY_ACP_EXE
  if (!file || !path.isAbsolute(file) || !statSync(file, { throwIfNoEntry: false })?.isFile())
    throw Error('未配置本地 ACP 程序')
  const args = JSON.parse(process.env.RELAY_ACP_ARGS || '[]')
  if (!Array.isArray(args) || args.some((x) => typeof x !== 'string')) throw Error('ACP 参数需要字符串数组')
  return { file, args }
}
export function acpReady() {
  try {
    configuration()
    return true
  } catch {
    return false
  }
}

// One temporary session per request. Only a trusted, locally configured executable is allowed.
export async function acpText({
  onDelta,
  workspacePath,
  signal,
  handoffPrompt,
  model = undefined,
  program = undefined,
  probe = false,
}: {
  onDelta?: (event: { type: string; textDelta: string }) => void
  workspacePath: string
  signal: AbortSignal
  handoffPrompt?: string
  model?: string
  program?: { file: string; args: string[]; env?: NodeJS.ProcessEnv }
  probe?: boolean
}) {
  const { file, args } =
    program ??
    (model === 'neko-acp'
      ? { file: runtimePaths.agy, args: ['acp', '--disable-telemetry'] }
      : configuration())
  if (!file) throw Error('未找到猫猫 agy，请在本机安装或配置 NEKO_AGY_PATH。')
  const stop = AbortSignal.any([signal, AbortSignal.timeout(180000)])
  stop.throwIfAborted()
  const connection = acpConnection({ file, args, env: program?.env }, workspacePath)
  try {
    return await connection.turn({ workspacePath, signal: stop, onDelta, handoffPrompt, probe })
  } finally {
    await connection.close()
  }
}

export function budget(
  team: {
    members?: string[]
    planner?: string
    worker?: string
    reviewer?: string
    solo?: boolean
    meeting?: boolean
    maxFixes: number
    difficulty?: string
    cap?: number | null
  },
  defaultModel?: string
) {
  const n = new Set(
    team.members || [team.planner || defaultModel, team.worker, team.reviewer || defaultModel]
  ).size
  const meeting = !team.solo && team.meeting && n > 1 ? n : 0
  const fixes = team.maxFixes * 2
  const base = 3 + meeting + fixes
  const reserve = team.difficulty === 'hard' ? 2 : 1
  const limit = team.cap ?? null
  if (limit !== null && (!Number.isSafeInteger(limit) || limit < base))
    throw httpError(400, `本轮至少需要 ${base} 次调用，手动上限须为整数`)
  return { base, meeting, fixes, estimate: base + reserve, limit }
}
// Older tasks used a generated numeric limit. Only an explicit cap is binding.
export const callLimit = (team: { cap?: number | null }) => team.cap ?? Infinity
