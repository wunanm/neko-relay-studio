import { useLayoutEffect, useState } from 'react'
import {
  excludedPath,
  type executionPaths,
  validCompanionModule,
  validCompanionPath,
} from '../../../packages/protocol/index.mts'
import type { Delivery } from './useChat'

export function useVerificationConsent(
  chat: Delivery,
  command: string,
  paths: ReturnType<typeof executionPaths>,
  testKey: string,
  native: boolean,
  single: boolean,
  controlled: boolean
) {
  const { executing, draft, files } = chat
  const [tests, setTests] = useState('')
  const [types, setTypes] = useState('')
  const [testFile, setTestFile] = useState<string>()
  const [imports, setImports] = useState(false)
  function chooseTest(file?: string) {
    setTestFile(file)
    setImports(false)
  }
  const [draftPermit, setDraftPermit] = useState('')
  // These are choices for the current composer. Only the final plan can grant access.
  const settingsKey = JSON.stringify([
    testKey,
    native,
    draft.taskId,
    draft.quote,
    chat.fresh,
    chat.history,
    files.map((f) => f.uploadId),
  ])
  const runCompanion = executing && settingsKey === tests
  const companionTest = runCompanion ? testFile : undefined
  const projectTypes = executing && native && settingsKey === types
  const invalidTest =
    companionTest !== undefined &&
    (!validCompanionPath(companionTest) ||
      excludedPath(companionTest, [...paths.modify, ...paths.references, ...paths.forbiddenPaths]))
  const canReviewImports = !!companionTest && !invalidTest && paths.modify.some(validCompanionModule)
  const offerUnit =
    executing &&
    !runCompanion &&
    single &&
    !paths.modify.length &&
    /(?:单测|单元测试|unit tests?)/i.test(command)
  // Unlike plan-reviewed checks this shortcut can create a draft directly.
  const draftKey = JSON.stringify([settingsKey, command])
  const draftUnit = offerUnit && draftPermit === draftKey
  function resetVerification() {
    setTests('')
    setTypes('')
    chooseTest()
    setDraftPermit('')
  }
  useLayoutEffect(() => {
    if (!runCompanion) {
      setTests('')
      setTestFile(undefined)
      setImports(false)
    }
    if (!projectTypes) setTypes('')
    if (!draftUnit) setDraftPermit('')
  }, [runCompanion, projectTypes, draftUnit])
  return {
    resetVerification,
    runCompanion,
    offerUnit,
    draftUnit,
    confirmDraft: (v: boolean) => setDraftPermit(v ? draftKey : ''),
    confirmTests: (v: boolean) => setTests(v ? settingsKey : ''),
    native,
    companionTest,
    invalidTest,
    chooseTest,
    canReviewImports,
    reviewCompanionImports: canReviewImports && imports,
    confirmImports: setImports,
    projectTypes,
    confirmTypes: (v: boolean) => setTypes(v ? settingsKey : ''),
    hint: projectTypes
      ? '核对计划和本机检查范围后执行 · 合并前确认'
      : draftUnit
        ? '仅新建同目录单测草稿 · 同名文件需确认 · 合并前确认'
        : runCompanion || controlled || paths.modify.length > 3
          ? '核对计划后执行 · 合并前确认'
          : paths.modify.length
            ? `仅修改 ${paths.modify.join('、')} · 合并前确认`
            : '自动定位最多 3 个普通文件 · 合并前确认',
  }
}
