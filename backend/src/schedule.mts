import { agents, nekoQuota } from './agents.mjs'
import { billing } from './billing.mjs'
import { accountQuota, remainingPercent } from './limits.mjs'
import { collectHistory, difficultyOf } from './performance.mjs'
import { httpError } from './store.mjs'

export function assign(
  {
    pool,
    command,
    files,
    difficulty = 'auto',
  }: { pool: string[]; command: string; files?: string[]; difficulty?: string },
  {
    codex,
    neko,
    money,
    installed,
  }: {
    codex?: { windows: Parameters<typeof remainingPercent>[0]; source?: string }
    neko?: string
    money?: { coupons?: number | null; error?: string }
    installed: { dsh?: boolean; neko?: boolean; codex?: boolean }
  },
  tasks: import('./performance.mjs').HistoryTask[] = []
) {
  if (
    !Array.isArray(pool) ||
    pool.length < 1 ||
    pool.length > 6 ||
    !pool.every(
      (x) => typeof x === 'string' && /^(neko:[\w.-]{2,80}|neko|neko-acp|kimi|acp|dsh|gpt-[\w.-]+)$/.test(x)
    )
  )
    throw httpError(400, '请选择可识别的成员')
  const level = difficultyOf(command, files, difficulty)
  const records = collectHistory(tasks).filter((r) => r.level === level && pool.includes(r.model))
  const delta = (id: string, role: string) =>
    records.find((r) => r.model === id && r.role === role)?.score || 0
  const notes: string[] = []
  const available = [...new Set(pool)].flatMap((id) => {
    if (id === 'kimi' || id === 'acp') {
      notes.push(`${id} 额度未知，跳过，请手动指定`)
      return []
    }
    const fish = id === 'dsh',
      cat = id.startsWith('neko')
    function resolveGroup() {
      return id.startsWith('neko:gemini')
        ? 'Gemini Models'
        : /^neko:(claude|gpt)/.test(id)
          ? 'Claude and GPT models'
          : ''
    }
    const group = resolveGroup()
    const percents = (neko || '').split('\n').flatMap((row: string) => {
      const [g, , v] = row.split('\t')
      return (group ? g === group : true) && /^\d+(\.\d+)?%$/.test(v) && parseFloat(v) <= 100
        ? [parseFloat(v)]
        : []
    })
    function resolveLeft() {
      return cat ? (percents.length ? Math.min(...percents) : null) : remainingPercent(codex?.windows)
    }
    const left = fish ? money?.coupons : resolveLeft()
    function resolvePresent() {
      return fish ? installed.dsh : cat ? installed.neko : installed.codex
    }
    const present = resolvePresent()
    const unit = fish ? '元' : '%'
    function applyPresentNumberIsFinite() {
      notes.push(`${id} ${!present ? '未安装' : left === 0 ? '已用尽' : '额度未知'}，跳过`)
      return []
    }
    if (!present || typeof left !== 'number' || !Number.isFinite(left) || left <= 0) {
      return applyPresentNumberIsFinite()
    }
    notes.push(`${id} ${left}${unit}`)
    const low = left < (fish ? 5 : 15)
    if (low) notes.push(`${id} 余量偏低`)
    function resolveQuality() {
      return fish ? 0 : /(?:^|[-:.])(low|hydrogen|mini)(?:$|[-:.])/i.test(id) ? 1 : 2
    }
    const quality = resolveQuality()
    return [{ id, fish, quality, score: (low ? -150 : 0) + (fish ? 30 : Math.min(left, 70)) }]
  })
  if (!available.length)
    throw httpError(409, `没有可确认额度的成员，请检查登录或手动指定。${notes.join('，')}`)
  const pick = (
    list: typeof available,
    role: string,
    bonus: (member: (typeof available)[number]) => number
  ) =>
    list
      .map((x) => ({ ...x, value: x.score + bonus(x) + delta(x.id, role) }))
      .sort((a, b) => b.value - a.value)[0]
  const eligible = available.filter((x) => level !== 'hard' || !x.fish)
  if (!eligible.length)
    throw httpError(409, '复杂任务没有可用的 Codex 或猫猫审查人，请调整成员或等待额度恢复。')
  const worker = pick(available, 'worker', (x: { quality: number; fish: unknown }) =>
    level === 'hard' ? x.quality * 45 : x.fish ? (level === 'easy' ? 88 : 55) : x.quality * 6
  )
  const independent = eligible.filter((x) => x.id !== worker.id && x.score >= 0)
  const leads = available.filter((x) => x.id !== worker.id && x.score >= 0 && !x.fish)
  const lead = pick(leads.length ? leads : available, 'planner', (x: { quality: number }) => x.quality * 32)
  const third = independent.filter((x) => x.id !== lead.id && !x.fish)
  const reviewer = pick(
    third.length ? third : independent.length ? independent : eligible,
    'reviewer',
    (x: { quality: number }) => x.quality * 35
  )
  notes.push(
    !records.length
      ? '同难度暂无历史，按额度与角色分配'
      : records
          .map(
            (r) =>
              r.model +
              ' ' +
              (
                { planner: '规划', worker: '执行', reviewer: '审查', advisor: '顾问' } as Record<
                  string,
                  string
                >
              )[r.role] +
              ' ' +
              r.attempts +
              '轮，返工' +
              Math.round((r.reworks / r.attempts) * 100) +
              '%，' +
              (r.metered ? `${Math.round(r.tokens / r.metered)} Token/轮` : '用量未知') +
              '，修正' +
              r.score.toFixed(1)
          )
          .join('；')
  )
  const label = { easy: '简单', normal: '常规', hard: '复杂' }[level]
  return {
    members: available.map((x) => x.id),
    planner: lead.id,
    worker: worker.id,
    reviewer: reviewer.id,
    level,
    note:
      label +
      ' · ' +
      notes.join('，') +
      '。' +
      (level === 'hard'
        ? '复杂任务优先高能力模型。'
        : worker.fish
          ? '百炼负责实现。'
          : '依据余量选择实现者。') +
      (worker.id === reviewer.id ? '本次为同模型自查。' : '独立复审。') +
      (pool.some((id) => id.startsWith('gpt-')) && codex?.source?.includes('快照')
        ? ' Codex 使用本机会话快照。'
        : ''),
  }
}
export async function readings(port: number, dshPath: () => Promise<unknown>) {
  const [codex, neko, money, installed, dsh] = await Promise.all([
    accountQuota(port),
    nekoQuota(port),
    billing(),
    agents(),
    dshPath().then(
      () => true,
      () => false
    ),
  ])
  return { codex, neko, money, installed: { ...installed, dsh } }
}
