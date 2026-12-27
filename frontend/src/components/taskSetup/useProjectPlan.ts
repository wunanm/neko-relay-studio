import { useCallback } from 'react'
import { useOnChange } from '../../useOnChange'
import { useState } from 'react'
import { useProjectMemory } from '../ProjectMemory'
import { useProjectInspection, targetProblem } from '../ProjectInspection'
import { useLiveProject } from '../ProjectScripts'
import { useProjectContext } from '../TeamSetup'
import type { Strategy } from '../../services/core'
import { paths, operations } from './fileScope'
export type TaskInputs = {
  enabled: boolean
  type: 'smartText' | 'smart' | 'project' | 'single' | 'dual'
  workspace: string
  command: string
  firstMember?: string
  firstImage?: string
  firstPage: boolean
  remoteWorker: boolean
  channelId?: string
  channelAgents?: string[]
  channelRevision?: number
  channelLabels?: Record<string, string>
}
export function useProjectPlan(input: TaskInputs) {
  const { enabled, type, workspace, command, firstImage, firstPage } = input
  const textOnly = type === 'smartText'
  const smart = type === 'smart' || textOnly
  const [preference, setPreference] = useState('balanced')
  const [excluded, setExcluded] = useState<string[]>([])
  const project = type === 'project'
  const [strategy, choose] = useState<Strategy>(firstPage ? 'single' : 'race')
  const [files, setFiles] = useState('')
  const [discovery, discover] = useState(false)
  const [exclude, excludePaths] = useState('')
  const [changes, setChanges] = useState('')
  const [second, setSecond] = useState('')
  const [refs, setRefs] = useState('')
  const [testFile, setTestFile] = useState('')
  const [acceptance, setAcceptance] = useState('manual')
  const [autoWrite, setAutoWrite] = useState(false)
  const [autonomous, setEngineering] = useState(true)
  const engineering = type === 'smart' && autonomous
  const [useNative, setNative] = useState(false)
  const [batch, setBatch] = useState(false)
  const [batchSize, setBatchSize] = useState({ paths: 32, kib: 256 })
  const exploring = engineering && discovery
  const native = smart && engineering && useNative && !exploring
  const resolveBatchReview = () => ((native || exploring) && batch ? batchSize : undefined)
  const batchReview = resolveBatchReview()
  useOnChange(
    [workspace, type, native],
    useCallback(() => {
      setBatch(false)
    }, [])
  )
  const matchesInvalidBatch = () =>
    !!batchReview &&
    (!Number.isInteger(batchReview.paths) ||
      batchReview.paths < 1 ||
      batchReview.paths > 64 ||
      !Number.isInteger(batchReview.kib) ||
      batchReview.kib < 16 ||
      batchReview.kib > 512)
  const invalidBatch = matchesInvalidBatch()
  const selectedOps = native ? operations(changes) : []
  const invalidOps = selectedOps.some(
    (op) =>
      !op.from ||
      op.from.endsWith('/') ||
      op.from.includes('->') ||
      (op.kind !== 'delete' &&
        (!op.to || op.to.endsWith('/') || op.to.toLowerCase() === op.from.toLowerCase()))
  )
  const fileOps = selectedOps.filter((op) => op.kind !== 'directory')
  const directoryOps = selectedOps
    .filter((op) => op.kind === 'directory')
    .map(({ from, to }) => ({ from, to: to ?? '' }))
  const memory = useProjectMemory({ active: enabled, workspace, command })
  const context = useProjectContext(type === 'smart' && !exploring && enabled, workspace, command)
  const runtime = useLiveProject(smart && engineering && !exploring && enabled, workspace)
  const inspection = useProjectInspection(
    smart && engineering && !exploring && enabled,
    workspace,
    native,
    runtime.live
  )
  const { python, pytest, adapter, targets } = inspection
  const projectTests = targets.length > 0
  const resolveProjectName = () =>
    adapter === 'go' ? 'Go 工程验收' : adapter === 'rust' ? 'Rust 工程验收' : '项目自带测试'
  const projectName = adapter === 'mixed' ? '联合验收' : resolveProjectName()
  const resolveProjectOptions = () =>
    projectTests ? { adapter, targets } : python ? { adapter: 'python', ...(pytest && { pytest: true }) } : {}
  const projectOptions = resolveProjectOptions()
  const scope = [
    ...new Set([...paths(files), ...fileOps.flatMap((op) => (op.to ? [op.from, op.to] : [op.from]))]),
  ]
  const matchesHasTest = () =>
    !textOnly &&
    !python &&
    !projectTests &&
    !runtime.live &&
    (type === 'smart' || project) &&
    !!testFile.trim()
  const hasTest = matchesHasTest()
  const generateTests = type === 'smart' && !hasTest && !pytest && !projectTests
  const [target, selectTarget] = useState<string>()
  const matchesVisual = () => !python && !!(generateTests && firstImage && firstImage === target)
  const visual = matchesVisual()
  useOnChange(
    [enabled, workspace, firstImage, python, projectTests],
    useCallback(() => {
      selectTarget(undefined)
    }, [])
  )
  const resolveAdapterProblem = () =>
    projectTests
      ? targetProblem(targets, scope)
      : python && (!scope.length || scope.some((f) => !f.endsWith('.py')))
        ? '请在文件范围中指定本次交付的 .py 文件。'
        : engineering && smart && !runtime.live && scope.some((f) => /\.(go|rs)$/.test(f))
          ? '请先识别工程，在原生工作区选择 Go、Rust 或联合验收。'
          : !python &&
              engineering &&
              smart &&
              !runtime.live &&
              scope.length &&
              scope.every((f) => /\.py$/i.test(f))
            ? '请识别工程并启用原生工作区，选择 Python 验收方式。'
            : ''
  const validateProjectTests = () =>
    inspection.pending
      ? '请重新识别工程并核对所选目录及工具链。'
      : (pytest || projectTests) && selectedOps.length
        ? '项目自带测试不支持同时删除或重命名，请清空操作列表。'
        : resolveAdapterProblem()
  const adapterProblem = exploring ? '' : validateProjectTests()
  const resolveAutomation2 = () =>
    !textOnly && (projectTests || pytest || generateTests || (hasTest && acceptance !== 'manual'))
      ? {
          maxReworks: 2,
          ...(native && visual && { visualReserve: 2 }),
          autoDeliver: !native && !runtime.live && (generateTests ? autoWrite : acceptance === 'deliver'),
        }
      : undefined
  const automation = resolveAutomation2()
  const [first, setFirst] = useState(false)
  const split = strategy === 'parallel_split' || strategy === 'hybrid'
  const dual = project ? strategy !== 'single' : type === 'dual'
  return {
    textOnly,
    smart,
    preference,
    setPreference,
    excluded,
    setExcluded,
    project,
    strategy,
    choose,
    files,
    setFiles,
    discover,
    exclude,
    excludePaths,
    changes,
    setChanges,
    second,
    setSecond,
    refs,
    setRefs,
    testFile,
    setTestFile,
    acceptance,
    setAcceptance,
    autoWrite,
    setAutoWrite,
    setEngineering,
    engineering,
    setNative,
    batch,
    setBatch,
    batchSize,
    setBatchSize,
    exploring,
    native,
    batchReview,
    invalidBatch,
    selectedOps,
    invalidOps,
    fileOps,
    directoryOps,
    memory,
    context,
    runtime,
    inspection,
    python,
    pytest,
    projectTests,
    projectName,
    projectOptions,
    scope,
    hasTest,
    generateTests,
    selectTarget,
    visual,
    adapterProblem,
    automation,
    first,
    setFirst,
    split,
    dual,
  }
}
export type ProjectPlan = ReturnType<typeof useProjectPlan>
