import { coreLabel, nameOf, type Summary, strategyName } from '../services/core'
import { DEFAULT_GPT_MODEL } from '../services/models'
import type { NekoModelId, RelayTask, TaskStage } from '../types/relay'

export function taskMembers(task: RelayTask): string[] {
  const team = task.team
  const gpt = task.gptModel || DEFAULT_GPT_MODEL
  if (!team)
    return task.topology === 'fanout' && task.lanes?.length
      ? [...new Set(task.lanes.map((lane) => lane.model))]
      : ['neko', gpt]
  if (team.solo) return [team.worker]
  return [
    ...new Set(
      team.members?.length ? team.members : [team.planner || gpt, team.worker, team.reviewer || gpt]
    ),
  ]
}

export function stageChipMeta(task: RelayTask): { cls: string; text: string; pulse?: boolean } {
  if (task.team?.paused) return { cls: 'c-gold', text: '已暂停' }
  const running = task.codexRunning || Boolean(task.lanes?.some((l) => l.status === 'RUNNING'))
  const stage: TaskStage = task.stage
  if (stage === 'NEKO_WORKING' || stage === 'CREATED') {
    return { cls: 'c-neko', text: '猫猫研发', pulse: true }
  }
  if (stage === 'WAITING_HANDOFF_APPROVAL') {
    return { cls: 'c-gold', text: '待你放行', pulse: true }
  }
  if (stage === 'GPT_WORKING') {
    return {
      cls: 'c-gpt',
      text: task.team ? '团队执行中' : running ? 'GPT 研发中' : '待派发 GPT',
      pulse: running || Boolean(task.team),
    }
  }
  if (stage === 'SELECT_LANE') {
    return { cls: 'c-gold', text: '待选优胜赛道', pulse: true }
  }
  if (stage === 'IN_REVIEW') {
    return { cls: 'c-lav', text: '👑 待终审' }
  }
  if (stage === 'REJECTED') return { cls: 'c-lav', text: '已结束，未采纳' }
  if (stage === 'APPROVED') {
    return { cls: 'c-ok', text: '已通过' }
  }
  return { cls: 'c-bad', text: task.team?.paused ? '已暂停' : '执行失败' }
}

export const NEKO_SHORT: Record<NekoModelId, string> = {
  carbon: '碳猫',
  neon: '氖猫',
  hydrogen: '氢猫',
  helium: '氦猫',
}

export type TaskRow = RelayTask | Summary

export function rowMeta(t: TaskRow) {
  if ('status' in t) {
    const members = t.teamIds ?? [t.author, t.reviewer].filter((id): id is string => !!id)
    const chip = {
      text: coreLabel(t.status),
      cls:
        t.status === 'completed'
          ? 'c-ok'
          : ['failed', 'blocked'].includes(t.status)
            ? 'c-bad'
            : t.status === 'needs_revision' || t.status.startsWith('awaiting_')
              ? 'c-gold'
              : 'c-lav',
      pulse: ['running', 'testing', 'verifying', 'reconnecting'].includes(t.status),
    }
    const summary = t.teamIds
      ? `${members.length} 人 · ${members.map(nameOf).join(' / ')}`
      : t.strategy
        ? `${strategyName(t.strategy)} · ${members.map(nameOf).join(' / ')}`
        : members.length
          ? members.map(nameOf).join(' → ')
          : '文本任务'
    return { members, summary, chip, laneCount: 0 }
  }
  const nk = NEKO_SHORT[t.nekoModel || 'carbon'] || '碳猫'
  const gp = (t.gptModel || DEFAULT_GPT_MODEL).replace(/^gpt-/i, '')
  const laneCount = t.lanes?.length || 0
  const chip = stageChipMeta(t)
  const members = taskMembers(t)
  const summary = t.team
    ? (t.team.solo ? '单 AI' : `${members.length} 人协作`) +
      ' · ' +
      (t.team.worker === 'dsh' ? '大肥鱼' : t.team.worker.replace(/^neko:/, ''))
    : t.topology === 'fanout'
      ? '并行赛马'
      : `${nk} · ${gp}`
  return { members, summary, chip, laneCount }
}
