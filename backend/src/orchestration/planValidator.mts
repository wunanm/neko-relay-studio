import type { StepSpec } from '../contracts.mjs'
import { required } from '../required.mts'

// Neko Core v1.1 §6.1–6.2. Pure preflight, no provider or filesystem access.
const levels = ['low', 'medium', 'high']
const roles = ['planner', 'architect', 'developer', 'reviewer', 'tester', 'integrator', 'researcher']
const types = [
  'feature_development',
  'bug_fix',
  'refactor',
  'testing',
  'research',
  'docs',
  'integration',
  'other',
]
const strategies = ['single', 'relay', 'parallel_split', 'race', 'hybrid', 'review_loop', 'team']
const text = (value: unknown) => typeof value === 'string' && value.trim() && value.length <= 16384
const goal = (value: unknown) => typeof value === 'string' && value.trim() && value.length <= 65536
const strings = (list: unknown) => Array.isArray(list) && list.every(text)
const contains = (root: string, path: string) => root === path || path.startsWith(`${root}/`)

function check(ok: unknown, code: string, field?: string): asserts ok {
  if (!ok) throw Object.assign(new Error(`${code}: ${field}`), { code, field })
}

function fields(value: unknown, allowed: string, field: string) {
  check(value && typeof value === 'object' && !Array.isArray(value), 'INVALID_OBJECT', field)
  const keys = allowed.split(' ')
  for (const key of Object.keys(value)) check(keys.includes(key), 'UNKNOWN_FIELD', `${field}.${key}`)
}

// Lexical comparison only. Workspace Manager resolves links before any write.
function scope(path: string) {
  check(text(path), 'INVALID_SCOPE', path)
  const parts = path.replaceAll('\\', '/').split('/')
  check(
    parts.every((p) => p && !/[. ]$|[^\x20-\uffff]|[:*?"<>|]/.test(p)),
    'INVALID_SCOPE',
    path
  )
  const relative = parts.join('/')
  return process.platform === 'win32' ? relative.toLowerCase() : relative
}

function ancestorsOf(nodes: StepSpec[]) {
  const byId = new Map<string, { dependsOn: string[] }>(nodes.map((n) => [n.id, n]))
  const ancestors = new Map()
  const visiting = new Set()
  function visit(id: string) {
    if (ancestors.has(id)) return ancestors.get(id)
    check(byId.has(id), 'UNKNOWN_DEPENDENCY', id)
    check(!visiting.has(id), 'DEPENDENCY_CYCLE', id)
    visiting.add(id)
    const all = new Set(required(byId.get(id), 'get').dependsOn)
    for (const dep of required(byId.get(id), 'get').dependsOn) {
      for (const parent of visit(dep)) all.add(parent)
    }
    visiting.delete(id)
    ancestors.set(id, all)
    return all
  }
  for (const n of nodes) visit(n.id)
  return ancestors
}

// Pass the effective task write roots, never roots supplied by the planner.
export function validatePlan(
  plan: import('../contracts.mjs').PlanState,
  {
    mode,
    writeScopes = [],
    sharedFiles = [],
    maxNodes = 128,
    maxCriteria = 128,
    maxScopes = 128,
  }: {
    mode: string
    writeScopes?: string[]
    sharedFiles?: unknown[]
    maxNodes?: number
    maxCriteria?: number
    maxScopes?: number
  }
) {
  fields(
    plan,
    'schemaVersion goal taskType complexity risk assumptions blockingQuestions strategy acceptanceCriteria nodes decisionTier verificationTier',
    'plan'
  )
  check(
    (plan.decisionTier === undefined ||
      (mode === 'smart' && ['L0', 'L1', 'L2'].includes(plan.decisionTier))) &&
      (plan.verificationTier === undefined ||
        (mode === 'smart' && ['V0', 'V1', 'V2'].includes(plan.verificationTier))) &&
      plan.schemaVersion === 1 &&
      goal(plan.goal) &&
      types.includes(plan.taskType) &&
      levels.includes(plan.complexity) &&
      levels.includes(plan.risk) &&
      strategies.includes(plan.strategy) &&
      strings(plan.assumptions) &&
      strings(plan.blockingQuestions),
    'INVALID_PLAN',
    'plan'
  )
  check(['single', 'smart', 'custom'].includes(mode), 'INVALID_MODE', mode)
  const { nodes, acceptanceCriteria } = plan
  check(Array.isArray(nodes) && nodes.length && nodes.length <= maxNodes, 'INVALID_COUNT', 'nodes')
  check(
    Array.isArray(acceptanceCriteria) &&
      acceptanceCriteria.length &&
      acceptanceCriteria.length <= maxCriteria,
    'INVALID_COUNT',
    'acceptanceCriteria'
  )

  const unused = new Set()
  for (const ac of acceptanceCriteria) {
    fields(ac, 'id description required scope', 'acceptanceCriteria')
    check(
      text(ac.id) &&
        text(ac.description) &&
        !unused.has(ac.id) &&
        (ac.required === undefined || typeof ac.required === 'boolean') &&
        (ac.scope === undefined || text(ac.scope)),
      'INVALID_CRITERION',
      ac.id
    )
    unused.add(ac.id)
  }
  const ids = new Set()
  const roots = writeScopes.map(scope)
  const paths = new Map()
  function processN(n: StepSpec) {
    fields(
      n,
      'id role duty slot goal capabilities capabilitiesAnyOf difficulty dependsOn deliverables acceptanceIds writeScope independenceRequired reviewTargets selection competition',
      'node'
    )
    check(text(n.id) && !ids.has(n.id), 'INVALID_NODE_ID', n.id)
    ids.add(n.id)
    check(
      roles.includes(n.role) &&
        levels.includes(n.difficulty ?? '') &&
        goal(n.goal) &&
        strings(n.dependsOn) &&
        strings(n.deliverables) &&
        strings(n.acceptanceIds),
      'INVALID_NODE',
      n.id
    )
    check(
      strings(n.capabilities) &&
        (n.capabilitiesAnyOf === undefined || (strings(n.capabilitiesAnyOf) && n.capabilitiesAnyOf.length)) &&
        (required(n.capabilities, 'n.capabilities').length || n.capabilitiesAnyOf?.length),
      'INVALID_CAPABILITIES',
      n.id
    )
    for (const id of required(n.acceptanceIds, 'n.acceptanceIds')) {
      check(
        acceptanceCriteria.some((ac: { id: string }) => ac.id === id),
        'UNKNOWN_CRITERION',
        id
      )
      unused.delete(id)
    }
    check(strings(n.writeScope) && n.writeScope.length <= maxScopes, 'INVALID_SCOPE', n.id)
    const writes = n.writeScope.map(scope)
    check(
      writes.every((p: string) => roots.some((root) => contains(root, p))),
      'WRITE_OUT_OF_SCOPE',
      n.id
    )
    paths.set(n.id, writes)
    if (n.selection !== undefined) {
      check(mode === 'custom', 'MEMBER_OVERRIDE', n.id)
      fields(n.selection, 'pinned preferred candidates', n.id)
      const { pinned, preferred, candidates } = n.selection
      check(
        (pinned === undefined || text(pinned)) &&
          (preferred === undefined || strings(preferred)) &&
          (candidates === undefined || strings(candidates)),
        'INVALID_SELECTION',
        n.id
      )
    }
    if (n.competition !== undefined) {
      fields(n.competition, 'group policy', n.id)
      check(
        text(n.competition.group) && ['first_success', 'all_then_select'].includes(n.competition.policy),
        'INVALID_COMPETITION',
        n.id
      )
    }
  }
  for (const n of nodes) {
    processN(n)
  }
  check(!unused.size, 'UNUSED_CRITERION', [...unused].join(','))
  const ancestors = ancestorsOf(nodes)
  for (const [i, n] of nodes.entries()) {
    const targets = n.reviewTargets === undefined ? n.dependsOn : n.reviewTargets
    check(
      (n.independenceRequired === undefined || typeof n.independenceRequired === 'boolean') &&
        strings(targets) &&
        (!n.independenceRequired || targets.length) &&
        targets.every((id: string) => ancestors.get(n.id).has(id)),
      'INVALID_REVIEW_TARGET',
      n.id
    )
    for (const other of nodes.slice(0, i)) {
      const ordered = ancestors.get(n.id).has(other.id) || ancestors.get(other.id).has(n.id)
      if (n.competition && n.competition.group === other.competition?.group) {
        check(!ordered && n.competition.policy === other.competition.policy, 'INVALID_COMPETITION', n.id)
      } else if (!ordered) {
        const overlap = paths
          .get(n.id)
          .some((a: string, i: number) =>
            paths
              .get(other.id)
              .some(
                (b: string, j: number) =>
                  (contains(a, b) || contains(b, a)) &&
                  !(
                    plan.strategy === 'team' &&
                    mode === 'smart' &&
                    n.writeScope[i] === other.writeScope[j] &&
                    sharedFiles.includes(n.writeScope[i])
                  )
              )
          )
        check(!overlap, 'WRITE_CONFLICT', `${other.id}, ${n.id}`)
      }
    }
  }
  return { order: [...ancestors.keys()], blocked: plan.blockingQuestions.length > 0 }
}

// Registry supplies authorized agents. Recheck readiness and authors at dispatch.

export function candidateIds(
  node: object & {
    selection?: { pinned?: string; candidates?: string[]; preferred?: string[] }
    independenceRequired?: boolean
    reviewTargets?: string[]
    dependsOn?: string[]
    id?: string
    capabilities?: string[]
    capabilitiesAnyOf?: string[]
    writeScope?: string[]
  },
  {
    agents,
    mode,
    singleAgent,
    selection = {},
    authorsByTarget,
  }: {
    agents: {
      agentId: string
      health?: { status?: string; remaining?: number | null }
      capabilities?: { tags?: string[] }
      enforcement?: { fileWrite?: string }
    }[]
    mode: string
    singleAgent?: string
    selection?: { candidates?: string[]; preferred?: string[] }
    authorsByTarget?: Map<string, string[]>
  }
) {
  const { pinned, candidates, preferred = selection.preferred ?? [] } = node.selection ?? {}
  if (mode === 'single') {
    check(
      text(singleAgent) &&
        [selection.candidates, selection.preferred].every(
          (list) => list == null || list.every((id) => id === singleAgent)
        ) &&
        selection.candidates?.length !== 0,
      'INVALID_SINGLE_AGENT',
      singleAgent
    )
  }
  const authors = new Set()
  if (node.independenceRequired) {
    for (const target of required(node.reviewTargets ?? node.dependsOn, 'value')) {
      const contributors = authorsByTarget?.get(target)
      check(contributors?.length, 'REVIEW_TARGET_PENDING', target)
      for (const id of required(contributors, 'contributors')) authors.add(id)
    }
  }
  const eligible = agents.filter(
    ({ agentId, health, capabilities }) =>
      (mode !== 'single' || agentId === singleAgent) &&
      (!pinned || agentId === pinned) &&
      (!selection.candidates || selection.candidates.includes(agentId)) &&
      (!candidates || candidates.includes(agentId)) &&
      !authors.has(agentId) &&
      required(health, 'health').status === 'available' &&
      required(node.capabilities, 'node.capabilities').every((tag) =>
        required(required(capabilities, 'capabilities').tags, 'capabilities.tags').includes(tag)
      ) &&
      (!node.capabilitiesAnyOf ||
        node.capabilitiesAnyOf.some((tag) =>
          required(required(capabilities, 'capabilities').tags, 'capabilities.tags').includes(tag)
        ))
  )
  const ids = eligible
    .filter(
      ({ enforcement }) =>
        !required(node.writeScope, 'node.writeScope').length ||
        ['engine_mediated', 'provider_sandbox'].includes(enforcement?.fileWrite ?? '')
    )
    .map((a) => a.agentId)
  if (eligible.length && !pinned) check(ids.length, 'PERMISSION_UNENFORCEABLE', node.id)
  check(ids.length, pinned ? 'PINNED_MEMBER_UNAVAILABLE' : 'NO_ELIGIBLE_MEMBER', node.id)
  const rank = (id: string) => (preferred.includes(id) ? preferred.indexOf(id) : preferred.length)
  return ids.sort((a, b) => rank(a) - rank(b))
}
