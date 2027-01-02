// Interpret the whole command before looking at individual operands.
// No quoted history or model answer can enable a write or pick a reviewer.
import { executionText } from './executionText.mts'

export type ExecutionIntent = {
  mode: 'explain' | 'plan' | 'edit' | 'clarify'
  forbiddenDirectories: string[]
  requireIndependentReview: boolean
  reviewerName?: string
  readRestricted?: boolean
  readBoundary?: { forbidden: string[]; instruction: string }
}
const generalBan =
  /(?:不(?:要|能|可|用|许|得|准|需要)?|别|禁止|勿|无需|避免|严禁)(?:再|去|直接|实际|真正|随便)?(?:修改|改动?|更改|动|碰|编辑|写入?|更新|删除|触碰|调整|修复?|写回)\s*(?:(?:任何|所有|项目|实际|原|源|我的|这些|一切|其它|其他)*(?:文件|代码|源码|项目|内容|它们|它|东西))?(?=$|[了呀哦吧，。；、,;!！?？\n])/iu
const explain =
  /(?:只(?:要|需要|用|想|做|读)?|仅(?:需|需要|做)?|先)(?:给我|帮我)?(?:解释|分析|排查|定位|看看|讨论|了解|告诉我|知道|阅读|看一下)|(?:想知道|请问|解释一下|告诉我|如何|怎么|怎样)\s*(?:才能|可以|应该|去|来|修改|改动?|修复?|调整|实现)|(?:能不能|是否需要|需不需要|要不要).{0,12}(?:改|动|修)|\b(?:how (?:can|do|would|should) (?:i|we)|explain|read[ -]only|no (?:edits?|changes?)|do not (?:change|edit|modify) (?:anything|(?:any )?files?|code))\b/iu
function diagnosisOnly(text: string) {
  // "分析并修复" is an edit. A question that only mentions a file is not.
  return (
    /^(?:请|帮我|请帮我)?(?:分析|排查|定位|解释|看看|诊断)(?:一下)?/u.test(text) &&
    !/(?:修复|改动|修改|解决|优化|实现|更新|添加|改成|补齐)/u.test(text)
  )
}
const plan =
  /(?:先|只)(?:给我|出|给|提供|列|做|写|看|讨论|制定|生成|看下|看一下|要|需要|进行){0,3}(?:个|一份|一下)?(?:方案|计划|建议|思路)|\bplan only\b/iu
const pause =
  /(?:(?<!分)别|不要|禁止|勿|不许|不得|不能|不准|暂时?不|先不|现在不|不用|无需)\s*(?:急着|着急|马上|直接|现在|先|再)?\s*(?:动手|开始|开工|执行|动工|动笔|实施|落地|(?:(?:给|向)(?:任何|其他|其它)?(?:工友|成员|模型))?派单|调用(?:任何|其他|其它)?(?:工友|成员|模型)|做(?:任何)?(?:修改|改动|更改)|做(?=\s*(?:$|[了啊吧呀哦，。；、,;!！?？\n])))|(?:不|别|不要)急着(?:修|改|写|动)/u
const afterApproval = /(?:确认|同意|点头|批准|回复|核对完)(?:之?后|了)?再(?:动|改|写|执行|开始|做|开工|派单)/u
// Require a complete pause request. "修复暂停按钮" and quoted button
// labels describe the product, not the user's authority to start this job.
const defer =
  /(?:^|[，。；、,;!！?？\n]|不过|但是|但)\s*(?:这个任务|这项任务|这件事|这个|这次|这里|咱们|我们|你)?\s*(?:请|就|还是)?(?:先|暂时|稍微)?(?:把(?:这个任务|这项任务|这件事|这个))?(?:放一?放|放着|放一会儿?|搁一?搁|搁置|搁着|缓一?缓|等等|等一下|等一?会儿?|稍等|暂停|暂缓|停一?停|停一?下)(?:一?下|一会儿?)?(?:执行|处理|开工|动手|再说|派单|(?:这[个项次]|本次|该)?任务(?:的?(?:执行|处理|派单))?|这件事)?[啊呀吧了]?\s*(?=$|[，。；、,;!！?？\n])/u
const later =
  /(?:回头|晚点|稍后|过会儿?|以后|改天)再(?:说|弄|做|改|修|动手|处理|开始|执行|开工|派单)(?=$|[了吧，。；、,;!！?？\n])/u
function waitsForApproval(text: string) {
  const pending = text.replace(
    /(?:不用|不必|无需|不需要|不要|别)\s*再?\s*等(?:待)?\s*我(?:的?(?:确认|批准|点头|同意|回复))?/gu,
    ''
  )
  return (
    defer.test(pending) ||
    later.test(pending) ||
    pause.test(pending) ||
    afterApproval.test(pending) ||
    /(?:等|待|经)\s*我\s*(?:先|的|来|下次)?(?:明确|正式|最终)?(?:忙完|回来|有空|看完|想好|审核|核对|同意|确认|确定|批准|点头|说|发话|许可|允许|回复|答复|发令|通知|一下|一会儿?|(?=$|[，。；、,;!！?？\n]))/u.test(
      pending
    )
  )
}
// Distribution bans and unresolved read restrictions stop before workspace discovery.
const noRead =
  /禁读|(?:不(?:允许|要|能|可|准|得|许|用|需要)?|别|禁止|勿|严禁)\s*(?:去|再|向外|对外)?(?:(?:把|将)[^，。；,;!！?？\n]{1,600}?)?(?:被\s*)?(?:读取?|访问|查看|打开|扫描|检索|外发|发送|上传|分享|外传|发给|发到|传给|传到|提供给|交给|转发|传出)|\b(?:do not|don't|never)\s+(?:read|access|open|share|upload|send)\b/iu
// A read veto is never a write grant. Only a separate directive with a
// concrete operand can use the snapshot path. Keep the veto local to the host.
// Require separation for Han-leading names. Unparsed words touching the path
// could otherwise turn a denied target into a different filename.
const noReadClause =
  /^(?:请|但|也|并且|且|并|务必)?\s*(?:(?:不(?:要|能|可|准|得|许|用|需要)?|别|禁止|勿|严禁)\s*(?:去|再)?(?:读写(?=\s)|读取?|访问|查看|打开|扫描|检索)(?:\s*(?:和|或|及|并|与|、)\s*(?:修改|编辑|更改|改动?|写入|写回))?|禁读|(?:do not|don't|never)\s+(?:read|access|open)(?:\s+(?:or|and)\s+(?:edit|modify|change|write))?\b)(?:\s+|(?=[a-zA-Z_./@$0-9-]))(.+?)\s*$/iu
const noLook = /(?:别|不要|不准|不许|禁止|勿)(?:再)?看(?=$|[，。；、,;!！?？\s]|[a-zA-Z_.@])/u
const trailingReadBan =
  /^(.+?)\s*(?:连(?:看|读|打开)(?:一下)?(?:也|都))?(?:别|不要|不准|不许|禁止|勿)(?:再)?(?:看|读取?|查看|打开)$/u
const directEdit =
  /^(?:请帮我|帮我|请|please\s+)?\s*(?:只|仅|只需|仅需|直接|only\s+)?(?:修改|改动?|修复?|调整|更新|编辑|edit|modify|change|update|fix)\s*[\p{L}\p{M}\p{N}._$@/\\-]+\.[\w-]+/iu
function readBoundary(text: string) {
  const forbidden: string[] = [],
    instructions: string[] = []
  let previousVeto = false
  for (const value of text.split(/[，。；,;!！?？\n]/u)) {
    const clause = value.trim()
    if (!clause) continue
    if (previousVeto && /^也(?:不要|别|不许|禁止)(?:修改|改动?|动)它?$/u.test(clause)) {
      previousVeto = false
      continue
    }
    const match = noReadClause.exec(clause) ?? trailingReadBan.exec(clause)
    if (!match) {
      // A dangling operand following a veto might belong to that list. Never
      // reinterpret it as new authority or silently discard a second veto.
      if (
        noRead.test(clause) ||
        noLook.test(clause) ||
        (previousVeto && /\.[\w-]+/u.test(clause) && !directEdit.test(clause))
      )
        return
      instructions.push(clause)
      previousVeto = false
      continue
    }
    for (const raw of match[1].split(/\s*、\s*|\s+(?:和|及|与|and)\s+/iu)) {
      const name = raw.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\.$/, '')
      if (
        !/^[\p{L}\p{M}\p{N}._$@/-]+\.[\w-]+$/u.test(name) ||
        // A mention marker or an extra verb can mask a collision with the allowed file.
        /^(?:@|\p{Script=Han}+(?:[a-zA-Z_@$0-9-]|\.\.?\/))/u.test(name) ||
        /\.[\w-]+\p{Script=Han}/u.test(name) ||
        name.split('/').some((x) => !x || x.startsWith('.')) ||
        name.length > 500 ||
        forbidden.length >= 8
      )
        return
      forbidden.push(name)
    }
    previousVeto = true
  }
  if (forbidden.length && instructions.some((c) => directEdit.test(c)))
    return { forbidden, instruction: instructions.join('，') }
}
const scopedBan =
  /(?:不(?:要|能|可|用|许|得|准|需要)?|别|禁止|勿|无需|避免|严禁)(?:再|去|直接|随便)?(?:修改|改动?|更改|动|碰|编辑|写入?|更新|删除|触碰|调整|修复?)|保持(?:原样|不变)|\b(?:do not|don't|never|avoid)\s+(?:edit|modify|change|touch|write|update|delete)\b/iu
const review =
  /独立(?:审查|复查|核对|审核|复核|检查|评审)|交叉(?:复核|复查|审查|评审|审核|检查)|\b(?:independent review|review_loop|second reviewer)\b/i
// Recognize the same role with or without an assignment verb. A generic
// second worker is a required seat, never a literal account name.
const otherWorker =
  /(?:另(?:外)?一[位名个]|第[二三][位名个]|换一?[位名个])(?:工友|成员|同事|人|工程师|模型)?|(?:其[他它]的?|别的)(?:工友|成员|同事|人|工程师|模型)|另一人|别人|第[二三]人/u
const genericReviewer = new RegExp(`^(?:${otherWorker.source})$`, 'u')
const reviewModifiers =
  /\s*(?:(?:来|帮忙|帮我|给我|独立|单独|再|进行|负责|做|一次|一下|交叉|最终|最后|必须|务必|需要|仔细|认真|重新|再次|严格|全面|详细|先|要|地)\s*){0,6}/u
const modifiersOnly = new RegExp(`^(?:${reviewModifiers.source})$`, 'u')
const reviewAction = /(?:复核|复查|检查|核对|审查|评审|审核|审阅|把关|验收|看一遍|看看|review\b)/iu
// Match just the declined review. An arbitrary gap after 不要 would also
// consume 不要跳过独立复核 or silence a separate assignment in the same clause.
const decline =
  /(?<!不是|并非|不能|不得)(?:请)?(?:不用|无需|不必|不需要|不要|(?<!分)别(?!人|的)|禁止|勿)\s*(?:再\s*)?/u
const declinedSeat = /(?:(?:让|交给|请|找|由|叫|安排|指定|分配)\s*@?|@)[\p{L}\d_.-]{1,32}?|[\w.-]{1,32}/u
// “不要让工友跳过独立复核” requires a reviewer, without naming one.
const keepReview = new RegExp(
  `${decline.source}(?:${declinedSeat.source})?\\s*(?:跳过|省略|略过|取消|绕过|漏掉)\\s*(?=${review.source})`,
  'giu'
)
const declinedReview = new RegExp(
  `${decline.source}(?:${otherWorker.source}|${declinedSeat.source})?${reviewModifiers.source}${reviewAction.source}` +
    String.raw`|\b(?:no|without|do not require)\s+(?:an?\s+)?(?:independent review|review_loop|second reviewer)\b`,
  'giu'
)
const assignment =
  /(?:让|交给|请|找|由|叫|安排|指定|分配|(?:完成后|最后|再)给|@|^(?=[\p{L}\d_.-]{1,32}(?:\s|负责)))\s*@?([\p{L}\d_.-]{1,32}?)/u
const named = new RegExp(`${assignment.source}${reviewModifiers.source}${reviewAction.source}`, 'giu')
// Only allow review modifiers after a classifier. “另一个文件的查找方法” refers to a file.
const otherReview = new RegExp(
  `(?:${otherWorker.source})${reviewModifiers.source}(?:${reviewAction.source}|验证|看|查|审)`,
  'iu'
)
const anyPerson =
  /^(?:独立|自己|一[位名](?:工友|成员|同事|人)?|人|工友|你|再|交叉|帮我|先|再帮我|再独立|单独|重新|仔细|我|最终|最后|做|进行|请|给我|please)$/iu
// Timing and assignment verbs may be adjacent to a name in Chinese. Consume
// them only in the request prefix, keeping explicit names and @mentions intact.
const reviewPrefix =
  /^(?:务必)?(?:(?:再|另)?安排)?(?:(?:在|待|等)?(?:开发完成后|完成开发后|修改完成后|修改后|完成后|写完后?|改完后?|实现后|修复后))?(?:(?:再|另)?(?:安排|交给|找|由|让|叫|请|指定|分配))?/u
function reviewClause(clause: string, names: Set<string>) {
  let required = review.test(clause) || otherReview.test(clause)
  for (const match of clause.trim().matchAll(named)) {
    const explicit = match[0].includes('@')
    const person = explicit ? match[1] : match[1].replace(reviewPrefix, '')
    if (!explicit && genericReviewer.test(person)) {
      required = true
      continue
    }
    if (
      !person ||
      anyPerson.test(person) ||
      (!explicit && (modifiersOnly.test(person) || /^independent$/i.test(person)))
    )
      continue
    names.add(person)
    required = true
  }
  return required
}
function forbiddenDirs(clause: string, directories: Set<string>) {
  if (
    !scopedBan.test(clause) &&
    !/(?:参考|参照|只读|只看|仅读取)\s*[^，。；\s]+[/\\](?=$|\s|目录|下|里)/u.test(clause)
  )
    return false
  const value = clause
    .replaceAll('\\', '/')
    .replace(/[\x60"'「」]/gu, ' ')
    .replace(/(修改|改动?|更改|动|碰|编辑|写入?|更新|删除|触碰|调整|修复?)(?=[a-zA-Z_.@])/gu, '$1 ')
    .replace(/(\/\*{0,2})\s*(?:、|和|与|及|,|，)/gu, '$1 ')
  let conflict = false
  for (const match of value.matchAll(
    /(?:^|\s)([.\p{L}\d_@/-]+?)(?:\/(?:\*{1,2})?(?=\s|$|下|里|中|目录|文件夹|、|和)|\s*(?=目录|文件夹|(?:下面?|里|中)(?:的|所有|任何|全部)))/gu
  )) {
    const dir = match[1].replace(/^\.\//, '').replace(/\/+$/, '')
    if (!dir || dir.split('/').some((s) => !s || s === '..' || s === '.')) conflict = true
    else directories.add(`${dir}/`)
  }
  return conflict
}
export function executionIntent(command: string): ExecutionIntent {
  const { text, guard: originalGuard, incomplete, quoted } = executionText(command)
  const readRestricted = noRead.test(command) || noRead.test(originalGuard) || noLook.test(originalGuard)
  const boundary = readRestricted && !incomplete && !quoted ? readBoundary(text) : undefined
  const guard = boundary?.instruction ?? originalGuard
  const directories = new Set<string>()
  let conflict = false
  const names = new Set<string>()
  let requireIndependentReview = false
  const clauses = guard
    .replace(/([/\\]\*{0,2})\s*[,，]\s*(?=[a-zA-Z_.@][\w@./\\-]*[/\\])/gu, '$1、')
    .split(/[，。；,;!！?？\n]|但是|不过|但|只(?=在|改|修|动|更新)/u)
  const reviewText = text.replace(keepReview, ' ').replace(declinedReview, ' ')
  for (const clause of reviewText.split(/[，。；,;!！?？\n]|但是|不过|但|只(?=在|改|修|动|更新)/u)) {
    if (reviewClause(clause, names)) requireIndependentReview = true
  }
  for (const clause of clauses) {
    if (forbiddenDirs(clause, directories)) conflict = true
  }
  // A scoped "only change X, nothing else" restricts X, not the whole task.
  const global = generalBan.test(
    guard
      .replace(/(?:其他|其它)(?:文件|代码)(?:都)?(?:不要|别|不)(?:动|改)/gu, '')
      .replace(/(?:不要|别|不)(?:动|改)(?:其他|其它)(?:文件|代码)/gu, '')
  )
  // Declining parallel work is not an implicit request to discover a different file.
  // A separate explicit edit, e.g. 不要并行，只改 a.ts, remains actionable.
  const parallelVeto =
    /(?:不要|禁止|别|不许|不准|不能|不必|不得|避免|无需|不用|不需要|暂不|严禁|勿|取消).{0,16}(?:并行|并发)(?:开发|编写|改动|修改|实现|修复|处理|$)|不\s*并行(?:开发|$)|\b(?:do not|don't|avoid|no)\s+(?:develop in parallel|parallel development)\b/iu
  const denialOnly =
    (reviewText !== text && /^[\s，。；,;!！?？]*$/u.test(reviewText)) ||
    (clauses.some((c) => parallelVeto.test(c.trim())) &&
      !clauses.some((c) => directEdit.test(c.trim()) && !scopedBan.test(c))) ||
    (scopedBan.test(guard) &&
      clauses.every(
        (c) => !c.trim() || scopedBan.test(c) || /^(?:请|仅|先)?(?:参考|只读|参照)/u.test(c.trim())
      ))
  const inspectionOnly =
    /^(?:请|帮我|请帮我)?(?:只读|只看|仅读取|仅查看)/u.test(text) &&
    !/修改|修复|更新|优化|调整|替换|编辑|只改|只修/u.test(text) &&
    !text.split(/[，。；,;!！?？\n]/u).some((part) => directEdit.test(part.trim()))
  const mode =
    (readRestricted && !boundary) || incomplete
      ? 'clarify'
      : plan.test(guard) || waitsForApproval(guard)
        ? 'plan'
        : global || denialOnly || inspectionOnly || explain.test(guard) || diagnosisOnly(text)
          ? 'explain'
          : conflict || names.size > 1
            ? 'clarify'
            : 'edit'
  return {
    mode,
    ...(readRestricted && { readRestricted }),
    ...(boundary && mode === 'edit' && { readBoundary: boundary }),
    forbiddenDirectories: [...directories],
    requireIndependentReview,
    ...(names.size === 1 && { reviewerName: [...names][0] }),
  }
}
export function resolveReviewer(intent: ExecutionIntent, workers: { id: string; name?: string }[]) {
  if (!intent.requireIndependentReview) return {}
  const key = intent.reviewerName?.toLowerCase()
  const matches = key ? workers.filter((w) => [w.id, w.name].some((n) => n?.toLowerCase() === key)) : []
  if (key && matches.length !== 1)
    return { problem: `请选中唯一的复核工友「${intent.reviewerName}」，或调整复核要求` }
  if (new Set(workers.map((w) => w.id)).size < 2)
    return { problem: '独立复核需要至少两位可用工友，请补选工友或改为自己核对' }
  return { reviewerId: matches[0]?.id }
}
