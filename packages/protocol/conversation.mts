import * as z from 'zod/v4/mini'
import { companionModuleLimit, pathKey, validCompanionModule, validCompanionPath } from './executionPaths.mts'

const id = z.string().check(z.minLength(1))
const flag = z.optional(z.boolean())
const testPath = z.string().check(z.refine(validCompanionPath))
const hash = z.string().check(z.regex(/^[a-f0-9]{64}$/))
const moduleStamp = z.strictObject({ path: z.string().check(z.refine(validCompanionModule)), hash })
export const reviewedCompanion = z.strictObject({
  path: testPath,
  hash,
  modules: z.optional(
    z.array(moduleStamp).check(
      z.minLength(1),
      z.maxLength(companionModuleLimit),
      z.refine((rows) => new Set(rows.map((row) => pathKey(row.path))).size === rows.length)
    )
  ),
})
export type CompanionStamp = z.infer<typeof reviewedCompanion>
export const conversation = z
  .strictObject({
    binding: id,
    thread: z.optional(id),
    history: z.array(id).check(z.maxLength(10)),
    quotedMessageId: z.optional(id),
    omitQuotedQuestion: z.optional(z.literal(true)),
    runCompanion: flag,
    companionTest: z.optional(testPath),
    reviewCompanionImports: z.optional(z.literal(true)),
    projectTypes: z.optional(z.literal(true)),
    draftUnit: flag,
    paidSeats: z.optional(
      z.array(z.strictObject({ key: id, input: z.number(), output: z.number() })).check(z.maxLength(32))
    ),
    attachments: z
      .array(
        z.strictObject({
          name: id.check(z.maxLength(255)),
          text: id.check(z.maxLength(32000)),
        })
      )
      .check(z.maxLength(6)),
  })
  .check(
    z.refine((v) => !v.companionTest || (v.runCompanion === true && !v.draftUnit)),
    z.refine((v) => !v.reviewCompanionImports || !!v.companionTest)
  )
