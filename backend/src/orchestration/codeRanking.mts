import type { ReconSnapshot } from '../contracts.mjs'
import { labelScores, literalTerms } from './chineseRanking.mts'

const dictionary = [
  '登录 登陆 login signin auth',
  '按钮 button btn',
  '上传 附加 upload attach attachment',
  '上传 输入框 文本框 input composer toolbar tools',
  '弹窗 对话框 dialog modal popup sheet',
  '配置 设置 settings preferences config controls',
  '卡片 card',
  '工具栏 工具 tools toolbar',
  '脚本 scripts script',
  '本机 本地 local',
  '路径 paths path',
  '单测 测试 test spec',
  '校验 检查 验证 verify check verification validate valid',
  '文件名 filename name',
  '协议 protocol',
  '操作 控件 controls',
  '弹出层 浮窗 overlay',
  '超时 timeout',
  '聊天 会话 chat channel conversation',
  '模型 model',
  '计费 预算 费用 budget billing ledger',
  '执行 execute execution',
  '附件 attachment file',
  '清理 clean cleanup',
  '工作区 workspace',
  '工友 成员 member agent',
  '输入框 composer input',
  '提示 错误 error message',
  '任务 task job',
  '界面 页面 view page',
  '项目 project',
  '文件 file',
  '发送 send submit',
  '标题 title header',
].map((group) => group.split(' '))
let segmenter: Intl.Segmenter | undefined
const stop =
  /^(?:帮我|一下|看看|点击|这个|修复|问题|调整|修改|没反应|需要|请|要求|一个|src|tsx?|mts|jsx?|html|css|json|the|fix|and|for|add)$/
function words(value: string) {
  const out = new Set<string>()
  for (const part of value
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .match(/[a-z\d]{2,}|[\p{Script=Han}]{2,}/gu) ?? []) {
    if (stop.test(part)) continue
    if (/^[a-z\d]/.test(part)) out.add(part)
    else {
      segmenter ??= new Intl.Segmenter('zh', { granularity: 'word' })
      for (const item of segmenter.segment(part))
        if (item.segment.length > 1 && !stop.test(item.segment)) out.add(item.segment)
      for (let i = 1; i < part.length && out.size < 80; i++) out.add(part.slice(i - 1, i + 1))
    }
    if (out.size >= 80) break
  }
  return out
}
export type Hint = NonNullable<ReconSnapshot['candidateHints']>[number]
type Posting = { path: string; symbol?: string; literal?: string; lines?: number }
type Index = {
  postings: Map<string, Posting[]>
  identifiers: Map<string, string[]>
  indexed: Set<string>
}
export function queryTerms(query: string) {
  const terms = words(query)
  for (const group of dictionary)
    if (group.some((s) => terms.has(s) || (/^[\p{Script=Han}]/u.test(s) && query.includes(s))))
      for (const s of group) terms.add(s)
  return terms
}
export function makeIndex(candidates: Iterable<string>) {
  const index: Index = { postings: new Map(), identifiers: new Map(), indexed: new Set() }
  for (const path of candidates) add(index, words(path), { path })
  return index
}
// Merge into a new snapshot. Readers holding the old maps and buckets remain isolated.
export function publish(base: Index, changes: Index): Index {
  const postings = new Map(base.postings)
  for (const [key, extra] of changes.postings) {
    const bucket = postings.get(key)
    if (bucket || postings.size < 24000)
      postings.set(key, bucket ? bucket.concat(extra).slice(0, 160) : extra)
  }
  return {
    postings,
    identifiers: new Map([...base.identifiers, ...changes.identifiers]),
    indexed: new Set([...base.indexed, ...changes.indexed]),
  }
}
function add(index: Index, keys: Set<string>, posting: Posting) {
  for (const key of keys) {
    let bucket = index.postings.get(key)
    if (!bucket) {
      if (index.postings.size >= 24000) continue
      bucket = []
      index.postings.set(key, bucket)
    }
    if (bucket.length < 160) bucket.push(posting)
  }
}
export function capture(index: Index, path: string, body: string) {
  // Identifiers are local-only. Match full names without copying arbitrary text to a hint.
  const ids = new Set<string>()
  for (const [name] of body.matchAll(/\b[a-z][\w$]{0,48}[A-Z][\w$]{1,32}\b/g)) {
    ids.add(name)
    if (ids.size === 128) break
  }
  if (ids.size) index.identifiers.set(path, [...ids])
  const lines = body.split('\n', 601).length
  const symbols = body.matchAll(
    /\b(?:export\s+(?:default\s+)?(?:async\s+)?(?:function|const|class|interface|type)|def)\s+([A-Za-z_$][\w$]{0,79})/g
  )
  let n = 0
  for (const [, symbol] of symbols) {
    add(index, words(symbol), { path, symbol, lines })
    if (++n === 16) break
  }
  n = 0
  for (const [literal] of body.matchAll(/[\p{Script=Han}]{2,24}/gu)) {
    const keys = new Set<string>()
    for (let i = 1; i < literal.length; i++) keys.add(literal.slice(i - 1, i + 1))
    add(index, keys, { path, literal, lines })
    if (++n === 24) break
  }
}
function rankQuery(index: Index, query: string, permitted: Set<string>, matches: Map<string, Hint>) {
  // An exact project-relative path in an approved excerpt is a ranking hint only.
  // Neither an excerpt nor a synthetic test filename can introduce a new candidate.
  const mentions = new Set(query.match(/(?:[\w.-]+\/)+[\w.-]+\.[a-z0-9]+/gi) ?? [])
  for (const path of mentions)
    if (permitted.has(path) && !matches.has(path)) matches.set(path, { path, score: 0 })
  const ids = new Set(query.match(/\b[a-z][\w$]{0,48}[A-Z][\w$]{1,32}\b/g) ?? [])
  if (ids.size)
    for (const [path, identifiers] of index.identifiers) {
      if (!permitted.has(path)) continue
      const found = identifiers.filter((s) => ids.has(s))
      if (!found.length) continue
      const hint: Hint = matches.get(path) ?? { path, score: 0 }
      hint.score += found.some((id) => !/^on[A-Z]/.test(id)) ? 34 : 5
      hint.matchedLiterals = [
        ...new Set([
          ...found.sort((a, b) => Number(/^on[A-Z]/.test(a)) - Number(/^on[A-Z]/.test(b))),
          ...(hint.matchedLiterals ?? []),
        ]),
      ].slice(0, 3)
      matches.set(path, hint)
    }

  for (const hint of matches.values()) {
    const path = hint.path
    if (mentions.has(path)) hint.score += 80
    if (
      /(?:按钮|弹窗|工具栏|输入框|button|dialog|toolbar)/i.test(query) &&
      /\.(?:[jt]sx|vue|svelte)$/i.test(path)
    )
      hint.score += 13
    if ((hint.matchedSymbols ?? []).some((s) => /[a-z][A-Z]/.test(s) && query.includes(s))) hint.score += 24
  }
}

// A named module with a matching export can offset the three literal hits
// of a broader file. Path-only lookups and their read queue are unchanged.
function namedExportBonus(hint: Hint, terms: Set<string>, pathHits: number) {
  if (pathHits < 2 || !hint.matchedSymbols?.length) return 0
  const parts = hint.path.toLowerCase().split('/')
  const stem = parts.pop()?.replace(/\.[^.]+$/, '')
  const parent = parts.at(-1)
  if (!stem || !parent || parent === stem || !terms.has(parent) || !terms.has(stem)) return 0
  return hint.matchedSymbols.some((name) => words(name).has(stem)) ? 12 : 0
}

export function lookup(index: Index, terms: Set<string>, permitted: Set<string>, query: string) {
  const literalKeys = literalTerms(query, terms)
  const eligible = (path: string, key: string, literal?: string) =>
    permitted.has(path) && (!literal || literalKeys.has(key))
  const matches: Map<string, Hint> = labelScores(index.postings, literalKeys, permitted, query)
  const relevance = new Map<string, number>()
  const literals = new Map<string, number>()
  const pathHits = new Map<string, number>()
  function rank(hint: Hint, key: string, { path, symbol, literal, lines }: Posting) {
    // Do not let many common two-character fragments of unrelated prose
    // displace a direct filename or component match.
    if (literal) {
      const hits = (literals.get(path) ?? 0) + 1
      literals.set(path, hits)
      if (hits <= 3) hint.score += 4
    } else if (symbol) hint.score += 3
    else {
      hint.score += 3
      pathHits.set(path, (pathHits.get(path) ?? 0) + 1)
    }
    const specificity = 1 / Math.sqrt(index.postings.get(key)?.length ?? 1)
    relevance.set(path, (relevance.get(path) ?? 0) + specificity * (literal ? 0.3 : 1))
    if (lines) hint.lines = lines
    if (symbol) hint.matchedSymbols = [...new Set([...(hint.matchedSymbols ?? []), symbol])].slice(0, 3)
    // Send matched query terms, never arbitrary UI strings from the project.
    if (literal) hint.matchedLiterals = [...new Set([...(hint.matchedLiterals ?? []), key])].slice(0, 3)
  }
  for (const key of terms) {
    const seen = new Set<string>()
    for (const { path, symbol, literal, lines } of index.postings.get(key) ?? []) {
      if (!eligible(path, key, literal)) continue
      let hint = matches.get(path)
      if (!hint) {
        hint = { path, score: 0 }
        matches.set(path, hint)
      }
      const type = literal ? 'literal' : symbol ? 'symbol' : 'path'
      if (seen.has(type + path)) continue
      seen.add(type + path)
      rank(hint, key, { path, symbol, literal, lines })
    }
  }
  rankQuery(index, query, permitted, matches)
  for (const hint of matches.values()) {
    const path = hint.path
    const count = pathHits.get(path) ?? 0
    // Prefer one export covering multiple query terms to unrelated one-word hits.
    const coverage = Math.max(
      0,
      ...(hint.matchedSymbols ?? []).map((name) => [...words(name)].filter((word) => terms.has(word)).length)
    )
    if (coverage >= 2) hint.score += 8 * (coverage - 1)
    hint.score += namedExportBonus(hint, terms, count)
    // A runner-discoverable test with a matching module stem is a better fit
    // than a utility whose camel-case name merely ends in "Test".
    const testModule = /(?:^|\/)([^/]+?)\.(?:test|spec)\.[cm]?[jt]sx?$/i.exec(path)?.[1]
    if (terms.has('test') && testModule && terms.has(testModule.toLowerCase())) {
      hint.score += 15
    }
    const priorities = /(?:\.test\.|\.spec\.|Test\.)/i.test(path) && !terms.has('test') ? 0.7 : 1
    hint.score = Math.round(
      (hint.score + 4 * count + (count >= 2 ? 6 : 0) + 4 * (relevance.get(path) ?? 0)) * priorities
    )
  }
  return [...matches.values()]
    .sort((a, b) => b.score - a.score || a.path.length - b.path.length || a.path.localeCompare(b.path))
    .slice(0, 12)
}

export function matchedDirectories(cache: Index, terms: Set<string>, candidates: Set<string>) {
  // Reserve some cold reads for modules named by the query. Otherwise common
  // filenames (e.g. test/verify) can consume all slots before any symbol in
  // the requested directory is indexed. Keep the same read and return limits.
  const directories = new Set<string>()
  const groups = [...terms]
    .map((term) => [term, cache.postings.get(term) ?? []] as const)
    .sort((a, b) => a[1].length - b[1].length)
  for (const [term, postings] of groups) {
    for (const { path, symbol, literal } of postings) {
      if (symbol || literal || !candidates.has(path)) continue
      const parts = path.toLowerCase().split('/')
      if (parts.at(-2) === term) directories.add(path)
      if (directories.size >= 24) break
    }
    if (directories.size >= 24) break
  }
  return directories
}
