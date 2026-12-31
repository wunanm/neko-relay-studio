import * as z from 'zod/v4/mini'
import { decisionTier, taskStatus } from './enums.mts'

export const executionProgress = z.lazy(() => {
  const id = z.string().check(z.minLength(1))
  const str = z.string()
  const num = z.number()
  const bool = z.boolean()
  const strings = z.array(str)
  const text = z.optional(str)
  const count = z.optional(num)
  const flag = z.optional(bool)
  const opt = z.optional
  const list = z.array
  return z.strictObject({
    id,
    updatedAt: id,
    status: taskStatus,
    decisionTier: opt(decisionTier),
    verificationTier: opt(z.enum(['V0', 'V1', 'V2'])),
    nodes: list(
      z.strictObject({
        id,
        agentId: text,
        role: text,
        goal: str,
        dependsOn: strings,
        files: strings,
        status: id,
        activeFile: text,
      })
    ),
    files: strings,
    build: text,
    partialBuild: flag,
    targeted: opt(
      list(
        z.strictObject({
          kind: id,
          passed: bool,
          partial: flag,
          tests: count,
          passedTests: count,
          skipped: count,
          todo: count,
          file: text,
          detail: text,
          status: opt(z.enum(['passed', 'failed', 'partial', 'skipped', 'unavailable'])),
        })
      )
    ),
    cost: opt(
      z.strictObject({
        ceiling: num,
        billed: num,
        estimated: num,
        held: num,
        pending: count,
        unknown: num,
        awaitingUsage: opt(count),
        awaitingBill: opt(count),
      })
    ),
    test: opt(z.strictObject({ status: id, passed: count, total: count, skipped: count, todo: count })),
    reason: text,
    hasDiff: bool,
    budgetReason: text,
    maxCalls: count,
  })
})
