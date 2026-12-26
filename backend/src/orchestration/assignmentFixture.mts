import { assignPlan } from './scheduler.mjs'
import { stateFixture, stepFixture } from './sparseFixture.mjs'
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
