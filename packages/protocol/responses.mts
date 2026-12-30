import * as z from 'zod/v4/mini'
import type * as Chat from './chat.mts'
import { decisionTier, taskStatus } from './enums.mts'
import type * as Legacy from './legacy.mts'
import type * as Jobs from './tasks.mts'

const id = z.string().check(z.minLength(1))
const str = z.string()
const num = z.number()
const bool = z.boolean()
const strings = z.array(str)
const text = z.optional(str)
const count = z.optional(num)
const flag = z.optional(bool)
const obj = z.object({})
const record = z.record
const opt = z.optional
const list = z.array
const item = z.object({ id })
const model = z.object({ id, label: str })
// Versioned records can carry archived variants and optional evidence. Validate
// their stable public structure, preserving extra fields in the wire codec.
function projection<T>(schema: z.ZodMiniType) {
  return z.custom<T>((value) => schema.safeParse(value).success)
}
const stage = z.object({ status: id })
const node = z.object({ id, dependsOn: strings, writeScope: strings, goal: str })
const invocation = z.object({ id, status: id, agentId: str, nodeId: str })
const attempt = z.object({ id, status: id, nodeId: str, files: opt(record(str, z.nullable(str))) })
const state = z.object({
  status: taskStatus,
  planVersion: num,
  planHash: z.nullish(str),
  policy: z.object({ budgets: z.object({ maxCalls: num, maxWallMs: num }) }),
  plan: z.nullish(z.object({ strategy: str, nodes: list(node) })),
  nodeStates: record(str, stage),
  assignments: opt(record(str, str)),
  acpFileMembers: opt(strings),
  invocations: list(invocation),
  attempts: list(attempt),
  evidence: list(item),
  grants: list(item),
})
export const task = z.object({
  task: projection<Jobs.Task>(
    z.object({
      id,
      title: str,
      workspacePath: str,
      createdAt: str,
      updatedAt: str,
      command: str,
      stage: str,
      orchestration: state,
    })
  ),
})
// Very early journal-only snapshots can still be read after crash recovery.
// Never accept them as a write acknowledgement or infer a bill from logs.
const archive = z.object({
  task: z.object({
    id,
    title: str,
    updatedAt: id,
    workspacePath: z.optional(z.never()),
    orchestration: z.object({
      status: z.literal('completed'),
      events: list(obj),
      invocations: list(
        z.object({
          ...invocation.shape,
          terminal: opt(list(z.object({ seq: num, text: str, at: str, channel: id }))),
        })
      ),
    }),
  }),
})
export const taskRead = z.union([task, archive])
export const executionProgress = z.strictObject({
  id,
  updatedAt: id,
  status: taskStatus,
  decisionTier: opt(decisionTier),
  verificationTier: opt(z.enum(['V0', 'V1', 'V2'])),
  nodes: list(
    z.strictObject({
      id,
      agentId: text,
      role: text,
      goal: str,
      dependsOn: strings,
      files: strings,
      status: id,
      activeFile: text,
    })
  ),
  files: strings,
  build: text,
  partialBuild: flag,
  targeted: opt(
    list(
      z.strictObject({
        kind: id,
        passed: bool,
        partial: flag,
        tests: count,
        passedTests: count,
        skipped: count,
        todo: count,
        file: text,
        detail: text,
        status: opt(z.enum(['passed', 'failed', 'partial', 'skipped', 'unavailable'])),
      })
    )
  ),
  cost: opt(
    z.strictObject({
      ceiling: num,
      billed: num,
      estimated: num,
      held: num,
      pending: count,
      unknown: num,
      awaitingUsage: opt(count),
      awaitingBill: opt(count),
    })
  ),
  test: opt(z.strictObject({ status: id, passed: count, total: count, skipped: count, todo: count })),
  reason: text,
  hasDiff: bool,
  budgetReason: text,
  maxCalls: count,
})
export const history = z.object({
  tasks: list(
    projection<Jobs.Summary>(
      z.object({ id, title: str, status: taskStatus, workspacePath: str, updatedAt: str })
    )
  ),
})
const money = z.nullish(num)
export const ledger = z.object({
  ledger: list(
    projection<Jobs.Entry>(
      z.object({
        invocationId: id,
        agentId: str,
        phase: str,
        inputTokens: money,
        outputTokens: money,
        estimatedCny: money,
        billedCny: money,
        providerId: str,
        modelId: str,
      })
    )
  ),
})
export const registry = z.object({
  features: opt(z.object({ coreOnly: flag, subtasks: flag, dynamicMcp: flag })),
  agents: list(
    projection<Jobs.Agent>(
      z.object({ agentId: id, modelId: str, health: opt(stage), requiresSpendCap: flag, acpBinding: text })
    )
  ),
})
export const connections = z.object({
  connections: list(
    z.looseObject({ connectionId: id, configVersion: opt(z.union([str, num])), accountKey: z.nullish(str) })
  ),
})
export const comparison = projection<Jobs.ComparisonReport>(
  z.object({ enabled: bool, current: z.nullable(obj), baseline: obj, groups: list(obj) })
)
const envStatus = z.enum(['ready', 'warning', 'blocked'])
export const environment = projection<Jobs.EnvironmentReport>(
  z.object({
    checkedAt: id,
    status: envStatus,
    adapter: z.object({ mode: id }),
    checks: list(z.object({ area: id, code: id, status: envStatus, label: str, detail: str })),
  })
)
export const terminal = z.object({
  invocationId: id,
  rows: list(
    z.object({
      seq: num,
      at: str,
      text: str,
      channel: z.enum(['stream', 'message', 'command', 'stdout', 'exit', 'tool', 'limit']),
    })
  ),
  older: bool,
  missing: bool,
  archived: bool,
  degraded: bool,
})
export const screenshot = z.object({ image: id })
export const scan = z.object({
  visited: num,
  total: num,
  items: list(
    z.object({ file: str, start: num, line: num, hash: str, text: str, reason: str, dependencies: strings })
  ),
})
export const memory = z.object({
  version: num,
  notes: list(z.object({ id, text: str, at: str, source: str, taskId: text })),
  hints: opt(list(z.object({ id, words: strings, selected: num, total: num }))),
})
export const recall = z.object({
  status: z.enum(['ready', 'paused', 'stale', 'unavailable']),
  indexed: count,
  reused: count,
  matches: list(z.object({ id, similarity: num, relevance: count })),
})
export const experience = projection<Jobs.Experience>(
  z.object({ revision: num, enabled: bool, profiles: list(obj), policyVersion: str, minTasks: num })
)
export const inspection = z.looseObject({ partial: bool, pythonConfigured: bool, pytestConfigured: flag })
export const git = z.object({
  files: strings,
  eligible: strings,
  title: str,
  body: str,
  digest: str,
  base: str,
  head: str,
  repo: text,
  branch: str,
  canPublish: bool,
  commit: text,
  pr: opt(z.object({ url: str, state: str, reused: flag })),
})

const usage = z.object({ calls: num, tokens: num, missing: num, unknown: num })
const project = z.object({ id, label: str })
const channelData = projection<Chat.Channel>(
  z.object({
    id,
    kind: z.enum(['group', 'direct']),
    title: str,
    revision: z.int(),
    updated: str,
    members: list(z.object({ id, key: id, role: z.nullish(str) })),
    tasks: list(
      z.object({
        id,
        status: id,
        title: str,
        version: num,
        createdAt: z.nullish(str),
        executionThread: z.nullish(str),
      })
    ),
    preferences: opt(z.object({ project: z.nullish(project) })),
    usage,
  })
)
const person = projection<Chat.Person>(
  z.object({
    id,
    name: str,
    defaultKey: str,
    options: list(
      z.object({
        key: id,
        agentId: id,
        modelId: str,
        ready: bool,
        acpBinding: text,
        canExecute: flag,
        executionPrice: opt(z.object({ input: num, output: num })),
        nativeExecution: flag,
        requiresSpendCap: flag,
      })
    ),
  })
)
const guide = z.object({ id, member: str, name: str, guide: str, experimental: flag })
export const channels = z.object({
  people: list(person),
  channels: list(channelData),
  guides: opt(list(guide)),
})
export const channel = z.object({ channel: channelData })
const live = projection<Chat.Activity>(z.object({ key: id, target: str, partial: str, started: num }))
export const activity = z.object({ activity: list(live) })
const message = projection<Chat.Message>(z.object({ id, kind: id, at: str, sender: str, text: str }))
const receipt = projection<Chat.Receipt>(
  z.object({
    messageId: id,
    agentId: str,
    phase: str,
    model: str,
    input: money,
    output: money,
    billed: money,
    at: str,
  })
)
export const room = projection<Chat.Room>(
  z.object({
    channel: channelData,
    messages: list(message),
    receipts: list(receipt),
    activity: opt(list(live)),
  })
)
export const accepted = z.object({ accepted: z.literal(true) })
export const archived = z.looseObject({ messages: list(obj) })
export const draft = z.object({
  draft: z.nullable(projection<Chat.Draft & { revision?: number }>(z.object({ text: str, revision: count }))),
})
export const files = z
  .object({ files: opt(strings), content: text, truncated: flag })
  .check(z.refine((x) => x.files !== undefined || x.content !== undefined))
export const directory = z.object({ workspacePath: id })
export const running = z.object({
  relays: list(
    projection<Chat.Running>(
      z.object({ channelId: id, target: str, relay: z.object({ root: id, members: strings }) })
    )
  ),
})
export const recycle = z.object({
  items: list(z.object({ id, kind: z.enum(['task', 'channel']), label: str, batch: str, at: str })),
})
export const hits = z.object({
  hits: list(z.object({ channelId: id, id, thread: z.nullish(str), text: str })),
})
export const search = z.object({ ids: strings, matches: list(z.object({ id, source: str, snippet: str })) })
export const stopped = z.object({ pendingWrites: strings, stopped: list(z.object({ id, status: str })) })
export const notifications = z.object({
  active: strings,
  recent: list(
    z.object({ channel: str, task: str, status: str, created: num, delivery: str, elapsed: count })
  ),
})
const cap = z.object({ calls: count, cny: count })
const meter = z.object({ calls: num, micros: num, unknown: num })
export const budget = z.object({ version: num, day: cap, members: record(str, cap) })
export const budgets = z.object({
  policy: budget,
  usage: z.object({ day: meter, members: record(str, meter), date: str }),
})
export const values = z.object({ values: record(str, str) })
export const saved = z.object({ saved: bool })
export const uiValue = z.object({ value: z.union([obj, list(z.unknown()), z.null()]) })

export const health = projection<Legacy.BackendHealth>(
  z.object({
    ok: bool,
    service: id,
    version: id,
    bridges: z.object({ neko: z.object({ connected: bool }), gpt: obj }),
  })
)
export const models = projection<Legacy.ModelCatalog>(
  z.object({ nekoModels: list(item), gptModels: list(item), reasoningEfforts: strings })
)
export const modelsList = z.object({ models: list(model) })
export const legacy = z.object({
  tasks: list(projection<Legacy.RelayTask>(z.object({ id, stage: id, workspacePath: str }))),
})
export const diff = projection<Legacy.DiffReport>(
  z.object({
    isGitRepo: bool,
    branch: z.nullable(str),
    summary: z.object({ filesChanged: num, additions: num, deletions: num }),
    files: list(
      z.object({
        path: str,
        status: id,
        hunks: list(z.object({ header: str, lines: list(z.object({ content: str, type: str })) })),
      })
    ),
  })
)
export const tree = projection<Legacy.WorkspaceTreeResponse>(
  z.object({
    root: str,
    totalEntries: num,
    truncated: bool,
    tree: list(z.object({ name: str, path: str, kind: z.enum(['file', 'dir']) })),
  })
)
export const file = z.object({ path: str, content: str })
export const assigned = z.looseObject({ members: strings, planner: id, worker: id, reviewer: id, note: str })
export const opened = z.object({ ok: z.literal(true), target: str, mode: str })
const tokens = z.object({ input: num, output: num })
const bill = z.object({ date: str, posted: bool, pretax: num, cash: num, offset: num })
export const limits = z.object({
  taskId: id,
  retroUsage: opt(list(z.object({ model: str, usage: opt(tokens) }))),
  performance: opt(
    list(
      z.object({
        model: str,
        role: str,
        level: str,
        attempts: num,
        successes: num,
        reworks: num,
        tokens: num,
        metered: num,
        score: num,
      })
    )
  ),
  source: text,
  planType: text,
  resetCredits: count,
  neko: text,
  nekoSource: text,
  nekoAt: text,
  at: text,
  money: opt(z.object({ error: text, at: count, coupons: money, bill: z.nullish(bill) })),
  windows: opt(list(z.object({ used: num, minutes: num, reset: num }))),
})
export const extensions = list(
  z.object({
    id,
    name: str,
    description: str,
    version: str,
    enabled: bool,
    permissions: strings,
    grants: strings,
    actions: strings,
  })
)
export const summary = z.object({ total: num, running: num, waiting: num, failed: num })
export const preview = z.object({ sha256: id, name: str, description: str, source: str, warnings: strings })
export const skills = list(
  z.object({
    ...preview.shape,
    id,
    core: bool,
    version: num,
    previous: opt(z.object({ version: num })),
    enabled: bool,
    models: strings,
    project: z.nullable(str),
  })
)
const fingerprint = z.object({ hash: str, identity: str, names: strings })
const tool = z.object({
  name: str,
  description: str,
  repeatedRead: flag,
  schema: z.object({ required: opt(strings), properties: opt(record(str, z.unknown())) }),
})
const service = z.object({
  id,
  pin: opt(fingerprint),
  manifest: opt(fingerprint),
  changed: flag,
  previous: opt(z.object({ url: str })),
  name: str,
  url: str,
  connection: text,
  status: z.enum(['online', 'offline', 'connecting']),
  tools: list(tool),
  grants: strings,
  version: text,
  busy: text,
})
export const mcp = z.object({
  servers: list(service),
  history: list(z.object({ name: str, tool: str, at: str, ms: num, status: str })),
  result: opt(z.object({ text: str, error: bool, truncated: bool })),
})
export const library = z.object({
  id,
  name: str,
  size: num,
  entries: num,
  chars: num,
  notes: strings,
  pics: list(strings),
  scope: str,
  models: strings,
  uses: list(z.object({ model: str, bytes: num, images: num, usage: opt(tokens) })),
})
export const libraryEntry = z.object({ names: strings, text: str })
