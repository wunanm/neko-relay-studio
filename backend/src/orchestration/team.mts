import type { JobRecord, JobState, RuntimeMember, StepSpec } from '../contracts.mjs'
import { catSeat } from '../storage.mts'
import { nodeEntry, projectAdapter } from './adapterCatalog.mts'
import { businessFile } from './exploration.mts'
import { assignOps, retainedPaths } from './fileOps.mts'
import { sharedFiles } from './merge.mts'
import { parallelHint, validateParallel } from './parallelAuthors.mts'
import { names, projectPlan } from './project.mts'
import { reservedFile } from './projectScripts.mts'

export const duties = [
  'developer',
  'frontend',
  'backend',
  'architect',
  'researcher',
  'tester',
  'reviewer',
  'integrator',
]
const writers = new Set(['frontend', 'backend', 'developer', 'integrator'])
function error(code: string, message: string): never {
  throw Object.assign(Error(message), { code, status: 400 })
}

// A planning attempt must leave enough calls for every required contributor.
export const planningMinimum = (team: {
  mode: string
  size: number
  parallelAuthors?: { minimum: number }
}) => (team && team.mode !== 'auto' ? 1 + team.size : 1 + (team?.parallelAuthors?.minimum ?? 1))

export function teamSettings(
  input: NonNullable<import('../contracts.mjs').DraftInput['team']>,
  selection: { candidates?: string[] },
  budget: number,
  agents: RuntimeMember[],
  allowPriced = false
) {
  const { mode, size, parallelism, roles = {}, alternates = [] } = input
  const candidates = selection.candidates
  if (
    !mode ||
    !['auto', 'count', 'fixed'].includes(mode) ||
    !Array.isArray(candidates) ||
    !candidates.length ||
    new Set(candidates.map(catSeat)).size !== candidates.length ||
    !Array.isArray(alternates) ||
    !alternates.every((id) => candidates.includes(id)) ||
    new Set(alternates).size !== alternates.length
  )
    error('INVALID_TEAM', '请选择不同的成员，候补必须在授权范围内。')
  const members = candidates.filter((id: string) => !alternates.includes(id))
  if (
    size === undefined ||
    !Number.isInteger(size) ||
    size < 1 ||
    size > members.length ||
    size > 32 ||
    (mode === 'fixed' && members.length !== size)
  )
    error('TEAM_SIZE', '正式成员不足。请选择更多成员或调整人数，目前每份计划最多 32 个分工。')
  if (parallelism === undefined || !Number.isInteger(parallelism) || parallelism < 1 || parallelism > size)
    error('TEAM_CONCURRENCY', '并发人数应在 1 到团队人数之间。')
  if (
    !roles ||
    typeof roles !== 'object' ||
    Array.isArray(roles) ||
    Object.entries<string>(roles).some(
      ([id, role]) => mode !== 'fixed' || !members.includes(id) || !duties.includes(role)
    ) ||
    Object.values(roles).filter((r) => r === 'reviewer').length > 1 ||
    (size === 1 && Object.values(roles).includes('reviewer'))
  )
    error('TEAM_ROLE_CONFLICT', '独立审查需要其他成员交付，请指定一位审查人，或将职责改为自动。')
  if (budget < planningMinimum({ mode, size }))
    error('BUDGET_EXCEEDED', '请为规划和每位正式成员预留一次调用。')
  const pool = members
    .map((id: string) => agents.find((a) => a.agentId === id))
    .filter((a): a is RuntimeMember => !!a && a.health?.status !== 'unavailable' && a.health?.remaining !== 0)
  if (pool.length < (mode === 'auto' ? 1 : size))
    error('TEAM_UNAVAILABLE', '可用成员或额度不足，请调整人员、数量或稍后重试。')
  if (!pool.some((a) => (!a.priced && !a.metered) || (allowPriced && a.priced)))
    error('NO_PLANNER', '至少需要一位可规划的正式成员。')
  if (
    alternates.some(
      (id: string) => !agents.some((a) => a.agentId === id && !a.metered && !a.priced && !a.explicit)
    )
  )
    error('INVALID_TEAM', '候补仅支持本机或订阅成员。')
  return { mode, size, parallelism, roles, members, alternates }
}

export function teamInstructions(
  team: JobState['planning']['team'],
  engineering = false,
  native = false,
  requireReview = false
) {
  return [
    '使用 team 策略，规划整组实际分工。' +
      (engineering
        ? 'slot 为从 1 连续编号的正式成员。允许一人分多步，同一 slot 保持同一职责并顺序执行，' +
          (native
            ? '同文件分工必须并行，各自只修改负责部分。在 after 中引用某文件作者时必须依赖其全部并行作者。若需自主裁决，给最后的 integrator 同一文件写权限并依赖全部作者，其他下游再依赖它。独立文件优先分工，避免无必要重复。'
            : '每个文件只归一个步骤。') +
          '审查独占一个 slot。'
        : '一个步骤对应一名不同的正式成员。') +
      (team.parallelAuthors
        ? parallelHint
        : team.mode === 'auto'
          ? `简单任务用一人，最多 ${team.size} 人。`
          : `必须恰好 ${team.size} 人，不得减员。`),
    'taskType 从 feature_development/bug_fix/refactor/testing/research/docs/integration/other 选择，difficulty 从 low/medium/high 选择。why 简述分工理由，acceptance 是 1 至 5 条可验证条件组成的字符串数组。使用中文描述分工。人数不得超出 memberCount，步骤数不得超出 callsForExecution。',
    'steps 依执行顺序列出。每项仅含 ' +
      (engineering ? 'slot、' : '') +
      'goal、files、duty、after。after 是依赖的前序步骤编号数组，从 1 开始。没有依赖时为 []。并行工作不互相依赖。',
    'duty 可选 ' +
      duties.join('/') +
      '。须覆盖用户指定的各职责及其数量 ' +
      JSON.stringify(Object.values(team.roles ?? {})) +
      '。未指定的职责按需分配。',
    'project 只有 developer、frontend、backend、integrator 可以写文件，逐人列出' +
      (native ? '非空' : '非空且互斥') +
      '的路径。其他人 files 必须为 []。让实现步骤依赖前置研究与接口设计，若安排 tester 验收则依赖所检查的实现。text 各步骤 files 均为 []，交付合并成文。每位成员须有实质工作。',
    (requireReview
      ? '必须安排一位独立 reviewer，独占最后一个 slot。'
      : '独立审查 reviewer 可选，最多一位，必须最后执行。') +
      'tester 提供具体边界用例与检查结果，不冒充已运行测试。字段 deliverable、strategy、taskType、difficulty、why、acceptance、steps。',
  ]
}

export function teamPlan(
  task: JobRecord,
  draft: {
    steps: { goal?: string; duty: string; files: string[]; after: number[]; slot?: number }[]
    deliverable: string
    taskType?: string
    difficulty?: string
  },
  available: number
) {
  const { steps, deliverable, taskType, difficulty } = draft
  const { files, references, test, proposeFiles, team, engineering } = task.orchestration.planning
  const n = steps.length,
    projectMode = deliverable === 'project'
  if (task.orchestration.planning.textOnly && (projectMode || steps.some((s) => s.files.length)))
    error('WRITE_OUT_OF_SCOPE', '文本任务不允许写入项目文件。')
  const slots = new Map()
  for (const [i, s] of steps.entries()) {
    const slot = engineering ? s.slot : i + 1
    if (slot !== undefined && (slot < 1 || slot > team.size)) error('TEAM_SIZE', '成员编号超出团队人数')
    if (slots.has(slot) && slots.get(slot) !== s.duty) error('TEAM_ROLE_CONFLICT', '同一成员的职责不一致')
    slots.set(slot, s.duty)
  }
  const people = slots.size
  if (engineering && !projectMode) error('PROJECT_REQUIRED', '自主工程需要项目计划')
  if (
    !people ||
    Math.max(...slots.keys()) !== people ||
    people > available ||
    (team.mode !== 'auto' && people !== team.size)
  )
    error('TEAM_SIZE', '计划人数不符合指定范围')
  const unassigned = [...slots.values()]
  for (const role of Object.values(team.roles ?? {})) {
    const i = unassigned.indexOf(role)
    if (i < 0) error('TEAM_ROLE_CONFLICT', `计划缺少指定职责 ${role}`)
    unassigned.splice(i, 1)
  }
  const review = steps.findIndex((s: { duty: string }) => s.duty === 'reviewer')
  if (review !== -1 && (review !== n - 1 || !review))
    error('TEAM_ROLE_CONFLICT', '独立审查必须位于其他分工之后')
  const id = (i: number) => (i === review ? 'review' : `work${i + 1}`)
  const last = new Map()
  const nodes = steps.map(({ goal, duty, files, after, slot }, i: number) => {
    const writeScope = names(
      files,
      task.orchestration.planning.batchReview,
      task.orchestration.planning.conversationExecution
    )
    if (!!writeScope.length !== (projectMode && writers.has(duty)))
      error('WRITE_OUT_OF_SCOPE', '职责与文件范围不匹配')
    if (after.some((k: number) => k < 1 || k > i) || new Set(after).size !== after.length)
      error('INVALID_DEPENDENCY', '依赖只能指向前面的分工')
    const role = ['frontend', 'backend'].includes(duty) ? 'developer' : duty
    const dependsOn =
      i === review
        ? steps.slice(0, i).map((_: unknown, j: number) => id(j))
        : after.map((k: number) => id(k - 1))
    if (engineering) {
      const previous = last.get(slot)
      if (previous && !dependsOn.includes(previous)) dependsOn.push(previous)
      last.set(slot, id(i))
    }
    return {
      id: id(i),
      goal,
      duty,
      role,
      difficulty,
      ...(engineering && { slot }),
      writeScope,
      dependsOn,
      capabilities: ['text'],
      deliverables: writeScope.length ? writeScope : [`${id(i)}.md`],
      acceptanceIds: ['delivery'],
      ...(i === review && { independenceRequired: true, reviewTargets: dependsOn }),
    }
  })
  let project: ReturnType<typeof applyProjectMode> | undefined
  function applyProjectMode() {
    const native = engineering && task.orchestration.planning.native
    const all = nodes.flatMap((k: StepSpec) => k.writeScope)
    if (nodes.some((n: StepSpec) => new Set(n.writeScope).size !== n.writeScope.length))
      error('WRITE_CONFLICT', '一个步骤不能重复声明同一路径。')
    const discovery = task.orchestration.planning.discovery
    if (discovery && all.some((f: string) => !businessFile(f, discovery.excluded)))
      error('WRITE_OUT_OF_SCOPE', '探索任务不能写入排除项、项目配置、依赖或验收文件。')
    const paths = native ? [...new Set(all)] : all
    function matchesPathsFilesProposeFiles() {
      return (
        !paths.length ||
        (!files.length && !proposeFiles) ||
        (files.length && (files.length !== paths.length || files.some((f) => !paths.includes(f))))
      )
    }
    if (matchesPathsFilesProposeFiles()) error('WRITE_OUT_OF_SCOPE', '交付文件不符合授权范围')
    // A whole-file mention is already authorized. Excerpts are never promoted
    // to the full source file, and a target cannot be treated as a shared input.
    const refs = [...references]
    function applyEngineering2() {
      const reserved = new Set(
        [...paths, ...references, test].filter((f): f is string => !!f).map((f) => f.toLowerCase())
      )
      for (const row of task.orchestration.context?.refs ?? []) {
        if (!row.full || reserved.has(row.file.toLowerCase())) continue
        refs.push(row.file)
        reserved.add(row.file.toLowerCase())
      }
    }
    if (engineering) {
      applyEngineering2()
    }
    const project = projectPlan(
      task.command,
      {
        strategy: 'single',
        files: paths,
        references: refs,
        test,
        batchReview: task.orchestration.planning.batchReview,
      },
      true,
      task.orchestration.planning.conversationExecution
    ).project
    function applyEngineering() {
      const live = task.orchestration.planning.live
      if (live) {
        if (paths.some(reservedFile))
          error('WRITE_OUT_OF_SCOPE', '验收期间不能更改项目清单、依赖或已有测试。')
        project.live = live
      }
      if (task.orchestration.planning.python) project.python = true
      if (task.orchestration.planning.pytest) project.pytest = task.orchestration.planning.pytest
      if (task.orchestration.planning.projectTests)
        project.projectTests = task.orchestration.planning.projectTests
      project.engineering = true
      const ops = task.orchestration.planning.fileOps
      if (native && all.length !== paths.length)
        project.shared = sharedFiles(
          nodes,
          paths.filter((f: unknown) => !ops?.some((op) => op.to === f))
        )
      if (ops) project.fileOps = assignOps(ops, nodes, project.shared)
      if (task.orchestration.planning.directoryOps)
        project.directoryOps = task.orchestration.planning.directoryOps
      const targets = retainedPaths(project)
      function resolveEntries() {
        return ops ? [...targets, ...refs, ...(test ? [test] : [])] : targets
      }
      const entries = resolveEntries()
      function matchesLiveProjectPython() {
        return (
          !live &&
          (project.python || project.projectTests
            ? !targets.length
            : !entries.some((file: string) => nodeEntry.test(file)))
        )
      }
      if (!task.orchestration.planning.conversationExecution && matchesLiveProjectPython())
        error('BUILD_ENTRY_REQUIRED', '请选择保留的构建入口、只读调用方或已有测试。')
      project.adapter = projectAdapter(project)
    }
    if (engineering) {
      applyEngineering()
    }
    for (const node of nodes)
      if (
        !node.writeScope.length &&
        node.role !== 'reviewer' &&
        !nodes.some((next: StepSpec) => next.role !== 'reviewer' && next.dependsOn.includes(node.id)) &&
        node.role !== 'tester'
      )
        error('INVALID_DEPENDENCY', '请让后续实现引用前置研究与接口约定')
    return project
  }
  if (projectMode) {
    project = applyProjectMode()
    if (team.parallelAuthors) validateParallel(nodes, team.parallelism)
  } else if (files.length || test || references.length)
    error('PROJECT_REQUIRED', '指定交付路径时需要文件计划')
  const plan = {
    schemaVersion: 1,
    goal: task.command,
    strategy: 'team',
    taskType,
    complexity: difficulty,
    risk: project ? 'medium' : 'low',
    assumptions: (project?.references ?? references).map((f: unknown) => `只读 ${f}`),
    blockingQuestions: [],
    nodes,
    acceptanceCriteria: [
      { id: 'delivery', description: '按分工交付并核对集成结果', required: true, scope: 'integrated_tree' },
    ],
  }
  return { plan, project }
}

// Rectangular minimum-cost assignment. Rank whole teams, including constrained roles,
// so a flexible contributor cannot take the only slot available to a specialist.
export function matchTeam<T extends { agentId: string; score: number; priority: number }>(
  nodes: StepSpec[],
  choices: T[][],
  team: { members: string[]; roles?: Record<string, string> },
  planner?: string,
  modelKeys?: ReadonlyMap<string, string | undefined>
) {
  // With an explicit cross-model requirement each model is one column.
  // Preserve the best eligible account per role, including any required planner.
  const key = (id: string) => (modelKeys ? modelKeys.get(id) : id)
  const ids = [...new Set(team.members.map(key).filter((k): k is string => !!k))]
  const count = nodes.length
  const picks = choices.map((rows, i) => {
    const columns = new Map<string, { cost: number; row: T }>()
    for (const row of rows) {
      const id = row.agentId
      const column = key(id)
      if (!column || !team.members.includes(id)) continue
      if (team.roles && Object.hasOwn(team.roles, id) && team.roles[id] !== nodes[i].duty) continue
      const preference = Number.isFinite(row.priority) ? row.priority : team.members.length
      const cost =
        preference * (count + 1) -
        row.score -
        (planner === id ? (count + 1) * (team.members.length + 1) * (count + 1) : 0)
      if (cost < (columns.get(column)?.cost ?? Infinity)) columns.set(column, { cost, row })
    }
    return columns
  })
  const costs = picks.map((columns) => ids.map((id) => columns.get(id)?.cost ?? Infinity))
  const u = Array(count + 1).fill(0),
    v = Array(ids.length + 1).fill(0)
  const owner = v.slice(),
    prev = v.slice()
  for (let i = 1; i <= count; i++) {
    owner[0] = i
    const min = v.map(() => Infinity),
      used = new Set()
    let j = 0
    do {
      used.add(j)
      const row = owner[j]
      let diff = Infinity,
        next = 0
      function considerCandidate(k: number) {
        const cost = costs[row - 1][k - 1] - u[row] - v[k]
        if (cost < min[k]) {
          min[k] = cost
          prev[k] = j
        }
        if (min[k] < diff) {
          diff = min[k]
          next = k
        }
      }
      for (let k = 1; k <= ids.length; k++)
        if (!used.has(k)) {
          considerCandidate(k)
        }
      if (!Number.isFinite(diff)) error('TEAM_UNAVAILABLE', '无法满足职责、人数与可用额度，请调整成员。')
      for (let k = 0; k <= ids.length; k++) {
        if (used.has(k)) {
          u[owner[k]] += diff
          v[k] -= diff
        } else min[k] -= diff
      }
      j = next
    } while (owner[j])
    do {
      const k = prev[j]
      owner[j] = owner[k]
      j = k
    } while (j)
  }
  const picked = Array(count)
  for (let j = 1; j < owner.length; j++)
    if (owner[j]) picked[owner[j] - 1] = picks[owner[j] - 1].get(ids[j - 1])?.row
  if (planner && !picked.some((r) => r.agentId === planner))
    error('TEAM_ROLE_CONFLICT', '规划者无法在指定人数内承担分工')
  return picked
}
