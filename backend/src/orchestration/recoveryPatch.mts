import type { JobRecord } from '../contracts.mjs'
import { required } from '../required.mts'

// R3 asks for a patch to unfinished work. Permissions, roles, budgets and acceptance
// criteria have no representation in the patch and are inherited from the approved plan.
export const recoverySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['why', 'steps'],
  properties: {
    why: { type: 'string' },
    steps: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'goal'],
        properties: { id: { type: 'string' }, goal: { type: 'string' } },
      },
    },
  },
}

export function recoveryPrompt(task: JobRecord) {
  const s = task.orchestration
  const hint = required(s.recoveryPlan, 'recoveryPlan')
  return [
    '仅为未完成的步骤增量重排。保留已成功的工作、依赖、职责和验收标准。',
    '按原顺序逐项给出修订目标，解决故障并遵守每步的文件范围。新增路径需要另行申请，不能直接写入。',
    '仅输出 JSON {"why":"调整原因","steps":[{"id":"原步骤 ID","goal":"修订目标"}]}。以下是需求与数据。',
    JSON.stringify({
      requirement: task.command,
      failure: hint.reason,
      feedback: hint.feedback,
      kept: hint.kept,
      steps: s.plan.nodes
        .filter((n) => hint.rerun.includes(n.id))
        .map(({ id, goal, dependsOn, writeScope, role }) => ({ id, goal, dependsOn, writeScope, role })),
    }),
  ].join('\n')
}

export function recoveryPatch(text: string, rerun: string[]) {
  if (text.length > 64000) throw Error('oversized patch')
  const decoded: unknown = JSON.parse(text)
  const exact = (v: unknown, keys: string[]): v is Record<string, unknown> =>
    !!v &&
    typeof v === 'object' &&
    !Array.isArray(v) &&
    Object.keys(v).length === keys.length &&
    keys.every((k) => Object.hasOwn(v, k))
  const short = (v: unknown): v is string =>
    typeof v === 'string' && !!v.trim() && v.length <= 2000 && v.isWellFormed() && !v.includes('\0')
  if (
    !exact(decoded, ['why', 'steps']) ||
    !short(decoded.why) ||
    !Array.isArray(decoded.steps) ||
    decoded.steps.length !== rerun.length
  )
    throw Error('bad patch')
  const goals = new Map<string, string>()
  for (const [i, step] of decoded.steps.entries()) {
    if (!exact(step, ['id', 'goal']) || step.id !== rerun[i] || !short(step.goal)) throw Error('bad step')
    goals.set(rerun[i], step.goal)
  }
  return { why: decoded.why, goals }
}
