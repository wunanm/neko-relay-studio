import { summaryInstruction } from '../../packages/protocol/index.mts'
import { errorInfo } from './errorInfo.mts'
import { hostSettings } from './settings.mts'
import { httpError } from './storage.mts'

type StageCounts = () => Record<string, number> | Promise<Record<string, number>>
const active = new Set([
  'queued',
  'planning',
  'running',
  'verifying',
  'testing',
  'reconnecting',
  'cancelling',
])
const finished = new Set(['completed', 'cancelled', 'rejected'])

// Both extension surfaces expose the same tasks.count capability. Only
// aggregate counts cross the permission boundary, including legacy archives.
export function taskOverview(stages: Record<string, number>, tasks: readonly { status: string }[] = []) {
  const sum = (...names: string[]) => names.reduce((n, name) => n + (stages[name] ?? 0), 0)
  const total = Object.values(stages).reduce((a, b) => a + b, 0) + tasks.length
  let running = sum('NEKO_WORKING', 'GPT_WORKING')
  let waiting = sum('WAITING_HANDOFF_APPROVAL', 'SELECT_LANE', 'IN_REVIEW')
  let failed = stages.FAILED ?? 0
  for (const { status } of tasks) {
    if (status === 'failed') failed++
    else if (active.has(status)) running++
    else if (!finished.has(status)) waiting++
  }
  return { total, running, waiting, failed }
}
type CountTasks = () => Promise<ReturnType<typeof taskOverview>>
type State = { enabled: boolean; grants: string[] }
type Entries = Record<string, State>
type Operation = { id: string; op: string; permission?: string; action?: string }
const registry = new Map([
  [
    'task-overview',
    {
      name: '任务概览',
      version: '1.0.0',
      description: '汇总本机所有项目的任务状态，不显示任务正文或路径。',
      permissions: ['tasks.count'],
      actions: new Map([
        [
          'summary',
          {
            requires: ['tasks.count'],
            async run({ count }: { count?: CountTasks }) {
              if (!count) throw httpError(403, '未授权任务概览')
              return count()
            },
          },
        ],
      ]),
    },
  ],
  [
    'openui',
    {
      name: '交互式对话',
      version: '1.0.0',
      description: '在单聊中显示单选、多选、表单与审批卡。答案先填入草稿，审批仍在编排页完成。',
      permissions: ['chat.cards'],
      actions: new Map(),
    },
  ],
])

export const cardInstruction = [
  '仅当用户需要选择、填写需求或请求终审时，先写简短说明，再在末尾附加一个交互块。普通回答无需卡片。',
  '示例：<neko-ui>{"type":"single","title":"选择风格","items":["简约","复古"]}</neko-ui>',
  '只用以上三个字段。type 取 single 单选、multi 多选、form 简短非敏感字段、review 终审核对要点。',
  'title 最多80字。items 为2至6个不同短文本，每项最多80字，表单与终审可为1项。不得索要密码或凭据，不得声明操作已批准。',
].join('\n')

export function chatInstructions(mode: string, message: string) {
  if (mode === undefined) return cardInstruction
  if (mode === 'auto')
    mode = /对比|比较|选择|需求|表单|费用|预算|状态|图表|进度|方案|诊断|任务摘要|compare|table|chart/i.test(
      message
    )
      ? 'smart'
      : 'off'
  if (!['smart', 'rich'].includes(mode)) return ''
  return [
    cardInstruction,
    '也可穿插 <neko-openui>root = Compare("方案", ["甲|低成本","乙|更快"])</neko-openui>。每块一个组件，标题和字符串数组，按 | 分列。可用 Stack、Text、Metric、Table、Compare、Actions（只填草稿）、Task（只读引用，只填 状态、计划、审批、步骤|1、成员|1、文件|相对路径、差异|相对路径、修订|建议，序号指当前计划的步骤）。禁止链接、脚本或工具。最多 16 块，每块最多 32 行。',
    summaryInstruction(),
    mode === 'rich' ? '还可用 Tabs（标签|内容）、Bars、Line、Progress（名称|非负数字，进度不超过100）。' : '',
  ].join('\n')
}

function valid(entry: { permissions: string[] } | undefined, state: State) {
  return (
    entry &&
    typeof state?.enabled === 'boolean' &&
    Array.isArray(state.grants) &&
    (state.enabled || !state.grants.length) &&
    state.grants.every((key: string) => entry.permissions.includes(key))
  )
}

export function createExtensions(
  store: { stageCounts: StageCounts; dataFile: string },
  count: CountTasks = async () => taskOverview(await store.stageCounts())
) {
  const settings = hostSettings(store.dataFile, 'extensions')
  const { file } = settings
  // Serialize reads, permission changes and invocation within this server.
  let tail = Promise.resolve()

  function enqueue<T>(fn: () => T | PromiseLike<T>): Promise<T> {
    const result = tail.then(fn)
    tail = result.then(
      () => {},
      () => {}
    )
    return result
  }
  async function read(): Promise<Entries> {
    try {
      return settings.read((doc: { schema: number; entries: Entries }) => {
        if (
          doc?.schema !== 1 ||
          !doc.entries ||
          typeof doc.entries !== 'object' ||
          Array.isArray(doc.entries) ||
          !Object.entries(doc.entries).every(([id, s]) => valid(registry.get(id), s))
        )
          throw new Error('invalid registry state')
        return doc.entries
      })
    } catch (e) {
      if (errorInfo(e).code === 'ENOENT') return {}
      throw httpError(503, '无法读取扩展设置，已暂停扩展。请检查本机配置文件。')
    }
  }
  async function save(entries: unknown) {
    settings.save({ schema: 1, entries })
  }
  const current = (entries: Entries, id: string): State => entries[id] ?? { enabled: false, grants: [] }
  const describe = (entries: Entries) =>
    [...registry].map(([id, { actions, ...meta }]) => ({
      id,
      ...meta,
      actions: [...actions.keys()],
      ...current(entries, id),
    }))
  async function execute({ id, op, permission, action, ...extra }: Operation) {
    const entry = registry.get(id)
    if (!entry) throw httpError(404, '扩展未登记。')
    if (
      Object.keys(extra).length ||
      (action !== undefined && op !== 'run') ||
      (permission !== undefined && !['grant', 'revoke'].includes(op))
    )
      throw httpError(400, '扩展参数无效。')
    const entries = await read()
    const state = current(entries, id)
    if (op === 'run') {
      const handler = entry.actions.get(action ?? '')
      if (!handler) throw httpError(404, '扩展动作未登记。')
      if (
        !state.enabled ||
        !handler.requires.every(
          (key: string) => entry.permissions.includes(key) && state.grants.includes(key)
        )
      )
        throw httpError(403, '扩展未启用或权限不足。')
      const capabilities: { count?: typeof count } = {}
      if (handler.requires.includes('tasks.count')) capabilities.count = count
      return handler.run(capabilities)
    }
    function handleGrant() {
      if (!permission || !entry?.permissions.includes(permission)) throw httpError(400, '未声明该权限。')
      if (!state.enabled) throw httpError(403, '请先启用扩展。')
      state.grants = state.grants.filter((key: string) => key !== permission)
      if (op === 'grant') state.grants.push(permission)
    }
    if (op === 'enable') state.enabled = true
    else if (op === 'disable') {
      state.enabled = false
      state.grants = []
    } else if (op === 'grant' || op === 'revoke') {
      handleGrant()
    } else throw httpError(400, '未知扩展操作。')
    entries[id] = state
    await save(entries)
    return describe(entries)
  }
  return {
    file,
    list: () => enqueue(async () => describe(await read())),
    cardsAllowed: () =>
      enqueue(async () => {
        const state = current(await read(), 'openui')
        return state.enabled && state.grants.includes('chat.cards')
      }).catch(() => false),
    execute: (input: Operation) => enqueue(() => execute(input)),
  }
}
