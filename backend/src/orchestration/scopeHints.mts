import { excludedPath, executionText, executionTier } from '../../../packages/protocol/index.mts'
import type { JobRecord } from '../contracts.mjs'
import { asksForPackageScript } from './decisionRouter.mts'
import { allowedConversationWrites } from './executionScope.mts'
import { companionCandidates } from './locationAdvice.mts'

// Parse an imperative and its deliverable together. “创建” on a button
// and “build” in an error report are not requests for a new resource.
function creationClause(clause: string) {
  // A request to split code into several named units allows a reviewed
  // proposal. A reference to an existing split in an error report does not.
  if (
    /^(?:请|帮我|麻烦|再|先){0,3}(?:(?:把|将).{1,48}?)?(?:拆分为?|拆成|拆出|拆分成|拆为|分成).{0,48}?(?:两|[二三四五六七八九]|[2-9]|多个)\s*个?(?:独立的?|新的?)?(?:模块|组件|文件|脚本)$/u.test(
      clause
    ) &&
    !/(?:已有|现有|原有|修复|点击|报错|失败|异常|之后|以后|不允许)/u.test(
      clause.slice(clause.search(/拆|分成/u))
    )
  )
    return true
  const zh =
    /^(?:请|帮我|麻烦|你|您|给我|帮忙|需要|想要|希望|能否|可以|从零|从头开始|再|顺便|另|同时|也|一并|另外|然后){0,6}((?:在|为|给|向).{1,32}?)?(?:新建|另建|创建|新增|添加|增加|编写|写|设计|生成|开发|搭建|制作|实现|做|建)\s*(.+)$/u.exec(
      clause
    )
  if (zh) {
    const [, prefix, object] = zh
    if (/(?:点击|按下|选择|触发|点选|修复|修改|解决)/u.test(prefix ?? '')) return false
    return /(?:文件|模块|资源|组件|页面|脚本|工具|程序|应用|项目|工程|示例|样例|模板|文档|说明书|样式表|图标|网页|网站|游戏|单测|单元测试)(?=$|吧|吗|呀|用于|用来|支持|以便|包含|放在|实现|提供|来)/u.test(
      object
    )
  }
  const en =
    /^(?:(?:please|can you|could you|help me)\s+){0,3}(?:create|build|write|make|add|develop|generate|scaffold|implement)\s+(.+)$/iu.exec(
      clause
    )
  if (!en) return false
  const target = en[1].split(/\s+(?:for|in|with|to|that|which|using|inside|under)\s+/i)[0]
  if (/\b(?:failed|failure|errors?|crash|click|existing)\b/i.test(target)) return false
  return /\b(?:files?|scripts?|assets?|resources?|modules?|components?|pages?|templates?|tools?|utilities|utility|apps?|applications?|projects?|websites?|games?|examples?|documents?|tests?)\.?$/i.test(
    target
  )
}

// Only a current, unquoted request can opt into a reviewed creation.
function requestsCreation(command: string) {
  const { text, incomplete } = executionText(command)
  if (incomplete) return false
  const veto =
    /(?:不要|不能|严禁|禁止|不许|无需|不必|不可|不得|别|不|do not|don't|never|without)\s*.{0,12}(?:新建|创建|新增|添加|另建|新文件|新模块|creat|add|new)/iu
  if (veto.test(text)) return false
  return text.split(/[，。；,;!！?？\n]|并且?|\band\b/iu).some((s) => creationClause(s.trim()))
}

export function missingEditTarget(task: JobRecord, proposed?: string[]) {
  const { planning: p, recon } = task.orchestration
  if (
    !p?.conversationExecution ||
    !p.engineering ||
    !p.proposeFiles ||
    p.files?.length ||
    !recon ||
    p.discovery ||
    p.fileOps ||
    p.directoryOps
  )
    return false
  // Opting into checks is not a request to create arbitrary source files.
  // Preserve the existing manifest or companion proposal as a single exception.
  const exception = reviewedScope(task)?.file
  if (!exception && requestsCreation(task.command)) return false
  // A partial index can contain only the opposite state of a matched UI
  // label. Keep its hints for inspection, never infer an edit from them.
  if (recon.partial && !exception) return true
  const located = (file: string) =>
    file !== p.test &&
    (file === exception || (!recon.partial && recon.candidatePaths.includes(file))) &&
    allowedConversationWrites(p, [file])
  return proposed ? !proposed.every(located) : !exception && !recon.candidatePaths.some(located)
}

function unitFile(task: JobRecord, source: string) {
  const { planning: p, recon } = task.orchestration
  // A known read-only or forbidden suite may be filtered out of recon. It
  // must not cause us to invent a new sibling, and can never be proposed.
  const candidates = [
    ...(recon?.candidatePaths ?? []),
    ...(p.references ?? []),
    ...(p.forbiddenPaths ?? []),
    ...(p.test ? [p.test] : []),
  ]
  const existing = companionCandidates(source, candidates, task.command)
  if (existing.length > 1) return
  const file = existing[0] ?? source.replace(/(\.[^.]+)$/, '.test$1')
  if (p.test && excludedPath(file, [p.test])) return
  if (allowedConversationWrites(p, [file])) return file
}

// Only a proposal for a reviewed plan. Never add these paths to recon, expand
// automatic source access, or grant permission to execute a generated test.
function proposedScope(task: JobRecord) {
  const { planning: p, recon } = task.orchestration
  if (
    !p?.conversationExecution ||
    !p.engineering ||
    !p.proposeFiles ||
    p.files?.length ||
    p.team?.size !== 1 ||
    p.independentReview ||
    p.discovery ||
    p.fileOps ||
    p.directoryOps ||
    Object.keys(p.team.roles ?? {}).length
  )
    return
  if (asksForPackageScript({ command: task.command, planning: { conversationExecution: true, files: [] } })) {
    if (allowedConversationWrites(p, ['package.json']))
      return { file: 'package.json', kind: 'manifest' as const }
    return
  }
  if (/(?:修复|解决|修改|优化|重构|\b(?:fix|refactor|change)\b)/i.test(task.command)) return
  if (!(p.runCompanion || p.draftUnit) || !/(?:单元测试|单测|unit tests?)/i.test(task.command)) return
  if (
    /(?:并|同时|以及|顺便|另外|再|和|[，,;；]|(?:\band\b))\s*(?:(?:再|也|请|顺便)\s*)?(?:改|修|更新|调整|实现|替换|添加|新增|增加|优化|完善|重构|fix|edit|update|implement|change|add)/iu.test(
      task.command
    )
  )
    return
  const refs = p.references ?? []
  if (recon?.partial && !refs.length) return
  const eligible = (s: string) =>
    executionTier(s) === 1 && /\.[cm]?[jt]sx?$/i.test(s) && !/\.(?:test|spec|d)\./i.test(s)
  const words = new Set(task.command.match(/[A-Za-z_$][\w$]{2,}/g) ?? [])
  const matches = refs.length
    ? refs
    : (recon?.candidatePaths ?? []).filter(
        (f) => eligible(f) && words.has(f.split('/').at(-1)?.split('.')[0] ?? '')
      )
  if (matches.length !== 1 || !eligible(matches[0])) return
  const file = unitFile(task, matches[0])
  return file ? { file, kind: 'test' as const } : { kind: 'unresolved' as const }
}

export function needsUnitReview(task: JobRecord) {
  const kind = proposedScope(task)?.kind
  return kind === 'test' || kind === 'unresolved'
}

export function reviewedScope(task: JobRecord) {
  const proposal = proposedScope(task)
  if (proposal?.kind !== 'unresolved') return proposal
}

// Creation is narrower than ordinary automatic scope. The explicit opt-in is
// bound to this request, not to an arbitrary filename supplied by the model.
// The host checks absence again before taking a snapshot.
export function newUnitTarget(task: JobRecord) {
  const { planning: p, recon, policy } = task.orchestration
  if (
    !p?.draftUnit ||
    p.runCompanion ||
    p.test ||
    p.generateTests ||
    p.projectTests ||
    !recon ||
    policy.approval.merge !== 'required' ||
    p.subtasks ||
    p.mcp ||
    p.live ||
    p.visual ||
    !/(?:新增|添加|补(?:充|齐|一|个|条)?|增加|编写|写|add|write).{0,64}(?:单元测试|单测|unit tests?)/iu.test(
      task.command
    ) ||
    /(?:不要|禁止|不能|不许|无需|不必|不可|不得|别|只读|do not|don't|never|without)\s*.{0,30}(?:创建|新增|加|补|测试|单测|test|creat|add)/iu.test(
      task.command
    )
  )
    return
  const proposal = reviewedScope(task)
  if (
    proposal?.kind !== 'test' ||
    !proposal.file.match(/\.test\.[cm]?[jt]sx?$/i) ||
    executionTier(proposal.file) !== 1
  )
    return
  if (recon.candidatePaths.includes(proposal.file)) return
  return proposal.file
}

// Use a precise path mentioned by the user in the approved discussion.
// Replies can contain unrelated examples and must never nominate new files.
function discussedUnit(task: JobRecord) {
  const { planning: p, recon, context } = task.orchestration
  if (
    !p?.conversationExecution ||
    !p.runCompanion ||
    !p.proposeFiles ||
    p.files.length ||
    !/(?:单元测试|单测|unit tests?)/i.test(task.command) ||
    !/(?:改|修|补齐|优化|完善|refactor|fix|update)/i.test(task.command)
  )
    return
  const messages = context?.conversation?.history.filter((row) => row.sender === 'user') ?? []
  const mentioned = new Set(
    messages.flatMap((row) => row.text.match(/[\p{L}\p{N}_.$/-]+\.[cm]?[jt]sx?\b/gu) ?? [])
  )
  const files = (recon?.candidatePaths ?? []).filter(
    (file) => mentioned.has(file) && !/\.(?:test|spec|d)\./i.test(file)
  )
  if (files.length !== 1) return
  const source = files[0]
  const test = unitFile(task, source)
  if (
    !test ||
    (p.test && excludedPath(source, [p.test])) ||
    ![source, test].every((file) => executionTier(file) === 1) ||
    !allowedConversationWrites(p, [source, test])
  )
    return
  return `已确认的问答中用户点名了候选实现，若同时改实现和补单测，可提交以下范围供审批 ${JSON.stringify([source, test])}。不得将其他功能模块当作单测。`
}

export function scopeGuidance(task: JobRecord) {
  const proposal = reviewedScope(task)
  if (!proposal) {
    const hint = discussedUnit(task)
    return hint ? [hint] : []
  }
  return proposal.kind === 'manifest'
    ? [
        '需要修改包管理器脚本。本次仅将 package.json 作为受控配置提交审批。若只新增脚本别名，files 应恰好为 ["package.json"]。不要添加被引用的业务代码或额外的测试文件。',
      ]
    : [
        '仅为实现补单测，计划只列测试文件。建议 ' +
          JSON.stringify(proposal.file) +
          '，用户确认前不得执行。实现和只读参考不得加入 files。',
      ]
}
