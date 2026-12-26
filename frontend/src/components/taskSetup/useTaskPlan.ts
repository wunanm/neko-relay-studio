import { paths } from './fileScope'
import { type TaskInputs, useProjectPlan } from './useProjectPlan'
import { useTaskMembers } from './useTaskMembers'
export function useTaskPlan(input: TaskInputs) {
  const projectPlan = useProjectPlan(input)
  const membership = useTaskMembers(input, projectPlan)
  const {
    smart,
    project,
    files,
    second,
    native,
    invalidBatch,
    invalidOps,
    memory,
    context,
    runtime,
    adapterProblem,
    split,
  } = projectPlan
  const { integrationLimit, team, external, permitted, binding, mcp, warning } = membership
  const matchesReady = () =>
    !invalidBatch &&
    !adapterProblem &&
    !invalidOps &&
    !mcp.problem &&
    (!native ||
      !integrationLimit ||
      (Number.isSafeInteger(Number(integrationLimit)) && Number(integrationLimit) > 0)) &&
    !warning &&
    (!membership.hasPriced || (Number.isFinite(Number(membership.cost)) && Number(membership.cost) > 0)) &&
    (!external.length || permitted === binding) &&
    (!smart || (!team.problem && !context.busy && runtime.ready)) &&
    (!project || (!!paths(files).length && (!split || !!paths(second).length))) &&
    !memory.busy
  const ready = matchesReady()
  return { input, projectPlan, membership, ready }
}
export type TaskPlan = ReturnType<typeof useTaskPlan>
