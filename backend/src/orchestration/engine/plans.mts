// A single, read-only response needs no planning model or workspace writes.
interface ResponseNode {
  id: string
  role: string
  goal: string
  difficulty: string
  capabilities: string[]
  dependsOn: string[]
  deliverables: string[]
  acceptanceIds: string[]
  writeScope: string[]
  selection?: { pinned: string }
  reviewTargets?: string[]
  independenceRequired?: boolean
}
export function singlePlan(command: string) {
  return {
    schemaVersion: 1,
    goal: command,
    taskType: 'other',
    complexity: 'low',
    risk: 'low',
    assumptions: [],
    blockingQuestions: [],
    strategy: 'single',
    acceptanceCriteria: [
      { id: 'delivery', description: '交付符合需求的文本结果', required: true, scope: 'integrated_tree' },
    ],
    nodes: [
      {
        id: 'respond',
        role: 'researcher',
        goal: command,
        difficulty: 'low',
        capabilities: ['text'],
        dependsOn: [],
        deliverables: ['result.md'],
        acceptanceIds: ['delivery'],
        writeScope: [],
      },
    ] as ResponseNode[],
  }
}

export function reviewPlan(
  command: string,
  { author, reviewer, maxReworks = 0 }: { author: string; reviewer: string; maxReworks?: number }
) {
  const plan = singlePlan(command)
  plan.strategy = maxReworks ? 'review_loop' : 'relay'
  plan.nodes[0].selection = { pinned: author }
  plan.nodes.push({
    id: 'review',
    role: 'reviewer',
    goal: '独立核对原始需求和交付物，给出通过或退回理由',
    difficulty: 'low',
    capabilities: ['text'],
    dependsOn: ['respond'],
    reviewTargets: ['respond'],
    independenceRequired: true,
    selection: { pinned: reviewer },
    writeScope: [],
    deliverables: ['review'],
    acceptanceIds: ['delivery'],
  })
  return plan
}
