import { required } from '../required.mjs'
import type { StepSpec, JobState, RuntimeMember } from '../contracts.mjs'
import { firstPassPrior } from './bayes.mjs'
import { minTasks, policyVersion } from './experience.mjs'
import { blendHistory } from './decisionNetwork.mjs'
import { median } from './outcomes.mjs'
import { countedCalls } from './recovery.mjs'
// A preset may be overridden by the host. Task input selects only the preset.
const weights: Record<string, Record<string, number>> = {
  balanced: { capability: 0.4, history: 0.2, quota: 0.15, economy: 0.15, speed: 0.1 },
  quality: { capability: 0.3, history: 0.35, quota: 0.1, economy: 0.05, speed: 0.2 },
  economy: { capability: 0.3, history: 0.15, quota: 0.15, economy: 0.3, speed: 0.1 },
  speed: { capability: 0.25, history: 0.15, quota: 0.2, economy: 0.1, speed: 0.3 },
}

import { matchTeam, planningMinimum } from './team.mjs'

export function allowed(agent: RuntimeMember, state: JobState, planning = false) {
  if (state.selection.candidates && !state.selection.candidates.includes(agent.agentId)) return false
  if (agent.explicit && !state.authorizedApis?.includes(agent.agentId)) return false
  if (agent.explicit && !agent.priced) return true
  if (!agent.metered && !agent.priced) return true
  // Paid calls are proposed only for execution. The user grants them at plan approval.
  const { maxCost } = state.policy.budgets
  return (
    !planning &&
    agent.priced &&
    maxCost?.currency === 'CNY' &&
    maxCost.amount > 0 &&
    state.policy.unknownResources.allowedKinds.includes('unknown_quota') &&
    agent.current?.()
  )
}

const uncertainHealth = new Set(['CODEX_NOT_READY', 'NEKO_QUOTA_UNKNOWN', 'RESOURCE_CHECK_FAILED'])
export async function planningPool(state: JobState, agents: RuntimeMember[], signal?: AbortSignal) {
  return Promise.all(
    agents
      .filter((a: RuntimeMember) => allowed(a, state))
      .map(async (agent) => {
        try {
          if (agent.preparePlanning) {
            // Recheck a required member's read-only quota probe once. Never replay a turn.
            const probe = async (retry: boolean) => {
              try {
                if (!agent.preparePlanning) throw Error('RESOURCE_CHECK_FAILED')
                return await agent.preparePlanning(retry)
              } catch {
                return { status: 'unavailable', reason: 'RESOURCE_CHECK_FAILED' }
              }
            }
            const health = await probe(false),
              team = state.planning?.team
            if (
              state.planning?.native &&
              team?.mode === 'fixed' &&
              team.members.includes(agent.agentId) &&
              health?.status === 'unavailable' &&
              health.remaining !== 0 &&
              uncertainHealth.has(health.reason ?? '') &&
              !signal?.aborted
            ) {
              return { ...agent, health: await probe(true), probeFailure: health.reason }
            }
            return { ...agent, health }
          }
          await agent.prepare?.()
          return { ...agent }
        } catch {
          return { ...agent, health: { status: 'unavailable', reason: 'RESOURCE_CHECK_FAILED' } }
        }
      })
  )
}

// All Gemini variants draw from the same quota. A missing model affects just that variant.
const sharedCatReasons = new Set([
  'NEKO_QUOTA_EXHAUSTED',
  'NEKO_WEEKLY_LIMIT',
  'NEKO_HOURLY_LIMIT',
  'NEKO_QUOTA_UNKNOWN',
  'NEKO_LOGIN_REQUIRED',
  'NEKO_MISSING',
])
export const unavailable = new Set([
  ...sharedCatReasons,
  'NEKO_MODEL_UNAVAILABLE',
  'QUOTA_EXHAUSTED',
  'CHATGPT_LOGIN_REQUIRED',
  'CODEX_NOT_READY',
  'RESOURCE_CHECK_FAILED',
  'PINNED_MEMBER_UNAVAILABLE',
])

function affected(id: string, from: string, reason: string) {
  return id === from || (sharedCatReasons.has(reason) && id.startsWith('neko:gemini-'))
}

export function priorFailure(state: JobState, id: string) {
  return Object.values<{ from: string; reason: string }>(state.handoffs ?? {}).find((h) =>
    affected(id, h.from, h.reason)
  )?.reason
}

// Compare like-for-like access modes. A subscription is not a zero-yuan invoice.
type Experience = ReturnType<NonNullable<RuntimeMember['experienceFor']>>
type Profile = NonNullable<Extract<Experience, { profile: object | null }>['profile']>
function costMetric(paid: boolean, count: (metric: 'cost' | 'token') => number) {
  if (paid && count('cost') >= 2) return 'cost'
  return count('token') >= 2 ? 'token' : null
}
function costsFor(eligible: { agent: RuntimeMember; profile?: Profile | null }[], preference: string) {
  const result = new Map()
  for (const paid of [true, false]) {
    const pool = eligible.filter((r) => !!(r.agent.priced || r.agent.explicit) === paid)
    const reliable = (
      p: Profile | null | undefined,
      metric: 'cost' | 'token'
    ): p is Profile & { medianMicros: number; medianTokens: number } =>
      !!p &&
      p.tasks >= minTasks &&
      p[`${metric}Tasks`] >= minTasks &&
      Number.isFinite(p[metric === 'cost' ? 'medianMicros' : 'medianTokens'])
    const count = (metric: 'cost' | 'token') => pool.filter((r) => reliable(r.profile, metric)).length
    const metric = costMetric(paid, count)
    const base = paid ? 0 : 1
    if (!metric) continue
    const field = metric === 'cost' ? 'medianMicros' : 'medianTokens'
    const reference = median(
      pool.filter((r) => reliable(r.profile, metric)).map((r) => Number(r.profile?.[field]))
    )
    if (reference === null) continue
    // Only compare observed first-pass rates with sufficient like-for-like
    // evidence. Cheap retries must not buy a higher rank than reliable work.
    const quality = (profile: Profile | null | undefined) =>
      reliable(profile, metric) && profile.items >= minTasks && profile.firstItems >= 0
        ? firstPassPrior(profile.firstItems, profile.items)
        : null
    const best = Math.max(0, ...pool.map((row) => quality(row.profile) ?? 0))
    const referenceQualityCost = Math.min(
      ...pool.filter((row) => quality(row.profile) === best).map((row) => Number(row.profile?.[field]))
    )
    for (const { agent, profile } of pool) {
      const known = reliable(profile, metric)
      const value = known ? profile[field] : reference
      // Successful medians alone can reward cheap, frequently redone work.
      // Only apply the adjustment with comparable verified item histories.
      const retry =
        preference === 'economy' &&
        known &&
        profile.items >= minTasks &&
        profile.firstItems >= 0 &&
        pool.filter(
          (r) => reliable(r.profile, metric) && r.profile.items >= minTasks && r.profile.firstItems >= 0
        ).length >= 2
          ? Math.max(0, Math.min(0.25, ((profile.items - profile.firstItems) / (profile.items + 6)) * 0.5))
          : 0
      const rate = quality(profile)
      const lagging = rate !== null && best - rate >= 0.15 && value < referenceQualityCost
      const adjusted = lagging ? referenceQualityCost : value
      const efficiency = (reference + adjusted === 0 ? 0.5 : reference / (reference + adjusted)) * (1 - retry)
      result.set(agent.agentId, {
        score: 0.5 * base + 0.5 * efficiency,
        source: known ? metric : 'neutral',
        lagging,
        retry,
        reference,
        unit: metric === 'cost' ? 'CNY' : 'tokens',
      })
    }
  }
  return result
}

function rank(node: StepSpec, state: JobState, agents: RuntimeMember[], plan = state.plan) {
  const { preferred } = state.selection
  const planning = node.role === 'planner'
  const preference = state.policy.preference
  const defaults = weights[preference]
  const config = (agents[0]?.schedulingWeights as Record<string, Record<string, number>> | undefined)?.[
    preference
  ]
  const factors = Object.fromEntries(Object.entries(defaults).map(([k, v]) => [k, config?.[k] ?? v]))
  if (!Object.values(factors).every((n) => Number.isFinite(n) && n >= 0 && n <= 1) || !factors.capability) {
    throw Object.assign(Error('调度权重无效'), { code: 'INVALID_WEIGHTS' })
  }
  const excluded: { agentId: string; reason: string }[] = []
  const eligible = []
  for (const agent of agents) {
    const { agentId, capabilities, health } = agent
    const reason =
      priorFailure(state, agentId) ||
      (!allowed(agent, state, planning)
        ? '授权或预算范围'
        : health?.status !== 'available' || health?.remaining === 0
          ? '不可用或额度不足'
          : typeof agent.run !== 'function' ||
              !(node.capabilities ?? []).every((tag) => capabilities?.tags?.includes(tag))
            ? '缺少执行能力'
            : capabilities?.roles && !capabilities.roles.includes(node.role)
              ? '不支持该角色'
              : null)
    if (reason) {
      excluded.push({ agentId, reason })
      continue
    }
    const experience = agent.experienceFor?.(node, plan)
    const enabled = experience?.enabled ?? false,
      profile: (Profile & { bayes?: { versions: number } }) | null | undefined =
        experience && 'profile' in experience ? experience.profile : undefined,
      forecast = experience && 'forecast' in experience ? experience.forecast : undefined
    eligible.push({ agent, enabled, profile, forecast })
  }
  const costs = costsFor(eligible, preference)
  const compareHistory = eligible.some((r) => r.profile?.history != null)
  const latencies = eligible.flatMap(({ profile }) =>
    profile && profile.timedTasks >= minTasks && profile.medianMs != null ? [profile.medianMs] : []
  )
  const fastest = Math.max(100, Math.min(...latencies))
  const rows = eligible.map(({ agent, enabled, profile, forecast }) => {
    const { agentId, capabilities, health } = agent
    const structured =
      (planning && agent.structuredPlan) || (node.role === 'reviewer' && agent.structuredReview)
    const metrics =
      (agent.metrics as Record<string, { capability?: number; speed?: number }> | undefined)?.[node.role] ??
      {}
    const cost = costs.get(agentId)
    const timed =
      latencies.length > 1 && profile && profile.timedTasks >= minTasks && profile.medianMs != null
    // A new model keeps the same neutral prior as Beta(3,3). A missing duration is never zero.
    function resolveScores() {
      return {
        capability: metrics.capability ?? (structured ? 1 : 0.7),
        economy: cost?.score ?? (agent.priced || agent.explicit ? 0 : 1),
        quota: Number.isFinite(health?.remaining) ? Number(health?.remaining) / 100 : undefined,
        speed: timed
          ? fastest / Math.max(100, Number(profile?.medianMs))
          : (metrics.speed ?? (latencies.length > 1 ? 0.5 : undefined)),
        history:
          forecast?.probability != null && profile?.history != null
            ? blendHistory(profile.history, forecast.probability)
            : (profile?.history ?? (compareHistory ? 0.5 : undefined)),
      }
    }
    const scores: Record<string, number | undefined> = resolveScores()
    const known = Object.keys(scores).filter(
      (k) => Number.isFinite(scores[k]) && Number(scores[k]) >= 0 && Number(scores[k]) <= 1
    )
    const sum = known.reduce((v, k) => v + factors[k], 0)
    const effective = Object.fromEntries(known.map((k) => [k, factors[k] / sum]))
    const protocolPenalty =
      enabled && node.role === 'reviewer' && profile && (profile.reviewTasks ?? 0) >= minTasks
        ? Math.min(0.12, (0.18 * (profile.reviewFailures ?? 0)) / ((profile.reviewTasks ?? 0) + 2))
        : 0
    const score = Math.max(
      0,
      known.reduce((v, k) => v + effective[k] * Number(scores[k]), 0) - protocolPenalty
    )
    const priority = preferred.indexOf(agentId)
    function resolveReasons() {
      return [
        priority >= 0 && '优先成员',
        structured && (planning ? '支持结构化计划' : '支持结构化审查'),
        capabilities?.roles?.includes(node.role) && '角色匹配',
        agent.explicit
          ? '本次已允许使用兼容 API'
          : agent.priced
            ? '需确认付费预算'
            : agent.accessMode === 'cli_session'
              ? '使用订阅额度'
              : '本机执行',
        Number.isFinite(health?.remaining) && `可用额度 ${Math.round(Number(health?.remaining))}%`,
        profile?.history != null &&
          `参考 ${profile.tasks} 个同类${profile.origin === 'simulation' ? '模拟' : ''}任务`,
        profile?.bayes &&
          profile.history != null &&
          `贝叶斯平滑 · ${profile.bayes.versions} 个模型版本 · 首次通过 ${profile.firstItems}/${profile.items}`,
        protocolPenalty > 0 &&
          `同类审查 ${profile?.reviewTasks} 个任务中 ${profile?.reviewFailures} 个未形成有效结论`,
        forecast && '本机网络参与历史评分',
        timed && `用时中位数 ${profile?.medianMs} ms`,
        cost?.lagging && '同类任务一次通过率偏低，限制低用量加分',
        cost?.retry > 0 && '已考虑同类任务未一次通过的开销',
        cost?.source === 'cost' && `实扣中位数 ¥${Number(profile?.medianMicros) / 1e6}`,
        cost?.source === 'token' && `用量中位数 ${profile?.medianTokens} Token`,
      ]
    }
    const reasons = resolveReasons().filter(
      (reason): reason is string => typeof reason === 'string' && !!reason
    )
    function resolveDetail() {
      function resolveHistorySource() {
        return profile?.history != null ? 'observed' : profile?.tasks ? 'low' : 'none'
      }
      return {
        scores,
        effective,
        checkedAt: health?.checkedAt,
        origin: profile?.origin,
        ...(profile?.bayes && { bayes: profile.bayes }),
        ...(forecast && { network: { ...forecast, prior: profile?.history } }),
        duty: node.duty ?? node.role,
        items: profile?.items,
        firstItems: profile?.firstItems,
        retryAdjustment: cost?.retry ?? 0,
        economySource: cost?.source ?? 'access',
        reference: cost?.reference,
        unit: cost?.unit,
        medianMicros: profile?.medianMicros,
        tokenTasks: profile?.tokenTasks,
        costTasks: profile?.costTasks,
        historySource: !enabled ? 'disabled' : resolveHistorySource(),
        speedSource: timed ? 'observed' : metrics.speed != null ? 'configured' : 'unknown',
        capabilitySource: metrics.capability != null ? 'configured' : structured ? 'structured' : 'prior',
        tasks: profile?.tasks ?? 0,
        samples: profile?.samples ?? 0,
        first: profile?.first ?? 0,
        reworks: profile?.reworks ?? 0,
        medianMs: profile?.medianMs ?? null,
        medianTokens: profile?.medianTokens ?? null,
        lastEvidenceAt: profile?.updatedAt,
      }
    }
    return {
      agentId,
      score,
      priority: priority < 0 ? Infinity : priority,
      reasons,
      unknown: Object.keys(factors).filter((k) => !known.includes(k)),
      excluded,
      preference,
      detail: resolveDetail(),
    }
  })
  return rows.sort(
    (a, b) => a.priority - b.priority || b.score - a.score || a.agentId.localeCompare(b.agentId)
  )
}

function decision(
  node: StepSpec,
  chosen: ReturnType<typeof rank>[number],
  options: ReturnType<typeof rank>,
  version: number
) {
  return {
    kind: 'selection',
    nodeId: node.id,
    agentId: chosen.agentId,
    reasons: chosen.reasons,
    preference: chosen.preference,
    policyVersion,
    planVersion: version,
    excluded: chosen.excluded,
    unknown: chosen.unknown,
    candidates: options.map((c) => ({ agentId: c.agentId, score: +c.score.toFixed(4), ...c.detail })),
  }
}

// A revised plan must respect the same candidate list, shared quotas and independent roles.
export function replacement(state: JobState, node: StepSpec, reason: string, agents: RuntimeMember[]) {
  const from = assignedTo(state, node)
  const excluded = new Set(state.replans?.map((r) => r.from))
  const team = state.planning?.team
  const peers = team ? state.plan.nodes : state.plan.nodes.slice(-2)
  if (peers.includes(node)) {
    for (const peer of peers) {
      if (peer === node) continue
      excluded.add(assignedTo(state, peer))
      if (node.independenceRequired) {
        for (const attempt of state.attempts) if (attempt.nodeId === peer.id) excluded.add(attempt.agentId)
      }
    }
  }
  const choices = rank(
    node,
    state,
    agents.filter(
      (a) =>
        !a.explicit &&
        !a.metered &&
        !a.priced &&
        (!team || team.alternates?.includes(a.agentId)) &&
        !excluded.has(a.agentId) &&
        !affected(a.agentId, from, reason)
    )
  )
  if (choices.length) return decision(node, choices[0], choices, state.planVersion + 1)
}

// Only use seats that could lawfully plan this request. A fallback to the
// regular planner is preferable to an extra heavyweight classification call.
export function chooseTriageModel(state: JobState, pool: RuntimeMember[]): RuntimeMember | undefined {
  const team = state.planning?.team
  const candidates = pool.filter((agent) => {
    if (
      (team && !team.members.includes(agent.agentId)) ||
      !allowed(agent, state, true) ||
      agent.metered ||
      agent.priced ||
      agent.health?.status !== 'available' ||
      agent.health.remaining === 0 ||
      (state.context?.attachments?.length && !agent.capabilities?.inputTypes?.includes('image'))
    )
      return false
    const low =
      agent.reasoningEffort === 'low' ||
      agent.effort === 'low' ||
      (!agent.reasoningEffort && agent.agentId === 'codex') ||
      /(?:^|[-_.:/])(?:flash|haiku|low|hydrogen)(?:$|[-_.:/])/i.test(agent.modelId ?? '')
    if (!low) return false
    try {
      return !agent.current || agent.current()
    } catch {
      return false
    }
  })
  const rows = rank(
    { id: 'planning', role: 'planner', capabilities: ['text'], writeScope: [], dependsOn: [] },
    state,
    candidates
  )
  const eligible = rows.map((row) =>
    required(
      candidates.find((a) => a.agentId === row.agentId),
      'triage member'
    )
  )
  return (
    eligible.find((a) => {
      const acp = a.capabilities?.acp
      return acp && 'state' in acp && acp.state === 'connected'
    }) ?? eligible[0]
  )
}

function family(agent: RuntimeMember) {
  const model = agent.modelId?.toLowerCase()
  if (!model) return
  if (/(?:^|[/:])(?:gpt|o[1-9]|codex)/.test(model)) return 'gpt'
  return model.match(/(?:^|[/:])(claude|gemini|deepseek|kimi|qwen|llama|mistral|grok)/)?.[1]
}

function distinctProviders(agents: RuntimeMember[]) {
  const ids = new Map(agents.map((a) => [a.agentId, a]))
  return (author: string, reviewer: string) => {
    const a = ids.get(author),
      b = ids.get(reviewer)
    if (!a || !b) return false
    if (a.providerId && b.providerId && a.providerId !== b.providerId) return true
    const first = family(a),
      second = family(b)
    return !!first && !!second && first !== second
  }
}

// Reuse the exact assignment solver for constrained teams. Never replace a
// fixed seat or silently skip a planner in order to change model families.
function reviewTeam(
  nodes: StepSpec[],
  choices: ReturnType<typeof rank>[],
  team: JobState['planning']['team'],
  planner: string | undefined,
  different: ReturnType<typeof distinctProviders>
) {
  const initial = matchTeam(nodes, choices, team, planner)
  const review = nodes.findIndex((n) => n.independenceRequired)
  if (
    review < 0 ||
    initial.every((row, i) => i === review || different(row.agentId, initial[review].agentId))
  )
    return initial
  for (const { agentId } of choices[review]) {
    if (!team.members.includes(agentId)) continue
    const constrained = choices.map((rows, i) =>
      rows.filter((row) => (i === review ? row.agentId === agentId : different(row.agentId, agentId)))
    )
    if (constrained.some((rows) => !rows.length)) continue
    try {
      return matchTeam(nodes, constrained, team, planner)
    } catch (error) {
      if (
        !(
          error instanceof Error &&
          'code' in error &&
          ['TEAM_UNAVAILABLE', 'TEAM_ROLE_CONFLICT'].includes(String(error.code))
        )
      )
        throw error
    }
  }
  return initial
}

export function choosePlanner(state: JobState, agents: RuntimeMember[], node: StepSpec) {
  const team = state.planning?.team
  if (team) agents = agents.filter((a) => team.members.includes(a.agentId))
  const planners = state.context?.attachments?.length
    ? agents.filter((a) => a.capabilities?.inputTypes?.includes('image'))
    : agents
  const ready = rank(node, state, planners)
  if (!ready.length) return null
  state.planning.memberCount = rank({ ...node, role: 'developer' }, state, agents).length
  if (team)
    state.planning.memberCount = Math.min(
      team.size,
      agents.filter(
        (a) => a.health?.status === 'available' && a.health.remaining !== 0 && !priorFailure(state, a.agentId)
      ).length
    )
  return decision(node, ready[0], ready, state.planVersion + 1)
}

export function assignPlan(plan: JobState['plan'], state: JobState, agents: RuntimeMember[]) {
  const assignments: Record<string, string> = {}
  const decisions: ReturnType<typeof decision>[] = []
  const different = distinctProviders(agents)
  const choices = plan.nodes.map((node) =>
    rank(node, state, agents, plan).filter(
      (row) =>
        (!node.selection?.pinned || row.agentId === node.selection.pinned) &&
        (!node.selection?.candidates || node.selection.candidates.includes(row.agentId))
    )
  )
  if (choices.some((rows) => !rows.length))
    throw Object.assign(Error('没有可用成员'), { code: 'NO_ELIGIBLE_MEMBER' })
  const team = state.planning?.team
  if (team) {
    const planner =
      state.decisionTier === 'L1'
        ? undefined
        : state.invocations.findLast((c) => c.kind === 'planner' || c.kind === 'plan_repair')?.agentId
    // Schedule distinct people, then reuse each binding across its ordered steps.
    const groups = new Map<string | number, number[]>()
    plan.nodes.forEach((node, i) => {
      const key = node.slot ?? node.id
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key)?.push(i)
    })
    const indexes = [...groups.values()]
    const common = indexes.map((group) =>
      choices[group[0]].flatMap((c) => {
        const steps = group.map((i: number) =>
          choices[i].find((row: { agentId: string }) => row.agentId === c.agentId)
        )
        if (steps.some((step) => !step)) return []
        return [
          { ...c, score: steps.reduce((sum, r) => sum + required(r, 'candidate').score, 0) / steps.length },
        ]
      })
    )
    const selected = reviewTeam(
      indexes.map((group) => plan.nodes[group[0]]),
      common,
      team,
      planner,
      different
    )
    const owners = new Map([...groups.keys()].map((key, i) => [key, selected[i].agentId]))
    const standby: Record<string, string[]> = {}
    plan.nodes.forEach((node, i) => {
      const row = required(
        choices[i].find((c: { agentId: string }) => c.agentId === owners.get(node.slot ?? node.id)),
        'row'
      )
      assignments[node.id] = row.agentId
      row.reasons.push(Object.hasOwn(team.roles ?? {}, row.agentId) ? '用户指定职责' : '按整组分工匹配')
      decisions.push(decision(node, row, choices[i], state.planVersion + 1))
      const ids = choices[i]
        .map((r: { agentId: string }) => r.agentId)
        .filter((id) => team.alternates?.includes(id))
      if (ids.length) standby[node.id] = ids
    })
    return { assignments, decisions, standby }
  }
  // Pick a pair jointly. A flexible author must not consume the only reviewer.
  const last = plan.nodes.length - 1
  const selected = choices.map((rows) => rows[0])
  if (last > 0) {
    const pairs = choices[last - 1].flatMap((a) =>
      choices[last].filter((b: { agentId: string }) => b.agentId !== a.agentId).map((b) => [a, b])
    )
    if (!pairs.length) throw Object.assign(Error('需要两位成员'), { code: 'NEED_DISTINCT_AGENTS' })
    const cost = (pair: ReturnType<typeof rank>) =>
      pair.reduce(
        (n, r) => n + (Number.isFinite(r.priority) ? r.priority : state.selection.preferred.length),
        0
      )
    const independent = (pair: ReturnType<typeof rank>) =>
      Number(!!plan.nodes[last].independenceRequired && different(pair[0].agentId, pair[1].agentId))
    pairs.sort(
      (a, b) =>
        independent(b) - independent(a) ||
        cost(a) - cost(b) ||
        b[0].score + b[1].score - (a[0].score + a[1].score)
    )
    ;[selected[last - 1], selected[last]] = pairs[0]
  }
  plan.nodes.forEach((node, i) => {
    const row = selected[i]
    if (node.independenceRequired) row.reasons.push('与实现者独立')
    else if (node.id === 'right') row.reasons.push('分开执行两项工作')
    assignments[node.id] = row.agentId
    if (row !== choices[i][0]) row.reasons.push('兼顾两位成员的分工')
    decisions.push(decision(node, row, choices[i], state.planVersion + 1))
  })
  if (!state.selection.autoHandoff) return { assignments, decisions }
  const standby: Record<string, string[]> = {}
  const free = new Set(agents.filter((a) => !a.explicit && !a.metered && !a.priced).map((a) => a.agentId))
  plan.nodes.forEach((node, i) => {
    if (node.competition || node.selection?.pinned) return
    // The two execution roles stay distinct, including during a repeat review.
    const excluded = new Set([assignments[node.id]])
    if (last > 0 && i >= last - 1) excluded.add(selected[i === last ? last - 1 : last].agentId)
    const ids = choices[i]
      .map((c: { agentId: string }) => c.agentId)
      .filter((id) => free.has(id) && !excluded.has(id))
    if (ids.length) standby[node.id] = ids
  })
  return { assignments, decisions, standby }
}

// Keep all retained assignments intact. A recovery reviewer must not be a
// past or current author, or take a seat reserved by a fixed team.
export function chooseRecoveryReviewer(state: JobState, node: StepSpec, pool: RuntimeMember[]) {
  const team = state.planning.team
  if (team && (team.mode !== 'auto' || state.plan.nodes.length >= team.size)) return
  const authors = new Set(state.plan.nodes.map((n) => assignedTo(state, n)))
  for (const attempt of state.attempts)
    if (state.plan.nodes.some((n) => n.id === attempt.nodeId)) authors.add(attempt.agentId)
  const candidates = pool.filter(
    (a) =>
      !authors.has(a.agentId) &&
      !a.explicit &&
      !a.metered &&
      !a.priced &&
      (!team || team.members.includes(a.agentId)) &&
      state.selection.candidates?.includes(a.agentId)
  )
  const choices = rank(node, state, candidates)
  const different = distinctProviders(pool)
  const best = choices.find((c) => [...authors].every((id) => different(id, c.agentId))) ?? choices[0]
  return best && decision(node, best, choices, state.planVersion + 1)
}

export const assignedTo = (state: JobState, node: StepSpec) =>
  state.handoffs?.[node.id]?.to ?? state.assignments?.[node.id] ?? node.selection?.pinned

// Approved assignments never change. A replacement gets its own invocation and reservation.
export function handoff(
  state: JobState,
  node: StepSpec,
  from: string,
  reason: string,
  agents: RuntimeMember[],
  now: string,
  call?: { id: string }
) {
  const planning = node.role === 'planner'
  const tiered = !planning && state.decisionTier && state.mode === 'smart'
  const recoverable =
    tiered && ['429', 'HTTP_429', 'RATE_LIMITED', 'TIMEOUT', 'R1_EXHAUSTED'].includes(reason)
  if (
    !state.selection.autoHandoff ||
    state.handoffs?.[node.id] ||
    (!unavailable.has(reason) && !recoverable) ||
    state.nodeStates[node.id]?.repairStage === 'R3_ESCALATED' ||
    state.invocations.some((c) => c.status === 'unknown') ||
    (reason === 'TIMEOUT' &&
      !state.invocations.some(
        (c) => c.id === call?.id && c.providerCallState === 'definitely_not_executed'
      )) ||
    state.blockedReason ||
    !['queued', 'running', 'planning'].includes(state.status)
  )
    return false
  const approved = planning ? state.selection.candidates : state.standby?.[node.id]
  if (!approved?.length) return false
  const team = state.planning?.team
  const peers = planning ? [] : team ? state.plan.nodes : state.plan.nodes.slice(-2)
  const peer = peers.some((n) => n.id === node.id) && peers.find((n) => n.id !== node.id)
  const pool = agents.filter(
    (a) =>
      (!planning || !state.context?.attachments?.length || a.capabilities?.inputTypes?.includes('image')) &&
      (!team ||
        (planning
          ? team.members.includes(a.agentId)
          : !peers.some(
              (n) =>
                n.id !== node.id &&
                (assignedTo(state, n) === a.agentId ||
                  state.attempts.some((t) => t.nodeId === n.id && t.agentId === a.agentId))
            ))) &&
      approved.includes(a.agentId) &&
      !a.explicit &&
      !a.metered &&
      !a.priced &&
      !affected(a.agentId, from, reason) &&
      (!peer || a.agentId !== assignedTo(state, peer))
  )
  const choices = rank(node, state, pool)
  const [next] = choices
  if (!next) return false
  const remaining = planning
    ? planningMinimum(team)
    : Object.entries<{ status: string }>(state.nodeStates).filter(
        ([id, s]) => id === node.id || s.status === 'pending'
      ).length
  const { maxCalls, maxWallMs } = state.policy.budgets
  if (
    countedCalls(state.invocations) + remaining + Number(!!state.planning?.visual) > maxCalls ||
    (state.startedAt && Date.parse(now) - Date.parse(state.startedAt) >= maxWallMs)
  )
    return false
  state.handoffs ??= {}
  state.handoffs[node.id] = {
    from,
    to: next.agentId,
    reason,
    at: now,
    invocationId: call?.id,
    reasons: next.reasons,
    selection: decision(node, next, choices, state.planVersion),
  }
  if (node.slot) {
    for (const other of peers) {
      if (
        other.slot === node.slot &&
        other.id !== node.id &&
        state.nodeStates[other.id].status === 'pending'
      ) {
        state.handoffs[other.id] = {
          ...state.handoffs[node.id],
          selection: decision(other, next, choices, state.planVersion),
        }
      }
    }
  }
  state.nodeStates[node.id] = {
    status: 'pending',
    updatedAt: now,
    repairRound: state.nodeStates[node.id].repairRound,
    ...(tiered && {
      repairStage: 'R2_HANDOFF',
      inPlaceRepairs: state.nodeStates[node.id].inPlaceRepairs,
      retryReason: state.nodeStates[node.id].retryReason,
    }),
  }
  return true
}
