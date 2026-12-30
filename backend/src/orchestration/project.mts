import type { JobState, StepSpec } from '../contracts.mjs'
import { names, problem } from './projectSnapshot.mts'
import type { pathLimit } from './reviewBatches.mts'

export { checkCandidate, testCandidate } from './projectChecks.mts'
export { compactFiles, projectPrompt, reviewText } from './projectPrompt.mts'
export { names, snapshot } from './projectSnapshot.mts'
export { applyProject, changedFiles, checkBaseline } from './projectWriteback.mts'

export function projectPlan(
  command: string,
  spec: {
    strategy: string
    members?: string[]
    racePolicy?: string
    files: string[]
    batchReview?: Parameters<typeof pathLimit>[0]
    secondFiles?: string[]
    references?: string[]
    test?: string | null
  },
  smart = false,
  ci = false
) {
  const { strategy, members, racePolicy = 'all_then_select' } = spec ?? {}
  const split = ['parallel_split', 'hybrid'].includes(strategy)
  const single = strategy === 'single'
  if (
    !['single', 'relay', 'parallel_split', 'race', 'hybrid', 'review_loop'].includes(strategy) ||
    (!smart &&
      (!Array.isArray(members) ||
        members.length !== (single ? 1 : 2) ||
        new Set(members).size !== members.length ||
        members.some((id) => typeof id !== 'string' || !id.trim()))) ||
    !['all_then_select', 'first_success'].includes(racePolicy)
  ) {
    throw problem('INVALID_PROJECT', '请检查开发方式和成员分工')
  }
  const first = names(spec.files, smart && spec.batchReview, ci)
  const second = split ? names(spec.secondFiles ?? []) : []
  const references = names(spec.references ?? [], false, ci)
  const test = spec.test ? names([spec.test])[0] : null
  if (test && !/\.(?:test|spec)\.[cm]?js$/i.test(test))
    throw problem('INVALID_TEST', '请选择现有的 Node 测试文件')
  const files = [...first, ...second]
  const all = [...files, ...references, ...(test ? [test] : [])].map((f) => f.toLowerCase())
  if (
    !first.length ||
    (split && !second.length) ||
    all.some((f, i) => all.some((p, j) => i !== j && (p === f || p.startsWith(`${f}/`))))
  ) {
    throw problem('WRITE_CONFLICT', '请指定互不重复的文件路径，分工时两组都要填写')
  }
  const nodes = templateNodes(strategy, first, second, smart ? null : members, racePolicy)
  const initialProject = { files, references, test },
    project: typeof initialProject & {
      live?: object
      python?: boolean
      pytest?: boolean | object
      projectTests?: import('../contracts.mjs').PlanningSettings['projectTests']
      engineering?: boolean
      shared?: import('../contracts.mjs').SharedFile[]
      fileOps?: JobState['project']['fileOps']
      directoryOps?: JobState['project']['directoryOps']
      adapter?: { id: string; version: number; mode: string }
    } = initialProject
  const plan = {
    schemaVersion: 1,
    goal: command,
    taskType: 'feature_development',
    complexity: 'medium',
    risk: 'medium',
    assumptions: [...references.map((p) => `只读 ${p}`), ...(test ? [`本地测试 ${test}`] : [])],
    blockingQuestions: [],
    strategy,
    nodes,
    acceptanceCriteria: [
      {
        id: 'delivery',
        description: '文件符合指定范围且通过交付检查',
        required: true,
        scope: 'integrated_tree',
      },
    ],
  }
  return { project, plan }
}

export function templateNodes(
  strategy: string,
  first: string[] = [],
  second: string[] = [],
  members?: string[] | null,
  racePolicy = 'all_then_select'
) {
  const split = ['parallel_split', 'hybrid'].includes(strategy)
  const race = strategy === 'race'
  const nodes: StepSpec[] = []
  const add = (
    id: string,
    who: number,
    goal: string,
    writeScope: string[],
    dependsOn: string[] = [],
    role = first.length ? 'developer' : 'researcher'
  ) => {
    nodes.push({
      id,
      role,
      goal,
      capabilities: ['text'],
      difficulty: 'medium',
      dependsOn,
      ...(members && { selection: { pinned: members[who] } }),
      writeScope,
      deliverables: writeScope.length ? writeScope : [`${id}.md`],
      acceptanceIds: ['delivery'],
      ...(role === 'reviewer' && { independenceRequired: true, reviewTargets: ['respond'] }),
      ...(race && { competition: { group: 'implementation', policy: racePolicy } }),
    })
  }
  const design = strategy === 'hybrid'
  if (design) add('contract', 0, '先约定接口、数据格式和模块边界', [], [], 'architect')
  if (split || race) {
    for (const [i, id] of ['left', 'right'].entries()) {
      add(
        id,
        i,
        race ? `独立实现方案 ${i ? 'B' : 'A'}` : `实现分工 ${i ? 'B' : 'A'}`,
        i && split ? second : first,
        design ? ['contract'] : []
      )
    }
  } else {
    add('respond', 0, '实现需求', first)
    if (strategy === 'relay') add('finish', 1, '继承前一版实现，补全并交付最终文件', first, ['respond'])
    if (strategy === 'review_loop')
      add('review', 1, '独立审查实现，允许一次返工', [], ['respond'], 'reviewer')
  }
  return nodes
}
