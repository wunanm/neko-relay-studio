import * as z from 'zod/v4/mini'

// Only text. These values cannot carry a task ID, a callback, a permission or an operation.
export const summaryNames = ['RoundResult', 'Diagnostics', 'TaskSummary'] as const
const forbidden =
  /密码|私钥|验证码|密钥|password|secret|api[ _-]?key|token|passcode|(?:[a-z]+:)?\/\/|javascript:|data:|[^\x20-\uffff]|[\u007f\u202a-\u202e\u2066-\u2069<>]/i
const literal = (n: number) =>
  z.string().check(
    z.maxLength(n),
    z.refine((s) => !!s.trim() && !forbidden.test(s))
  )
export const summarySchema = z
  .strictObject({
    kind: z.enum(summaryNames),
    title: literal(80),
    items: z.array(literal(320)).check(z.minLength(1), z.maxLength(12)),
  })
  .check(
    z.refine(({ kind, items }) => {
      if (kind === 'RoundResult' && items.length < 2) return false
      const columns = kind === 'RoundResult' ? items[0]?.split('|').length : 2
      return (
        !!columns &&
        columns >= 2 &&
        columns <= 4 &&
        items.every((item) => {
          const cells = item.split('|')
          return cells.length === columns && cells.every((cell) => !!cell.trim())
        })
      )
    })
  )
export type SummaryCard = z.infer<typeof summarySchema>
export function summaryInstruction() {
  const [comparison, diagnostics, task] = summaryNames
  return `只读摘要可用 ${comparison}（方案对比，至少两行）、${diagnostics}（诊断）、${task}（任务）。每行“名称|说明”，最多12行。`
}
