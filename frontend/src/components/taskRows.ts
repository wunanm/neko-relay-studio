import type { RelayTask, NekoModelId } from '../types/relay'
import { DEFAULT_GPT_MODEL } from '../services/models'
import { coreLabel, nameOf, strategyName, type Summary } from '../services/core'
import { stageChipMeta, taskMembers } from './NekoRail'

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
