import { assignPlan } from './scheduler.mts'
import { stateFixture, stepFixture } from './sparseFixture.mts'
export function assignFixture(
  plan: { nodes: { id: string; role?: string }[] },
  state: Parameters<typeof stateFixture>[0],
  agents: Parameters<typeof assignPlan>[2]
) {
  return assignPlan(
    { ...stateFixture(state).plan, ...plan, nodes: plan.nodes.map((node) => stepFixture(node)) },
    stateFixture(state),
    agents
  )
}
