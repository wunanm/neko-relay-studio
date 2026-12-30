import type { TokenCount } from './contracts.mjs'
import { historyScore } from './historyScore.mts'
import { httpError } from './storage.mts'

export function difficultyOf(command = '', files: string[] = [], requested = 'auto') {
  if (!['easy', 'normal', 'hard', 'auto'].includes(requested)) throw httpError(400, '无效难度')
  if (
    requested === 'hard' ||
    files.length >= 4 ||
    /复杂|迁移|重构|并发|权限|安全|架构|数据库|事务|跨模块|支付|鉴权|加密|auth|migration|concurren|security|refactor|database|architectur/i.test(
      `${command} ${files.join(' ')}`
    )
  )
    return 'hard'
  return requested === 'auto' ? (files.length <= 1 && command.length <= 250 ? 'easy' : 'normal') : requested
}
type HistoryEvent = { role: string; phase?: string; note?: string; model?: string; usage?: TokenCount }
type HistoryTeam = {
  files?: string[]
  difficulty?: string
  planner?: string
  reviewer?: string
  worker?: string
  members?: string[]
  meeting?: boolean
  events?: HistoryEvent[]
  paused?: boolean
  phase?: string
  draftHash?: string
  fixes?: number
  rounds?: { events: HistoryEvent[]; ok: boolean; rework?: boolean; level?: string }[]
}
export type HistoryTask = { command?: string; gptModel?: string; stage?: string; team?: HistoryTeam }
export function assertReview(task: HistoryTask, team = task.team, final = false) {
  if (!team) return
  const level = difficultyOf(task.command, team.files, team.difficulty)
  const reviewer = team.reviewer || task.gptModel
  if (
    team.members &&
    [team.planner || task.gptModel, team.worker, reviewer].some((m) => !team.members?.includes(m ?? ''))
  )
    throw httpError(409, '角色必须由勾选的成员担任')
  if (
    (team.members?.length ?? 0) > new Set([team.planner || task.gptModel, team.worker, reviewer]).size &&
    !team.meeting
  )
    throw httpError(409, '额外成员需要开启团队讨论')
  if (level === 'hard') {
    const actual = final ? team.events?.findLast((e: { role: string }) => e.role === '审查')?.model : reviewer
    if (
      !actual ||
      actual === '工坊' ||
      /^(dsh|kimi|acp)$/i.test(actual) ||
      /^(dsh|kimi|acp)$/i.test(reviewer ?? '')
    )
      throw httpError(409, '复杂任务须由 Codex 或猫猫审查，请更换审查人。大肥鱼仍可负责实现。')
  }
  return level
}
const roles: Record<string, string> = {
  advise: 'advisor',
  plan: 'planner',
  resolve: 'planner',
  consult: 'worker',
  build: 'worker',
  challenge: 'reviewer',
  review: 'reviewer',
}
export function collectHistory(tasks: HistoryTask[]) {
  const stats = new Map<
    string,
    { attempts: number; successes: number; reworks: number; metered: number; tokens: number }
  >()
  for (const task of tasks) {
    const team = task.team
    if (!team) continue
    const level = difficultyOf(task.command, team.files, team.difficulty)
    const rounds = [...(team.rounds || [])]
    if (
      task.stage === 'APPROVED' ||
      (task.stage === 'FAILED' && !team.paused && team.phase === 'blocked' && team.draftHash)
    )
      rounds.push({
        events: team.events ?? [],
        ok: task.stage === 'APPROVED',
        rework: (team.fixes ?? 0) > 0,
        level,
      })
    for (const round of rounds) {
      const people = new Map<
        string,
        { key: string; calls: number; meter: number; total: number; answered: number }
      >()
      let current: null | { key: string; calls: number; meter: number; total: number; answered: number }
      function processE(e: HistoryEvent) {
        if (e.role === '调度') {
          const role =
            roles[e.phase ?? ''] ||
            (
              {
                拆解: 'planner',
                敲定方案: 'planner',
                实现建议: 'worker',
                实现: 'worker',
                审查: 'reviewer',
                交叉评议: 'reviewer',
              } as Record<string, string>
            )[e.note?.split(' · ').at(-1) ?? '']
          if (!role || !e.model) {
            current = null
            return
          }
          const key = [round.level || level, role, e.model].join('|')
          current = people.get(key) || { key, calls: 0, meter: 0, total: 0, answered: 0 }
          people.set(key, current)
          current.calls++
        } else if (e.role === '收到答复' && current) {
          current.answered++
          if (e.usage && [e.usage.input, e.usage.output].every((x) => Number.isSafeInteger(x) && x >= 0)) {
            current.meter++
            current.total += e.usage.input + e.usage.output
          }
        }
      }
      for (const e of round.events ?? []) {
        processE(e)
      }
      for (const x of people.values()) {
        if (!x.answered) continue
        const row = stats.get(x.key) || {
          attempts: 0,
          successes: 0,
          reworks: 0,
          metered: 0,
          tokens: 0,
        }
        row.attempts++
        row.successes += Number(round.ok)
        row.reworks += Number(!!round.rework)
        if (x.meter === x.answered) {
          row.tokens += x.total
          row.metered++
        }
        stats.set(x.key, row)
      }
    }
  }
  return [...stats].map(([key, row]) => {
    const [level, role, model] = key.split('|')
    return { level, role, model, ...row, score: historyScore(row) }
  })
}
