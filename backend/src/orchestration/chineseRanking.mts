// Recognise common UI states in an informal request. Expand only to literal
// postings, never to file paths, identifiers or terms sent to the planner.
const states = [
  '关闭 关停 禁用 停用 禁止 暂停 不让 不许 不允许 不支持 不开放',
  '开启 启用 开放 开通 恢复 打开 解禁',
  '失效 过期 无效 作废 失灵',
  '耗尽 用完 用尽 用光 不剩',
  '余额 额度 配额 余量',
  '扣款 扣费 收费 付费 支付',
  '退款 退费 退钱 返还',
  '保存 存储 存档 暂存',
  '撤销 取消 撤回 作罢',
  '移除 删除 清除 删掉',
  '替换 更换 变更 调换 改换',
  '重复 多次 再次 反复',
  '领取 领到 收到 获取',
  '不足 不够 太少 缺少',
].map((group) => group.split(' '))

type Posting = { path: string; literal?: string; lines?: number }
type Score = { path: string; score: number; lines?: number }

// A negated switch must not count in favour of both states. Keep the original
// request for strict literal matching and scope decisions.
function switchState(text: string) {
  return text.replace(
    /(?:没有|并未|尚未|不再|未|不)(?:自动|重新)?(开启|打开|启用|开放|开通|关闭|停用|禁用|关停)/g,
    (_, action: string) => (/关闭|停用|禁用|关停/.test(action) ? '开启' : '关闭')
  )
}

// Fold equivalent stems only for comparison inside an already matched label.
// A lone character can never introduce a candidate.
function stems(text: string) {
  return new Set(
    text
      .replace(/晨/g, '早')
      .replace(/夜/g, '晚')
      .replace(/替/g, '代')
      .replace(/[已了的在给我把这那是有将正能不一下]/g, '')
      .match(/\p{Script=Han}/gu)
  )
}

// A page name later in the request may name the opposite operation.
// Give a completed action extra weight only when its own object also matches.
function completedAction(query: string) {
  const found =
    /(?:^|[，,。；;！!？?\n])\s*(?:我们|我|他|她)?(?:刚才|刚刚|刚|已经|又|才|先)?([\p{Script=Han}]{1,2})了([\p{Script=Han}]{2,24})/u.exec(
      query
    )
  if (!found || /^[不没未]/.test(found[1])) return
  const [, verb, object] = found
  const pairs: string[] = []
  for (let i = 1; i < object.length; i++) pairs.push(object.slice(i - 1, i + 1))
  return (label: string) => label.includes(verb) && pairs.some((word) => label.includes(word))
}

function evidence(label: string, query: string, chars: Set<string>, concepts: string[][], direct: boolean) {
  if (label.length < 3) return 0
  if (label.length >= 4 && query.includes(label)) return 16
  const state = switchState(label)
  const overlap = [...stems(state)].filter((c) => chars.has(c))
  const groups = concepts.filter((group) => group.some((s) => state.includes(s)))
  // A different wording of a generic state (e.g. expired) needs corroboration
  // from the same label. Never assemble a match from unrelated lines.
  if (!direct && groups.length < 2) {
    if (!groups.length || overlap.filter((c) => !groups[0].some((word) => word.includes(c))).length < 2)
      return 0
  }
  return Math.min(10, overlap.length) + Math.min(5, groups.length * 4)
}

export function labelScores(
  postings: Map<string, Posting[]>,
  terms: Set<string>,
  permitted: Set<string>,
  query: string
) {
  const best = new Map<string, Score>()
  if (!/\p{Script=Han}/u.test(query)) return best
  const state = switchState(query)
  const chars = stems(state)
  const concepts = states.filter((group) => group.some((s) => state.includes(s)))
  const completed = completedAction(query)
  const checked = new Set<Posting>()
  function collect(key: string, direct: boolean) {
    for (const item of postings.get(key) ?? []) {
      if (!item.literal || !permitted.has(item.path) || checked.has(item)) continue
      checked.add(item)
      const base = evidence(item.literal, query, chars, concepts, direct)
      // A secondary clue neither creates a match nor outweighs the exact label.
      const score = base && base < 16 && completed?.(item.literal) ? Math.min(15, base + 8) : base
      if (score > (best.get(item.path)?.score ?? 0))
        best.set(item.path, { path: item.path, score, lines: item.lines })
    }
  }
  for (const term of terms) if (term.length === 2 && /\p{Script=Han}/u.test(term)) collect(term, true)
  for (const group of concepts) for (const word of group) collect(word.slice(0, 2), false)
  return best
}
