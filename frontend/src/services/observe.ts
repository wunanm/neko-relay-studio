import { coreLabel, nameOf, reasons, stepTitle, toolTitle, workQueue, type Task } from './core'

export type State = Task['orchestration']
export type Call = State['invocations'][number]
type Activity = NonNullable<Call['activity']>[number]
export type Jump = (member: string, step?: string, file?: string, attempt?: string) => void
export const clock = (at: string) => new Date(at).toLocaleTimeString('zh-CN', { hour12: false })
export function elapsed(start: string, end?: string) {
  const seconds = Math.max(0, Math.floor(((end ? Date.parse(end) : Date.now()) - Date.parse(start)) / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}
export const workspaceOf = (c: Call) => c.native?.id
const ops: Record<string, string> = {
  workspace: '准备副本',
  start: '创建会话',
  resume: '续接会话',
  list: '浏览目录',
  read: '读取',
  search: '搜索',
  edit: '编辑',
  command: '运行命令',
  test: '运行测试',
  build: '试构建',
  mcp: '调用 MCP',
  checkpoint: '保存检查点',
}
export function operation(e: Activity) {
  return [ops[e.kind] ?? e.kind, e.file, e.count != null ? `${e.count} 个变更` : ''].filter(Boolean).join(' ')
}
export const liveCall = (c: Call) => c.status === 'running' && !c.endedAt
export function callText(c: Call) {
  const event = c.activity?.at(-1)
  if (c.reason) return reasons[c.reason] ?? c.reason
  const row = c.terminal?.at(-1)
  if (liveCall(c) && row && (!event || row.at >= event.at)) return row.text
  if (c.tool) return toolTitle(c.tool)
  if (event)
    return (
      operation(event) +
      (event.status === 'failed' ? ' · 失败' : event.status === 'running' ? '' : ' · 已完成')
    )
  return (
    c.publicSummary ||
    (
      {
        planner: '规划分工',
        plan_repair: '修正规划',
        review: '独立审查',
        visual_review: '视觉核对',
      } as Record<string, string>
    )[c.kind] ||
    stepTitle(c.nodeId)
  )
}
// Invocation order is reservation order. Parallel writers can finish in the opposite order.
export function latestSubmission(items: State['attempts']) {
  return items.reduce<State['attempts'][number] | undefined>((best, a) => {
    if (!a.files) return best
    return !best || (a.endedAt ?? '') >= (best.endedAt ?? '') ? a : best
  }, undefined)
}
export function lastCall(calls: Call[]) {
  return calls.filter(liveCall).at(-1) ?? calls.at(-1)
}

export type Point = {
  id: string
  title: string
  goal: string
  owner: string
  deps: string[]
  files: string[]
  calls: Call[]
  state: string
  label: string
  detail: string
  round?: number
  special?: boolean
}
export function graphPoints(task: Task) {
  const s = task.orchestration,
    nodes = s.plan?.nodes ?? [],
    q = workQueue(s)
  const calls = s.invocations.filter((c) => !c.planVersion || c.planVersion === s.planVersion)
  const plan = s.invocations.filter((c) => ['planner', 'plan_repair'].includes(c.kind))
  const planner = plan.at(-1)
  const points: Point[] = []
  const reason = s.blockedReason ?? s.failureReason
  const blocked = task.writebackIssue || (reason && (reasons[reason] ?? reason))
  const stop = ['paused', 'cancelled', 'cancelling', 'blocked', 'reconnecting', 'failed'].includes(s.status)
  const applyPlannerNodes = () => {
    const state = nodes.length ? 'succeeded' : s.status
    points.push({
      id: '@plan',
      owner: planner?.agentId ?? '',
      title: '需求规划',
      deps: [],
      goal: task.command,
      files: [],
      state,
      calls: plan,
      label: coreLabel(state),
      special: true,
      detail: nodes.length ? `${nodes.length} 个执行步骤` : blocked || s.planning?.repair || '分析需求与分工',
    })
  }
  if (planner || !nodes.length) {
    applyPlannerNodes()
  }
  for (const [i, n] of nodes.entries()) {
    const all = calls.filter((c) => c.nodeId === n.id && !plan.includes(c))
    const call = lastCall(all)
    const owner = (call && liveCall(call) && call.agentId) || s.handoffs?.[n.id]?.to
    const deps = n.dependsOn
    const waiting = deps.filter((d) => !['succeeded', 'skipped'].includes(s.nodeStates[d]?.status))
    let state = s.nodeStates[n.id]?.status ?? 'pending'
    let detail = n.goal
    const applyStatePending = () => {
      if (stop || s.status === 'awaiting_approval') detail = blocked || coreLabel(s.status)
      else if (waiting.length) detail = `等待 ${waiting.map((d) => stepTitle(d)).join('、')}`
      else if (q.queued.includes(n)) detail = '等待并发空位'
      else detail = '等待调度'
    }
    if (state === 'pending') {
      applyStatePending()
    } else if (call) detail = callText(call)
    const review = s.reviews?.at(-1)
    const matchesReturned = () =>
      s.status === 'needs_revision' &&
      review?.passed === false &&
      (all.some((c) => c.id === review.invocationId) ||
        (!all.length && (n.id === 'review' || n.role === 'reviewer')))
    const returned = matchesReturned()
    if (returned) {
      state = 'needs_revision'
      detail = review?.reason || '请核对审查意见'
    }
    if (state === 'running' && stop && (!call || !liveCall(call))) state = s.status
    const round = s.repairs?.filter((r) => r.nodeIds.includes(n.id)).at(-1)?.round ?? call?.repairRound
    const resolveNTitleI = () => ({
      id: n.id,
      title: `步骤 ${String(i + 1).padStart(2, '0')}`,
      goal: n.goal,
      owner:
        owner ||
        s.assignments?.[n.id] ||
        call?.agentId ||
        n.selection?.pinned ||
        s.selection.candidates?.[0] ||
        '',
      deps: deps.length ? deps : planner ? ['@plan'] : [],
      files: n.writeScope,
      calls: all,
      state,
      detail,
      round,
      label: returned
        ? '审查未通过'
        : state === 'pending'
          ? waiting.length
            ? '等待依赖'
            : q.queued.includes(n)
              ? '排队中'
              : '待执行'
          : coreLabel(state),
    })
    points.push(resolveNTitleI())
  }
  for (const op of s.operations ?? []) {
    const call = calls.find((c) => c.id === op.id)
    if (!call || !points.some((p) => p.id === op.parentNode)) continue
    const resolveOpNodeIdTitle = () => ({
      id: op.nodeId,
      title: op.kind === 'tool' ? `工具查询 ${op.index ?? ''}` : `子任务 ${op.requestId}`,
      owner: op.agentId,
      deps: [op.parentNode],
      goal: op.goal,
      files: [],
      calls: [call],
      special: true,
      state: op.status,
      label: coreLabel(op.status),
      detail:
        (op.reason && (reasons[op.reason] ?? op.reason)) ||
        op.goal + (op.ms === undefined ? '' : ` · ${op.ms} ms`),
    })
    points.push(resolveOpNodeIdTitle())
  }
  const applyNodesSProject = () => {
    const done = nodes.every((n) => ['succeeded', 'skipped'].includes(s.nodeStates[n.id]?.status))
    const state = task.writebackIssue ? 'blocked' : done || stop ? s.status : 'pending'
    const checks = (s.evidence ?? []).filter((e) => e.validity === 'valid')
    const visual = calls.filter((c) => c.kind === 'visual_review')
    points.push({
      id: '@gate',
      title: '验收与交付',
      owner: visual.find(liveCall)?.agentId ?? '',
      goal: blocked || s.planning?.acceptance?.join(' · ') || '核对候选版本与交付状态',
      state,
      label: state === 'pending' ? '待集成' : coreLabel(state),
      files: Object.keys(s.documents ?? {}),
      special: true,
      deps: nodes.filter((n) => !nodes.some((next) => next.dependsOn.includes(n.id))).map((n) => n.id),
      calls: visual,
      detail:
        blocked ||
        (s.decisions?.some((d) => d.kind === 'writebackRecovery')
          ? '已恢复中断的写回'
          : !done
            ? '等待上游完成'
            : checks.length
              ? `验收通过 ${checks.filter((e) => e.status === 'passed').length} / ${checks.length}`
              : coreLabel(state)),
    })
  }
  if (nodes.length && s.project) {
    applyNodesSProject()
  }
  return points
}

export const W = 202,
  H = 108,
  DX = 252,
  DY = 132
// Rank by dependencies, independent of serialization order. Keep invalid legacy graphs finite.
export function arrange(points: Point[]) {
  const ranks = new Map<string, number>(),
    left = new Set(points)
  for (let i = 0; i < points.length && left.size; i++)
    for (const p of left) {
      if (p.deps.some((id) => !ranks.has(id))) continue
      ranks.set(p.id, Math.max(0, ...p.deps.map((id) => 1 + (ranks.get(id) ?? 0))))
      left.delete(p)
    }
  const columns = Array.from({ length: 1 + Math.max(0, ...ranks.values()) }, () => [] as Point[])
  for (const p of points) columns[ranks.get(p.id) ?? 0].push(p)
  const rows = Math.max(1, ...columns.map((c) => c.length))
  const positions = columns.flatMap((c, i) =>
    c.map((p, j) => ({ p, x: i * DX, y: (j + (rows - c.length) / 2) * DY }))
  )
  return { positions, width: (columns.length - 1) * DX + W, height: (rows - 1) * DY + H }
}
export function person(id: string) {
  return id ? nameOf(id) : 'Neko'
}
