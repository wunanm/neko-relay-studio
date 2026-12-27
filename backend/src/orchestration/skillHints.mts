import type { StepSpec } from '../contracts.mjs'
import { webHints } from './staticWeb.mts'

// Only a project-enabled skill can request additional outline data. A skill
// cannot expand the source scope, run a script, or modify acceptance criteria.
export function skillHints(
  names: string[],
  project: Parameters<typeof webHints>[0],
  node: StepSpec,
  inputs: Parameters<typeof webHints>[2]
) {
  if (names?.includes('web-review')) return webHints(project, node, inputs)
}
