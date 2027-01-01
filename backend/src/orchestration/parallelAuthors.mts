import { executionText } from '../../../packages/protocol/index.mts'
import type { JobState, RuntimeMember, StepSpec } from '../contracts.mjs'

import { modelFamily } from './drivers/catalog.mts'

// A work instruction is distinct from implementing concurrent application logic.
// Only the current, unquoted imperative can add a scheduling constraint.
export function parallelRequest(command: string) {
  const { text, incomplete } = executionText(command)
  if (incomplete) return
  const clauses = text
    .replace(/(?:文案|提示|标题|标签|文字|消息)(?:改成|改为|更新为|替换为)[^，,。；;！？!?\n]*/gu, '')
    .split(/[，,。；;！？!?\n]/u)
  const instruction =
    /(?:并行|并发)(?:开发|编写|改动|修改|实现|修复)|(?:两人|两位|两个工友|两名工友|不同模型|跨模型).{0,12}(?:同时|并行)(?:动手|处理|分工|写|做)|\b(?:parallel_split|develop in parallel|parallel development)\b/iu
  const veto =
    /(?:不要|不必|不用|不需要|无需|禁止|别|避免|取消|不得|勿|不允许|不采用|不做|不要再|不再|不(?!同)).{0,12}(?:并行|并发|同时)|(?:do not|don't|avoid|no) .{0,18}parallel/iu
  // A request for a plan can expose serial dependencies for approval. An
  // explicit headcount or a separate execution order must still bind seats.
  const planningOnly =
    /^\s*(?:请|帮我|请帮我)?(?:先)?(?:规划|评估|设计|分析|讨论)\s*(?:并行|并发)开发(?:的?(?:方案|可行性|计划|可能性))?\s*$/u
  const seats = /(?:[两二三四234]\s*(?:名|位|人|个工友|个模型)|不同的?模型|跨模型|多模型)/u.test(text)
  if (
    clauses.some((c) => veto.test(c)) ||
    !clauses.some((c) => instruction.test(c) && (seats || !planningOnly.test(c)))
  )
    return
  const distinctModels = clauses.some(
    (c) =>
      /(?:不同的?模型|跨模型|多模型|\b(?:different models|cross-model)\b)/iu.test(c) &&
      !/(?:不|别|禁止|无需).{0,8}(?:不同|跨|多)模型/u.test(c)
  )
  return { distinctModels }
}

// A gateway prefix or effort selector does not make another model.
export function modelKey(model?: string) {
  return model
    ?.trim()
    .toLowerCase()
    .split('/')
    .at(-1)
    ?.replace(/-(?:low|medium|high|xhigh)$/, '')
}

export function bindParallel(
  state: JobState,
  command: string,
  seats: { agentId: string; modelId?: string }[]
) {
  const p = state.planning
  if (!p?.engineering || !p.team || !p.conversationExecution) return
  const demand = parallelRequest(command)
  if (!demand) return
  const minimum = p.independentReview ? 3 : 2
  const available = seats.filter((s) => p.team.members.includes(s.agentId))
  const count = demand.distinctModels
    ? new Set(available.map((s) => modelKey(s.modelId)).filter(Boolean)).size
    : available.length
  if (p.team.size < minimum || p.team.parallelism < 2 || count < minimum)
    throw Object.assign(
      Error(
        `并行开发${p.independentReview ? '和独立审查' : ''}需要至少 ${minimum} 位${demand.distinctModels ? '使用不同模型的' : ''}工友，请核对成员和并发设置。`
      ),
      { status: 409, code: 'TEAM_UNAVAILABLE' }
    )
  if (state.policy.budgets.maxCalls < minimum + 1)
    throw Object.assign(Error('请为规划、并行开发和要求的审查预留调用。'), {
      status: 409,
      code: 'BUDGET_EXCEEDED',
    })
  p.team.parallelAuthors = { minimum, ...demand }
}

export const parallelHint =
  '必须安排至少两位并行开发者。两个独立的文件分别交给不同的 developer，使用不同 slot，after 均为 []。写入范围必须非空且互斥，不能合并成一个开发步骤或串行依赖。'

// Simulate the wave scheduler, including the concurrency cap and any prerequisite.
// Counting author nodes alone would accept serial dependencies or a reused seat.
export function validateParallel(nodes: StepSpec[], parallelism: number) {
  const done = new Set<string>()
  while (done.size < nodes.length) {
    const ready = nodes
      .filter((n) => !done.has(n.id) && n.dependsOn.every((d) => done.has(d)))
      .slice(0, parallelism)
    if (!ready.length) break
    const writers = ready.filter((n) => n.writeScope.length)
    if (
      writers.some((a, i) =>
        writers
          .slice(i + 1)
          .some((b) => a.slot !== b.slot && !a.writeScope.some((f) => b.writeScope.includes(f)))
      )
    )
      return
    for (const node of ready) done.add(node.id)
  }
  throw Object.assign(Error(parallelHint), { code: 'TEAM_ROLE_CONFLICT', hint: parallelHint })
}

export const assignedTo = (state: JobState, node: StepSpec) =>
  state.handoffs?.[node.id]?.to ?? state.assignments?.[node.id] ?? node.selection?.pinned

// Recovery must preserve the cross-model requirement even when an alias is
// selected through a different connection or a prior author is now offline.
export function separateModel(
  state: JobState,
  node: StepSpec,
  candidate: RuntimeMember,
  agents: RuntimeMember[]
) {
  if (!state.planning?.team?.parallelAuthors?.distinctModels || node.role === 'planner') return true
  const key = modelKey(candidate.modelId)
  if (!key) return false
  for (const peer of state.plan.nodes) {
    if (peer.id === node.id || (node.slot && node.slot === peer.slot)) continue
    const owner = assignedTo(state, peer)
    const known =
      agents.find((a) => a.agentId === owner)?.modelId ??
      state.invocations.findLast((c) => c.agentId === owner && c.nodeId === peer.id)?.modelId
    if (!known || modelKey(known) === key) return false
    if (
      node.independenceRequired &&
      state.invocations.some((c) => c.nodeId === peer.id && modelKey(c.modelId) === key)
    )
      return false
  }
  return true
}

export function distinctProviders(agents: RuntimeMember[]) {
  const ids = new Map(agents.map((a) => [a.agentId, a]))
  return (author: string, reviewer: string) => {
    const a = ids.get(author),
      b = ids.get(reviewer)
    if (!a || !b) return false
    if (a.providerId && b.providerId && a.providerId !== b.providerId) return true
    const first = modelFamily(a),
      second = modelFamily(b)
    return !!first && !!second && first !== second
  }
}
