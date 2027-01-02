import { excludedPath, executionIntent, executionTier } from '../../../packages/protocol/index.mts'
import type {
  DecisionTier,
  DraftInput,
  L1TriageOutput,
  ReconSnapshot,
  VerificationTier,
} from '../contracts.mjs'
import { channelFileAllowed } from '../workspaceFilePolicy.mts'
import { usesProjectTests } from './adapterCatalog.mts'
import { parallelRequest } from './parallelAuthors.mts'
import { safeReconPath } from './recon.mts'

export interface RouteDecision {
  decisionTier: DecisionTier
  verificationTier: VerificationTier
  textOnly: boolean
  writeScope: string[]
}

type Request = Partial<DraftInput>
// Review requests (including opt-outs and quoted copy) are resolved by
// executionIntent. Matching those words here would turn a veto into a plan.
const collaborative =
  /(?:多人|多角色|多工友|双人|赛马|圆桌|团队协作|接力|并行(?:开发|处理|任务)|\b(?:multi-agent|parallel_split)\b)/i
const broad =
  /(?:全仓|全项目|全量重构|跨(?:端|模块|服务)|架构重构|数据库迁移|\b(?:repo-wide|cross-module|architecture|migration)\b)/i

function textRequest(input: Request) {
  const p = input.planning
  if (!input.workspacePath || input.mode === 'single' || p?.textOnly === true) return true
  // Only a single explicitly selected member can be recognized by a mention.
  // Never infer a grant from an arbitrary @name in the message.
  const candidates = input.selection?.candidates
  if (
    input.team ||
    candidates?.length !== 1 ||
    p?.proposeFiles ||
    p?.engineering ||
    p?.files?.length ||
    p?.references?.length ||
    p?.test
  )
    return false
  const [mention] = input.command?.trim().split(/[\s，。,:：]/, 1) ?? []
  return mention === `@${candidates[0]}`
}

// Files selected in the UI are a complete scope, not suggestions. A filename
// match in the index alone is neither read consent nor permission to edit.
function permitted(input: Request, snapshot: ReconSnapshot, scope: string[]) {
  const p = input.planning
  if (textRequest(input) || input.mode !== 'smart' || !p || !scope.length) return false
  const selected = p.files ?? []
  if (selected.length && (scope.length !== selected.length || !selected.every((f) => scope.includes(f))))
    return false
  if (!selected.length && !p.proposeFiles) return false
  const key = (file: string) => (process.platform === 'win32' ? file.toLowerCase() : file)
  const readOnly = new Set([...(p.references ?? []), ...(p.test ? [p.test] : [])].map(key))
  if (new Set(scope.map(key)).size !== scope.length) return false
  if (p.conversationExecution) {
    if (executionIntent(input.command ?? '').mode !== 'edit') return false
    const denied = [...(p.forbiddenPaths ?? []), ...(p.references ?? [])]
    if (!selected.length && (snapshot.partial || !p.autoScopeLimit || scope.length > p.autoScopeLimit))
      return false
    return (
      scope.length <= 3 &&
      scope.every(
        (file) =>
          executionTier(file) === 1 &&
          safeReconPath(file) &&
          channelFileAllowed(file) &&
          !excludedPath(file, denied) &&
          (selected.length ? snapshot.explicitPaths.includes(file) : snapshot.candidatePaths.includes(file))
      )
    )
  }
  return scope.every(
    (file) => safeReconPath(file) && snapshot.explicitPaths.includes(file) && !readOnly.has(key(file))
  )
}

// Scope and safety decisions always use the original command. Only omit UI
// replacement literals from the broad-work and multi-worker heuristics.
function workDescription(command: string) {
  return command.replace(
    /((?:文案|提示(?:信息)?|标题|文字|标签|占位符|显示内容|说明|文本)\s*(?:改为|改成|替换为|替换成|修改为|设置为|更新为|换成|调整为)\s*)(?:“[^”\n]*”|「[^」\n]*」|"[^"\n]*"|'[^'\n]*')/gu,
    '$1'
  )
}

export function asksForPackageScript(input: Request) {
  if (!input.planning?.conversationExecution || input.planning.files?.length) return false
  const work = workDescription(input.command ?? '')
  return (
    /\b(?:npm|pnpm|yarn|bun)\s*(?:scripts?\b|脚本|快捷命令)/iu.test(work) &&
    /(?:添加|加一个|加个|增加|新增|补充|修改|删除|移除|更新|改动|调整|\b(?:add|delete|remove|change|edit|update)\b)/iu.test(
      work
    )
  )
}

function requiresPlanning(input: Request) {
  const p = input.planning
  return !!(
    asksForPackageScript(input) ||
    input.customPlan ||
    input.collaboration ||
    input.project ||
    (input.team && input.team.mode !== 'auto' && (input.team.size === undefined || input.team.size > 1)) ||
    p?.directoryOps ||
    p?.fileOps ||
    p?.visual ||
    p?.live ||
    p?.subtasks ||
    p?.mcp ||
    p?.exploration ||
    p?.generateTests ||
    p?.minFunctionCases ||
    p?.pytest ||
    p?.projectTests ||
    p?.discovery ||
    usesProjectTests(p?.adapter) ||
    p?.targets ||
    input.context?.images?.length
  )
}

export function routeDecision(input: Request, snapshot: ReconSnapshot): RouteDecision {
  const command = input.command ?? ''
  const intent = executionIntent(command)
  if (input.planning?.conversationExecution && intent.mode !== 'edit')
    return { decisionTier: 'L0', verificationTier: 'V0', textOnly: true, writeScope: [] }
  const textOnly = textRequest(input)
  const paths = new Set([...snapshot.explicitPaths, ...(input.planning?.files ?? [])])
  const roots = new Set([...paths].filter((file) => file.includes('/')).map((file) => file.split('/')[0]))
  const work = input.planning?.conversationExecution ? workDescription(command) : command
  const complex = broad.test(work)
  if (
    (input.planning?.conversationExecution &&
      ((!input.planning.files?.length && !input.planning.autoScopeLimit) ||
        input.planning.files?.some((file) => executionTier(file) > 1))) ||
    requiresPlanning(input) ||
    (input.planning?.conversationExecution && parallelRequest(command)) ||
    collaborative.test(work) ||
    intent.requireIndependentReview ||
    paths.size >= 4 ||
    (snapshot.requestedPaths ?? 0) >= 4 ||
    roots.size >= 3 ||
    (complex && snapshot.candidatePaths.length >= 4)
  )
    return { decisionTier: 'L2', verificationTier: 'V2', textOnly, writeScope: [] }
  if (textOnly && !complex) return { decisionTier: 'L0', verificationTier: 'V0', textOnly, writeScope: [] }
  const [file] = paths
  if (
    !complex &&
    paths.size === 1 &&
    (snapshot.requestedPaths ?? 1) === 1 &&
    command.length <= 1200 &&
    (snapshot.lineCounts?.[file] ?? Infinity) <= 600 &&
    permitted(input, snapshot, [file])
  )
    return { decisionTier: 'L0', verificationTier: 'V1', textOnly, writeScope: [file] }
  return { decisionTier: 'L1', verificationTier: textOnly ? 'V0' : 'V1', textOnly, writeScope: [] }
}

const property = {
  route: { type: 'string', enum: ['routine_text', 'routine_code', 'escalate_complex'] },
  taskType: {
    type: 'string',
    enum: [
      'feature_development',
      'bug_fix',
      'refactor',
      'testing',
      'research',
      'docs',
      'integration',
      'other',
    ],
  },
  difficulty: { type: 'string', enum: ['low', 'medium', 'high'] },
  writeScope: { type: 'array', items: { type: 'string' }, maxItems: 3 },
  needsIndependentReview: { type: 'boolean' },
  acceptance: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 3 },
  why: { type: 'string' },
}

export const triageSchema = {
  type: 'object',
  required: Object.keys(property),
  additionalProperties: false,
  properties: property,
}

function short(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= 500 &&
    value.isWellFormed() &&
    !value.includes('\0')
  )
}

function validOutput(value: unknown): value is L1TriageOutput {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== triageSchema.required.length ||
    !triageSchema.required.every((key) => Object.hasOwn(value, key))
  )
    return false
  const v = value as Record<string, unknown>
  const validChoice = (key: 'route' | 'taskType' | 'difficulty') =>
    typeof v[key] === 'string' && property[key].enum.includes(v[key])
  return (
    validChoice('route') &&
    validChoice('difficulty') &&
    validChoice('taskType') &&
    typeof v.needsIndependentReview === 'boolean' &&
    short(v.why) &&
    Array.isArray(v.acceptance) &&
    v.acceptance.length >= 1 &&
    v.acceptance.length <= 3 &&
    v.acceptance.every(short) &&
    Array.isArray(v.writeScope) &&
    v.writeScope.length <= 3 &&
    v.writeScope.every(short) &&
    new Set(v.writeScope).size === v.writeScope.length
  )
}

export function parseTriage(raw: string, snapshot: ReconSnapshot, input: Request): L1TriageOutput | null {
  if (typeof raw !== 'string' || raw.length > 8192) return null
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }
  if (!validOutput(value)) return null
  if (value.route === 'escalate_complex') return { ...value, writeScope: [] }
  if (requiresPlanning(input) || executionIntent(input.command ?? '').requireIndependentReview) return null
  if (value.route === 'routine_code') return permitted(input, snapshot, value.writeScope) ? value : null
  const p = input.planning
  if (value.writeScope.length || p?.files?.length || p?.references?.length || p?.engineering || p?.test)
    return null
  return value
}

export function triageVerification(result: L1TriageOutput) {
  return result.needsIndependentReview ? 'V2' : result.writeScope.length ? 'V1' : 'V0'
}
