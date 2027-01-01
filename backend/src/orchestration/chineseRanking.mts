// Recognise common UI states in an informal request. Expand only to literal
// postings, never to file paths, identifiers or terms sent to the planner.
const states = [
  '关闭 关停 禁用 停用 禁止 暂停 不让 不许 不允许 不支持 不开放 合上 关上 关掉 关了',
  '开启 启用 开放 开通 打开 解禁 掀开 开了',
  '启动 发动 开机 运转 转起来 跑起来',
  '停止 停机 关机 停下来 停了',
  '展开 铺开 放下 拉下 放开',
  '收起 合拢 折叠 卷回 卷起 收回',
  '连接 联机 连上 接通 联网',
  '中断 断开 断线 失联 掉线 离线 失去联系',
  '恢复 复原 重连 重新连 再次连 又连',
  '成功 顺利完成',
  '失败 出错',
  '完成 完毕 结束 终了',
  '更新 改完 修改完 刷新',
  '计划 规划 安排 排期 日程',
  '校准 标定 校对 校正',
  '自动 定时 周期性',
  '堵塞 阻塞 堵住 塞住 堵了 不通',
  '进水 入水 水进来 水流入 进来的水',
  '出水 排水 排出 水流出 流出去',
  '温度 气温 温控',
  '湿度 干湿',
  '过高 太高 偏高 高于上限 超过上限 超标',
  '过低 太低 偏低 低于下限 低于标准',
  '灯光 光照 照明 补光',
  '传感器 感应器 探头',
  '西红柿 番茄',
  '马铃薯 土豆',
  '自行车 单车 脚踏车',
  '电池 电量 电力',
  '订单 订购 下单',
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
const exactScore = 24

// A result can be negated across its verb (“未打印成功”). Stop at punctuation
// and connective words so a separate, positive clause keeps its meaning.
function polarity(text: string) {
  return text
    .replace(/(?:并非|并不是|不是|并不|不)(?:没有|没能|没|未能|未|不)/g, '')
    .replace(
      /(?:没有|没能|并未|尚未|未能|并非|不是|没|未|不)((?:(?![但却且又而和或后时就才])\p{Script=Han}){0,6}?)(成功|失败)/gu,
      (_, verb, result) => verb + (result === '成功' ? '失败' : '成功')
    )
    .replace(
      /(?:没有|没能|并未|尚未|未能|并非|不是|不再|没|未|不)((?:立即|自动|及时|正常|完全|顺利|重新|再次|稳定|正确|手动|能){0,3})(恢复|连上|连接|接通|上线|中断|断开|断线|掉线|离线)/g,
      (_, adverbs, state) => adverbs + (/中断|断开|断线|掉线|离线/.test(state) ? '恢复' : '中断')
    )
    .replace(
      /(?:没有|并未|尚未|不再|没|未|不)(?:自动|重新)?(开启|打开|启用|开放|开通|掀开|关闭|停用|禁用|关停|关上|合上|关掉)/g,
      (_, action: string) => (/关闭|停用|禁用|关停|关上|合上|关掉/.test(action) ? '开启' : '关闭')
    )
}

// Filter literal hits only. Keep identifiers and paths unmodified and never
// add synthetic text to the match hints returned to the planner.
export function literalTerms(query: string, terms: Set<string>) {
  const normalized = polarity(query)
  if (normalized === query) return terms
  return new Set([...terms].filter((key) => !query.includes(key) || normalized.includes(key)))
}

function meaning(text: string) {
  return (
    polarity(text)
      // Chinese result complements attach to the verb itself. Keep the verb
      // for object matching and normalise the outcome separately.
      .replace(/(?:没(?:有)?|未)([\p{Script=Han}]{1,4}?)好(?=[了过，。！？,!.?]|$)/gu, '$1失败')
      .replace(/好(?:了|啦|后|以后)/g, '成功')
      .replace(/完(?=[了后时，。！？,!.?]|$)/g, '完成')
      .replace(/(?:太|过于|特别|非常|过)(热|冷)/g, (_, level) => (level === '热' ? '温度过高' : '温度过低'))
      .replace(/(?:太|过于|特别)(?:干燥|潮湿|干|湿)|(?:干|湿)得(?=不行|都|快|厉害)/g, (s) =>
        s.includes('湿') ? '湿度过高' : '湿度过低'
      )
      .replace(/灯(?=不够亮|太暗|不亮)/g, '灯光')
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

function evidence(
  label: string,
  query: string,
  chars: Set<string>,
  concepts: string[][],
  nouns: Set<string>,
  direct: boolean
) {
  if (label.length < 3) return 0
  if (label.length >= 4 && query.includes(label)) return exactScore
  const state = meaning(label)
  const overlap = [...stems(state)].filter((c) => chars.has(c))
  const groups = concepts.filter((group) => group.some((s) => state.includes(s)))
  // A different wording of a generic state (e.g. expired) needs corroboration
  // from the same label. Never assemble a match from unrelated lines.
  if (!direct && groups.length < 2) {
    if (!groups.length) return 0
    const objects = overlap.filter((c) => !groups[0].some((word) => word.includes(c)))
    // A classifier can identify a one-character noun ("那扇门"). Requiring
    // both it and a state prevents lone verbs from selecting arbitrary files.
    if (objects.length < 2 && !objects.some((c) => nouns.has(c))) return 0
  }
  // Two cues in one label should outweigh a single verb copied literally
  // (lookup gives the raw bigram its own points). Preserve object tie-breaks.
  const bonus = Math.min(14, groups.length * 4 + (groups.length >= 2 ? 3 : 0))
  return Math.min(exactScore - 1, Math.min(10, overlap.length) + bonus)
}

export function labelScores(
  postings: Map<string, Posting[]>,
  terms: Set<string>,
  permitted: Set<string>,
  query: string
) {
  const best = new Map<string, Score>()
  if (!/\p{Script=Han}/u.test(query)) return best
  const state = meaning(query)
  const chars = stems(state)
  const nouns = new Set(
    [...query.matchAll(/[那这一两几][扇辆张件台座盏把支块瓶](\p{Script=Han})/gu)].map((m) => m[1])
  )
  const concepts = states.filter((group) => group.some((s) => state.includes(s)))
  const completed = completedAction(query)
  const checked = new Set<Posting>()
  function collect(key: string, direct: boolean) {
    for (const item of postings.get(key) ?? []) {
      if (!item.literal || !permitted.has(item.path) || checked.has(item)) continue
      checked.add(item)
      const base = evidence(item.literal, query, chars, concepts, nouns, direct)
      // A secondary clue neither creates a match nor outweighs the exact label.
      const score =
        base && base < exactScore && completed?.(item.literal) ? Math.min(exactScore - 1, base + 8) : base
      if (score > (best.get(item.path)?.score ?? 0))
        best.set(item.path, { path: item.path, score, lines: item.lines })
    }
  }
  for (const term of terms) if (term.length === 2 && /\p{Script=Han}/u.test(term)) collect(term, true)
  for (const group of concepts) for (const word of group) collect(word.slice(0, 2), false)
  return best
}
