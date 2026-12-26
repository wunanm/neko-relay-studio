// Synthetic material only. The public composer caps a relay goal at 4,000 characters.
// Long text files travel through an ordinary, individually targeted consultation first.
function ledger(count: number, index: number, section: number) {
  const rows = []
  for (let n = 1; n <= count; n++) {
    const serial = 10000 * section + n
    const quantity = ((n * 73 + index * 109 + section * 17) % 900) + 100
    rows.push(`批号${serial}｜分区${(n + index) % 17}｜数量${quantity}｜状态归档，仅供追溯。`)
  }
  return rows
}
// A 30k attachment fits alone, but leaves no budget for a quote when the model
// doesn't report a window. Keep the three placements and the token floor by
// using compact, deterministic inventory codes in quoted exercises.
function compactLedger(index: number, section: number) {
  return Array.from({ length: 150 }, (_, row) => {
    let state = index * 10007 + section * 997 + row
    let serial = ''
    for (let position = 0; position < 17; position++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      serial += String.fromCharCode(65 + ((state >>> 16) % 26)) + (state % 10)
    }
    return `归档｜${serial}｜${100 + ((row * 73 + index * 109 + section * 17) % 900)}`
  })
}

export function sourceCase(index: number, quoted = false) {
  const values = [241 + 17 * index, 53 + 7 * index, 16 + index]
  const attachments = values.map((value, part) => {
    const rows = quoted ? compactLedger(index, part + 1) : ledger(340, index, part + 1)
    const placement = [2, rows.length / 2, rows.length - 3][part]
    rows.splice(placement, 0, `有效清单：仓位${'甲乙丙'[part]}，核准数量${value}件。`)
    return { name: `仓库${part + 1}.txt`, text: rows.join('\n') }
  })
  return {
    attachments,
    expected: values.join('/'),
    message:
      '阅读全部三份清单。每份只有一条“有效清单”，忽略归档行。按仓位甲乙丙顺序只输出三个核准数量，以半角斜杠分隔，例如 11/22/33。不要单位和说明。',
  }
}

// Distinguish the number to submit from a case identifier. The reviewer
// should evaluate the delivered integer, not pass the intentionally bad draft.
export const repairPlan =
  '退回再审演练。第一棒作者用 done，text 只写一个半角数字“0”，不要提前解题。这个 0 是故意错误的首稿。核对者第一次必须用 revise 退回，给出正确算式和结果。收到退回后作者用 done 只交正确整数。核对者复审正确才用 verified。'

export function contextCase(index: number, order: { id: string }[], repair: boolean, extracted?: string) {
  const [first, second, third] = order
  if (!repair && !extracted) throw Error('Missing source extraction')
  const values = repair
    ? [359 + index * 11, 72 + index, 24 + index * 2]
    : (extracted ?? '').split('/').map(Number)
  const rows = ledger(119, index, repair ? 5 : 4)
  for (const [at, part] of [
    [117, 2],
    [58, 1],
    [1, 0],
  ])
    rows.splice(at, 0, `有效清单：仓位${'甲乙丙'[part]}，核准数量${values[part]}件。`)
  const goal = '只计算三条有效清单的甲加乙减丙。归档行均无效。最终候选只含十进制整数。'
  const plan = repair
    ? repairPlan
    : `按顺序交接。${first.id} 必须用 next 交给 ${second.id}，text 列出三个核准数量，question 要求算甲加乙；${second.id} 必须用 next 给 ${third.id}，text 提供小计，question 要求减去丙。${third.id} 用 done 提交最终整数，核对者核对原始三项后用 verified。`
  const message = [goal, plan, ...rows, goal, plan].join('\n')
  if (message.length > 4000) throw Error('Synthetic goal exceeds the public message limit')
  return { message, expected: String(values[0] + values[1] - values[2]) }
}

// For ordinary quoted chat only. Never strip text from a message or interpret
// a conversational answer as a grant, routing decision or tool call.
const labels = ['核准', '小计', '结算', '复审']

export function gradeChatAnswer(text: string | undefined, expected: string, stage?: number) {
  const answer = text?.trim() ?? ''
  const exact = answer === expected
  if (stage == null) return { exact, matched: exact }
  const prefix = `【${labels[stage]}=`
  const values = answer.split(prefix)
  const matched = values.length === 2 && values[1].startsWith(`${expected}】`) && !/ERROR/i.test(answer)
  return { exact, matched }
}

export function chatQuestion(instruction: string, stage: number) {
  return `${instruction} 请将上述结果写成【${labels[stage]}=结果】，只写一次，用实际结果替换“结果”。括号外可自然交流。`
}
