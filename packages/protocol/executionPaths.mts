import { executionIntent } from './executionIntent.mts'
import { attachedOperation, executionText } from './executionText.mts'
export function excludedPath(name: string, excludes: readonly string[]) {
  const key = pathKey(name)
  return excludes.some((item) => (item.endsWith('/') ? key.startsWith(pathKey(item)) : key === pathKey(item)))
}
// Only the current command expresses edit intent. Quoted messages, history,
// attachments and model output cannot add explicit targets.
const protectedName =
  /(?:^|\/)(?:\.env|id_(?:rsa|dsa|ecdsa|ed25519)|local-paths\.json|client_secret|service[-_]account|(?:auth|token)\.json)|(?:\.(?:pem|key|pfx|p12|kdbx|jks|keystore|secret|token|sqlite3?|db|mobileprovision))(?:[.~_-]|$)/i
export function businessSource(name: string) {
  return (
    /\.(?:[cm]?[jt]sx?|py|go|rs)$/i.test(name) &&
    !/(?:^|\/)(?:\.?credentials?|\.?secrets?)(?:[./_-]|$)/i.test(name) &&
    !/(?:^|\/)[^/]*(?:credential|secret)[^/]*\//i.test(name)
  )
}
export const sensitiveName = (name: string) =>
  protectedName.test(name) || (/secret|credential/i.test(name) && !businessSource(name))
const controlled =
  /(?:^|\/)(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|pnpm-lock\.ya?ml|[^/]+\.lock|bun\.lockb|tsconfig[^/]*\.json|jsconfig[^/]*\.json|[^/]+\.config\.[^/]+|biome\.jsonc?|deno\.jsonc?|cargo\.toml|pyproject\.toml|go\.mod|makefile|dockerfile|jenkinsfile|pom\.xml|build\.gradle(?:\.kts)?|requirements[^/]*\.txt|[^/]+\.(?:cmd|bat|ps1|sh))$/i
const supported =
  /\.(?:[cm]?[jt]sx?|vue|svelte|css|scss|less|html?|svg|mdx?|txt|jsonc?|toml|ya?ml|xml|py|rs|go|java|kt|swift|c|cpp|cc|h|hpp|cs|rb|php|sql)$/i
export const pathKey = (name: string) => name.replaceAll('\\', '/').normalize('NFC').toLowerCase()
export function executionTier(file: string): 1 | 2 | 3 {
  if (
    !file ||
    file.length > 500 ||
    /[\\:]/.test(file) ||
    Array.from(file).some((c) => c.charCodeAt(0) < 32) ||
    sensitiveName(file)
  )
    return 3
  const ci = file.startsWith('.github/')
  const parts = (ci ? file.slice(8) : file).split('/')
  if (
    parts.some(
      (p) =>
        !p ||
        p.startsWith('.') ||
        /[. ]$/.test(p) ||
        /^(?:__proto__|node_modules|userdata|\.?ssh|\.?aws|\.?gnupg)$/i.test(p)
    )
  )
    return 3
  if (ci) return /\.(?:ya?ml|md|txt|json|js|ts|sh|ps1)$/i.test(file) ? 2 : 3
  if (controlled.test(file)) return 2
  return supported.test(file) ? 1 : 3
}

function localCheckPath(value: string) {
  return (
    typeof value === 'string' &&
    /^[\p{L}\p{M}\p{N}._$@ /-]+$/u.test(value) &&
    executionTier(value) === 1 &&
    !value
      .split('/')
      .some((part) =>
        /^(?: |(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)|(?:coverage|dist|build|out|target|__pycache__)$)/i.test(
          part
        )
      )
  )
}

// One existing JS/TS test relative to the bound project, never a glob.
// The host additionally checks file identity, allowed scope and imports.
export function validCompanionPath(value: string) {
  return localCheckPath(value) && /\.(?:test|spec)\.[cm]?[jt]s$/.test(value)
}

export const companionModuleLimit = 8
export function validCompanionModule(value: string) {
  return (
    localCheckPath(value) &&
    /\.[cm]?[jt]s$/.test(value) &&
    !/\.(?:test|spec|d)\./i.test(value) &&
    !/(?:^|\/)(?:__tests__|scripts|bin|server|main|cli|bootstrap)(?:\.|\/|$)/i.test(value)
  )
}

const negative =
  /(?:不(?:要|能|可|用|许|得|准|需要)?|别|禁止|勿|无需|避免|严禁|不能)(?:再|去|去动|直接|随便)?(?:修改|改动?|更改|动|碰|编辑|写|更新|删除|触碰|调整|修)|保持.{0,12}不变|\b(?:do\s+not|don't|never|avoid)\s+(?:edit|change|modify|touch|update|write|delete)/i
const reference =
  /参考|参照|对照|模仿|借鉴|只读|只看|阅读|仅读取|仅查看|\b(?:refer to|based on|read only|consult)\b/i
// Bind direct commands, not discussion of a parallel development workflow.
const parallelDevelopment =
  /^\s*(?:请|帮我|请帮我)?\s*(?:安排|让|使用|采用|用|派出)?\s*(?:[两二三四234]\s*(?:名|位|个|人)?)?\s*(?:不同的?|跨|多)?\s*(?:模型|工友|成员)?\s*并行开发\s*$/u
const positive =
  /修改|调整|修复?|改|区分|引用|更新|替换|抽到|移到|拆到|提取|新增|添加|创建|补(?:充|上|一)|优化|重构|复用|实现|同步|写入|删除|重命名|完善|适配|\b(?:edit|modify|change|update|fix|replace|move|add|create|refactor|patch|write)\b/i
const operation = /(?:改|修|调整|添加|新增|创建|更新|替换|补充|优化|抽到|抽成|移到|拆到|提取|复用)/
const hardToken =
  /(?:^|[\s/\\，。；、()（）"'「」『』“”‘’\x60,:：])(?:\.env(?:\.[\w.-]+)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.[\w.-]+)?|\.git|\.ssh|\.aws|\.agents|\.claude)(?=$|[\s/\\，。；、()（）"'「」『』“”‘’\x60,:：])/i
const tokens = /[^\s，。；、（）()<>："'「」『』“”‘’\x60,;!?！？]+/gu
type Intent = 'forbid' | 'reference' | 'modify' | 'mention'
// "Add tests for X" names the subject under test. It does not grant a
// worker permission to rewrite the implementation or invent a test path.
const addTests =
  /(?:补(?:充|上|写)?|增加|添加|写|新增).{0,60}(?:单元测试|单测|测试用例)|\b(?:add|write|create)\s+(?:a\s+)?(?:unit\s+)?tests?\s+for\b/i
function intent(before: string, after: string, name: string): Intent {
  if (
    negative.test(before) ||
    /(?:不(?!同)|禁止|别|避免|无需|勿).{0,12}并行开发\s*$/u.test(before) ||
    /^\s*(?:也|绝对)?(?:(?:不要|不能|不许|别|禁止|勿|不)(?:动|改|修改|更改|编辑|碰|写入)|保持原样|保持不变)/.test(
      after
    )
  )
    return 'forbid'
  if (
    executionTier(name) === 1 &&
    !/(?:^|\/)(?:tests?|specs?)\/|(?:^|[._-])(?:test|spec)\.|Test\./.test(name) &&
    ((/(?:给|为|针对)\s*[\x60「"]*$/.test(before) &&
      addTests.test(after) &&
      !/(?:修改|修复|改动|重构)/.test(after)) ||
      (addTests.test(before) && /\bfor\s*[\x60"]*$/i.test(before)))
  )
    return 'reference'
  if (reference.test(before) || /^\s*(?:仅|只)?(?:供参考|作为参考|只读)/.test(after)) return 'reference'
  if (
    positive.test(before) ||
    parallelDevelopment.test(before) ||
    (/(?:^|[\s请仅只并])(?:在|把|将|给)\s*[\x60「"]*$/.test(before) && operation.test(after)) ||
    /^\s*(?:里|中|内|下)?(?:的)?.{0,26}(?:改成|改为|补充|新增|添加|复用|修改|抽成|抽到|优化|补一|区分|引用|复用)/.test(
      after
    )
  )
    return 'modify'
  return 'mention'
}

function sensitiveRequest(name: string, clause: string, match: RegExpMatchArray, token: string) {
  // A diagnostic can mention a filename or a suffix without authorizing
  // the file. Never put either in the read list or the write scope.
  const prefix = clause.slice(Math.max(0, (match.index ?? 0) - 96), match.index)
  const example = /^\.(?:pem|p12|pfx|key|kdbx)\.(?:bak|old)$/i.test(name) && /后缀|文件名|拦截/.test(clause)
  const diagnostic =
    /(?:读取|解析|加载)\s*$/.test(prefix) &&
    /^\s*(?:解析|读取|加载)?(?:失败|报错|异常)时/.test(clause.slice((match.index ?? 0) + token.length))
  return !example && !diagnostic && !negative.test(prefix)
}
// A quoted UI label can mention a template without authorizing access.
// Only recognize an explicit string substitution, never the file itself.
function templateLabel(prefix: string, suffix: string) {
  const quote =
    /(?:文案|提示(?:语|文字)?|按钮文字|字符串)\s*(?:替换为|改为|改成|修改为|设为|为|显示)\s*([「“"'])[^「」“”"']*$/u.exec(
      prefix
    )?.[1]
  if (!quote) return false
  const close = quote === '「' ? '」' : quote === '“' ? '”' : quote
  return suffix.trimEnd().endsWith(close) && !suffix.slice(0, suffix.trimEnd().length - 1).includes(close)
}
function collectPathIntents(command: string) {
  const found = new Map<string, { name: string; action: Intent }>()
  let requested = false
  const priority = { mention: 0, modify: 1, reference: 2, forbid: 3 }
  const issues: { token: string; reason: 'protected_path' | 'sensitive_file' | 'tier3_scope' }[] = []
  function deny(token: string, reason: (typeof issues)[number]['reason']) {
    if (issues.length < 8) issues.push({ token: token.slice(0, 120), reason })
  }
  function pathFromMatch(match: RegExpMatchArray, clause: string) {
    const token = match[0]
    if (token.length > 502) {
      if (hardToken.test(token) || sensitiveName(token)) deny('路径过长', 'protected_path')
      return
    }
    const name = token
      .replace(/^(?:[\p{Script=Han}]+)?@/u, '')
      .replace(/[.:]$/, '')
      .replaceAll('\\', '/')
      .replace(/^\.\//, '')
    if (hardToken.test(name)) {
      const prefix = clause.slice(Math.max(0, (match.index ?? 0) - 96), match.index)
      const example = /(?:^|\/)\.env\.(?:example|template)$/i.test(name)
      if (
        !negative.test(prefix) &&
        !(
          example &&
          (templateLabel(prefix, clause.slice((match.index ?? 0) + token.length)) ||
            (!positive.test(prefix) && !/读取|发送|复制|载入|参考|修改|编辑|写入|删除/.test(clause)))
        )
      )
        deny(name, 'protected_path')
      return
    }
    if (!/^[\p{L}\p{N}._$@/-]+$/u.test(name)) return
    if (sensitiveName(name)) {
      if (sensitiveRequest(name, clause, match, token)) deny(name, 'sensitive_file')
      return
    }
    if (!supported.test(name) && !controlled.test(name)) return
    if (executionTier(name) === 3) {
      deny(name, 'tier3_scope')
      return
    }
    return name
  }
  for (const clause of command
    .slice(0, 65536)
    .replace(attachedOperation, '$1 ')
    .replace(/(\.[a-zA-Z0-9]+)(?=里的?|的|中|内|下|不要|别动|保持|不改|和[\w./-]+\.|并)/gu, '$1 ')
    .replace(/(\.[a-zA-Z0-9]+) 和(?=[\w./-]+\.)/gu, '$1 和 ')
    .split(
      /(?:[，。；;！!？?\n]|(?:,\s*|并且|然后|同时|并|\band\s+)(?=\s*(?:修改|调整|更改|修复|更新|编辑|新增|参考|参照|请|只|不|别|改|fix\b|update\b|modify\b|edit\b))|但是|不过|但|只(?=在|改|修|动|更新)|仅(?=在|改|修|动|更新))/u
    )) {
    let previous: Intent | undefined
    let lastEnd = 0
    for (const match of clause.matchAll(tokens)) {
      const name = pathFromMatch(match, clause)
      if (!name) continue
      const token = match[0]
      const pos = match.index ?? 0
      const before = clause.slice(Math.max(0, pos - 180), pos)
      const after = clause.slice(pos + token.length, pos + token.length + 100)
      const join = clause.slice(lastEnd, pos)
      const action: Intent =
        previous && /^[\s、,和及与\x60]*(?:and)?[\s\x60]*$/i.test(join)
          ? previous
          : intent(before, after, name)
      previous = action
      lastEnd = pos + token.length
      const k = pathKey(name)
      if (action === 'modify') requested = true
      const prev = found.get(k)
      if (!prev || priority[action] > priority[prev.action]) found.set(k, { name, action })
    }
  }
  return { found, requested, issues }
}
export function executionPaths(command: string) {
  const { text, guard, quoted } = executionText(command)
  const intentInfo = executionIntent(command)
  const boundary = intentInfo.readBoundary
  const { found, requested, issues } = collectPathIntents(boundary?.instruction ?? text)
  if (quoted) {
    // Still enforce protected-file checks on the original text. A filename
    // that only occurs inside copy cannot re-enter through auto-selection.
    // A Chinese suffix can touch the extension in UI copy. Split it here
    // only for exclusions, never to manufacture an editable filename.
    const original = collectPathIntents(command.replace(/(\.[a-z\d]+)(?=\p{Script=Han})/giu, '$1 '))
    if (!issues.length) issues.push(...original.issues)
    for (const [key, { name }] of original.found) {
      if (!found.has(key)) found.set(key, { name, action: 'forbid' })
    }
    // Outside a UI substitution, a quoted restriction can narrow an existing
    // grant. It cannot authorize a file or supply an extra reference.
    if (guard !== text) {
      for (const [key, { action }] of collectPathIntents(guard).found) {
        const current = found.get(key)
        if (current && (action === 'forbid' || (action === 'reference' && current.action === 'modify')))
          current.action = action
      }
    }
  }
  const denied = intentInfo.forbiddenDirectories
  const names = (kind: Intent) => [...found.values()].filter((x) => x.action === kind).map((x) => x.name)
  const edits = names('modify')
  // If every explicit target is also denied, never reopen automatic selection.
  const restrictions = boundary?.forbidden ?? []
  const conflict =
    edits.some((f) => excludedPath(f, denied)) ||
    (requested && !edits.length) ||
    !!(
      intentInfo.readRestricted &&
      (!boundary ||
        issues.length ||
        !edits.length ||
        edits.length > 3 ||
        names('reference').length ||
        names('mention').length ||
        edits.some((f) => executionTier(f) !== 1 || excludedPath(f, restrictions)) ||
        restrictions.some((f) => executionTier(f) === 3))
    )
  return {
    blocked: issues.length > 0,
    allowed: issues.length === 0 && !conflict,
    issues,
    modify:
      intentInfo.mode === 'edit' && !(intentInfo.readRestricted && conflict)
        ? edits.filter((f) => !excludedPath(f, denied))
        : [],
    conflict,
    references: intentInfo.readRestricted ? [] : names('reference'),
    forbiddenPaths: [...new Set([...names('forbid'), ...denied, ...restrictions])],
    mentions: names('mention'),
  }
}
export function explicitTargets(command: string, limit = 3) {
  const { modify, blocked } = executionPaths(command)
  return !blocked && modify.length && modify.length <= Math.min(limit, 3) ? modify : undefined
}
export function executionScope(command: string) {
  const { modify, forbiddenPaths, references, conflict } = executionPaths(command)
  const editable = executionIntent(command).mode === 'edit' && !conflict
  const files = modify.length <= 3 ? modify : []
  const planTests = references.length > 0 && addTests.test(executionText(command).text)
  return {
    files,
    references,
    forbiddenPaths,
    autoScopeLimit: !editable || modify.length || planTests ? 0 : 3,
    proposeFiles: editable && !files.length,
  }
}
