import type { AccountBinding, NativeRequest } from './drivers/runtime.mts'

type NativeSession = NonNullable<RecordedCall['native']>
type NativeStep = {
  home: string
  preparation?: ReturnType<typeof import('./nativePreparation.mts').startNativePreparation>
  task: JobRecord
  node: StepSpec
  call: Pick<RecordedCall, 'id' | 'agentId' | 'modelId'>
  agent: RuntimeMember
  request: {
    pythonExecutable?: string
    pythonWheels?: string
    signal: AbortSignal
    assembly?: boolean
    markup?: false | ReturnType<typeof import('./staticContext.mts').markupPacket>
    reopen?: NativeSession
    incremental?: boolean
    prompt: string
    images?: string[]
    onPrompt?: (actual: string, images: number) => void
    onTerminal?: (row: TerminalEntry, workspaceId: string) => unknown
    onRequestId?: (id: string) => void
    quote?: NativeRequest['quote']
    bindAccount?: (account: AccountBinding) => boolean
    providerSession?: () => object | undefined
  }
  record: (
    session: NativeSession,
    event: { kind?: string; usage?: TokenCount; [key: string]: unknown }
  ) => unknown
  mcp?: {
    callTask: (
      binding: JobState['planning']['mcp'],
      taskId: string,
      callId: string,
      signal: AbortSignal,
      index: number
    ) => unknown
  }
  pythonExecutable?: string
  pythonWheels?: string
}

import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type {
  JobRecord,
  JobState,
  RecordedCall,
  RuntimeMember,
  StepSpec,
  TerminalEntry,
  TokenCount,
} from '../contracts.mjs'
import { errorInfo } from '../errorInfo.mts'
import { validateWorkspaceFile, writeWorkspaceText } from '../handoffBuilder.mts'
import { required } from '../required.mts'
import { changeReview } from './exploration.mts'
import { operationsFor } from './fileOps.mts'
import { fishExchange } from './fishTools.mts'
import { hostTools } from './hostTools.mts'
import { writeTargets } from './incremental.mts'
import { patchScript } from './integration.mts'
import { hasConflictMarkers, integratedFiles, sharedWriter } from './merge.mts'
import { nativeConsole } from './nativeConsole.mts'
import { continuation, contractHash } from './nativeContext.mts'
import { compileMember, memberPytestCommand, runPytest } from './pytest.mts'
import { preparePython } from './pythonEnv.mts'
import { byteLimit, singleFileLimit } from './reviewBatches.mts'
import { skillHints } from './skillHints.mts'
import { assemblyContext, resumeAssembly } from './staticContext.mts'
import { baselineBytes, baselineManifest, captureBaseline, loadBaseline } from './workspace/baseline.mts'
import {
  collectChanges,
  listMemberWorkspaces,
  resumeMemberWorkspace,
  saveCheckpoint,
} from './workspace/checkpoint.mts'
import { sha256 } from './workspace/manifest.mts'
import { scanWorkspace } from './workspace/nativePool.mts'
import { createMemberWorkspace, workspacePolicy } from './workspace/materialize.mts'
import { contains, fail, localDirectory } from './workspace/policy.mts'

const roots = (home: string, project: string) => ({
  project,
  store: path.join(home, 'base'),
  workspaces: path.join(home, 'ws'),
})

export async function authorizeNative(
  home: string,
  task: {
    workspacePath: string
    orchestration: { project: { nativeBase?: Parameters<typeof loadBaseline>[1] } }
  },
  sources: { baseline: Record<string, string | null> },
  fileOptions?: { includeOutputs?: string[]; protectedPaths?: string[] }
) {
  const project = await localDirectory(task.workspacePath)
  const parent = await localDirectory(path.dirname(home))
  home = path.join(parent, path.basename(home))
  if (contains(project, home) || contains(home, project))
    fail('WORKSPACE_OVERLAP', '请将项目和 Neko 私有目录分开。')
  const { store, workspaces } = roots(home, project)
  await mkdir(store, { recursive: true, mode: 0o700 })
  await mkdir(workspaces, { recursive: true, mode: 0o700 })
  const previous = task.orchestration.project.nativeBase
  const unchanged =
    previous && (await scanWorkspace(project, fileOptions)).baselineHash === previous.baselineHash
  const receipt = unchanged
    ? previous
    : required(await captureBaseline(project, store, fileOptions), 'baseline')
  const baseline = await loadBaseline(store, receipt)
  for (const [name, hash] of Object.entries(sources.baseline)) {
    if ((baseline.files[name]?.sha256 ?? null) !== hash)
      fail('WORKSPACE_CHANGED', '计划文件已变化或被安全规则排除。')
  }
  return receipt
}

export async function verifyNativeProject(
  home: string,
  task: JobRecord,
  stage: 'checkpoint' | 'writeback' = task.orchestration.status === 'awaiting_merge_approval'
    ? 'writeback'
    : 'checkpoint'
) {
  const receipt = task.orchestration.project.nativeBase
  if (!receipt) return
  const { store, project } = roots(home, task.workspacePath)
  if (stage === 'writeback') {
    const base = await baselineManifest(store, receipt)
    const policy = workspacePolicy(base, project)
    for (const { file } of writeTargets(task.orchestration)) {
      await validateWorkspaceFile(project, file, policy)
      if (
        (base.files[file]?.sha256 ?? null) !== task.orchestration.project.baseline[file] ||
        policy.protectedPaths.some((p) => contains(p, path.join(project, file)))
      )
        fail('BASELINE_CORRUPT', '写入范围与已授权的原生基线不符。')
    }
    return
  }
  const base = await loadBaseline(store, receipt)
  const current = await scanWorkspace(project, workspacePolicy(base, project))
  if (current.baselineHash !== base.baselineHash) fail('WORKSPACE_CHANGED', '原项目有外部改动，请重新核对。')
}

export function acpReferences(state: JobState, node: StepSpec) {
  const inputs = dependencies(state, node)
  return [
    ...new Set([
      ...state.project.references,
      ...Object.keys(inputs).filter((file) => inputs[file] !== null),
      ...(state.project.test ? [state.project.test] : []),
    ]),
  ]
}
export function dependencies(state: JobState, node: StepSpec) {
  const inputs = Object.create(null),
    seen = new Set()
  function visit(id: string) {
    if (seen.has(id)) return
    seen.add(id)
    const dep = required(
      state.plan.nodes.find((n) => n.id === id),
      'dep'
    )
    dep.dependsOn.forEach(visit)
    Object.assign(inputs, state.outputs[id]?.files)
  }
  node.dependsOn.forEach(visit)
  return state.project?.shared ? integratedFiles(state, seen) : inputs
}

function restoreOwner(state: JobState, node: StepSpec) {
  const repair = state.repairs?.[(state.nodeStates?.[node.id]?.repairRound ?? 0) - 1]
  const rollback = repair
    ? repair.rollbackRound
      ? repair.nodeIds
      : undefined
    : state.replans?.at(-1)?.rollbackIds
  return rollback?.includes(node.id) && !node.dependsOn.some((d) => rollback.includes(d))
}

export function nativeKey(
  state: JobState,
  node: StepSpec,
  member: {
    agentId: string
    modelId: string
    connection?: { configVersion?: unknown; connectionId?: string; accountKey?: unknown }
  },
  inputs = dependencies(state, node)
) {
  const identity: unknown[] = [
    state.project.nativeBase.id,
    node.id,
    member.agentId,
    member.modelId,
    member.connection?.configVersion,
    node.writeScope,
    inputs,
  ]
  const scope = state.decisions?.findLast((d) => d.kind === 'scope' && d.nodeId === node.id)
  if (scope) identity.push('scope', scope.callId, scope.action)
  const rewind = state.repairs?.findLast((r) => r.rollbackRound && r.nodeIds?.includes(node.id))
  if (rewind) identity.push('rollback', rewind.round)
  if (state.replans?.at(-1)?.rollbackIds?.includes(node.id)) identity.push('restored-plan', state.planVersion)
  if (state.nodeStates?.[node.id]?.repairStage === 'R3_ESCALATED')
    identity.push('recovery', state.planVersion)
  if (state.project.fileOps) identity.push(operationsFor(state, node))
  if (member.connection?.connectionId === 'dsh-direct')
    identity.push(
      member.connection.accountKey,
      state.planVersion,
      ...(state.planning?.mcp ? [state.planning.mcp] : [])
    )
  return sha256(JSON.stringify(identity))
}

// Index only markup identifiers already approved for this integration step, never attribute values or page text.
export function markupIndex(files: Record<string, string>) {
  const summary = []
  for (const [name, source] of Object.entries(files)) {
    if (!/\.html?$/i.test(name) || typeof source !== 'string') continue
    const ids = new Set(),
      classes = new Set()
    for (const [, attr, value] of source.matchAll(/\s(id|class)=["']([\w -]{1,120})["']/gi)) {
      for (const token of value.split(/ +/)) {
        const set = attr.toLowerCase() === 'id' ? ids : classes
        if (token && set.size < 64) set.add(token)
      }
    }
    if (ids.size) summary.push([name, [...ids].join(' '), [...classes].join(' ')])
    if (summary.length === 2) break
  }
  return summary.length ? summary : undefined
}

export function nativePrompt(task: JobRecord, node: StepSpec, feedback?: string, skillNames: string[] = []) {
  const s = task.orchestration
  const inputs = dependencies(s, node)
  const browserOnly =
    !s.project.live &&
    s.project.suite?.cases?.length &&
    s.project.suite.cases.every((c) => c.kind === 'browser')
  const hints =
    browserOnly && !s.project.fileOps ? skillHints(skillNames, s.project, node, inputs) : undefined
  if (sharedWriter(s, node) || s.project.fileOps) {
    const operations = operationsFor(s, node)
    const disputed = restoreOwner(s, node)
      ? []
      : node.writeScope.filter((f) => typeof inputs[f] === 'string' && hasConflictMarkers(inputs[f]))
    return [
      '这是独立项目副本。只编辑 assigned。不得访问副本外路径、修改测试、联网、安装依赖、提交或重置 Git。',
      disputed.length
        ? '你是已授权的冲突裁决者。读取 disputed 文件中 NEKO 标记的各成员候选和末尾 ||||||| 基线。按原需求合并双方有效意图，删除全部冲突标记。不得只保留一方而丢弃另一方的独立修改。'
        : '只完成当前 step。并行成员各自修改独立副本，保留其他代码和换行。作为集成者时请核对上游已合并成果，不要覆盖它。',
      '同一文件可能有多处冲突，也可能有多份共享文件。逐文件核对导入和导出、调用方和无冲突改动，保留换行。只检查本步骤能够独立运行的部分，宿主将构建并复测。完成后简述改动和裁决依据。',
      ...(s.project.projectTests
        ? ['本次已有工程测试由宿主统一执行。不要自行构建、运行命令或更改测试、依赖及配置。']
        : []),
      ...(s.project.fileOps
        ? [
            '只允许执行 operations 内的文件删除或重命名。rename 需要新路径存在、旧路径移除。并行作者照常编辑自己的旧路径，宿主将其改动合入重命名目标。集成者直接使用已物化的新路径。标有 DELETE 的冲突候选代表删除整个文件，按需求选择删除或保留有效实现。其余文件不得移除。',
          ]
        : []),
      JSON.stringify({
        requirement: task.command,
        step: node.goal,
        assigned: node.writeScope,
        operations,
        disputed,
        feedback,
        revision: s.replans?.at(-1)?.feedback,
        acceptance: s.planning?.acceptance,
        references: s.project.references,
        upstreamFiles: Object.keys(inputs),
        memory: s.memory?.notes?.map((n) => n.text),
      }),
    ].join('\n')
  }
  if (
    (browserOnly || s.project.live) &&
    node.writeScope.length &&
    node.writeScope.every((f) => /\.(?:html?|css)$/i.test(f))
  ) {
    return [
      '你负责独立副本中的静态标记。优先依据 anchors 和选择器定位，只用内置工具查看必要片段并批量精确编辑。无需通读未分配的文件或脚本。禁止任何终端命令、联网、安装、提交、访问副本外路径或修改 assigned 之外的文件。宿主负责全部测试，写完直接回复一句摘要。',
      '保留现有结构，在 anchors 所指位置做最小改动。不要重写整页或修改只读样式表。以下为任务与源码数据。',
      JSON.stringify({
        requirement: task.command,
        step: node.goal,
        assigned: node.writeScope,
        feedback,
        revision: s.replans?.at(-1)?.feedback,
        memory: s.memory?.notes?.map((n) => n.text),
        acceptance: s.planning?.acceptance,
        upstreamFiles: Object.keys(inputs),
        hints,
      }),
    ].join('\n')
  }
  if (
    browserOnly &&
    node.duty === 'developer' &&
    !node.dependsOn.length &&
    node.writeScope.every((f) => /\.[cm]?js$/i.test(f))
  ) {
    return [
      '仅实现分配的独立 JS 模块，按 step 接口写入，禁止修改其他文件、联网或安装。浏览器和生成用例由宿主执行，不读取生成测试或尚未生成的下游文件。接口充分时直接写入并检查 JS 语法，验证完简短确认。',
      JSON.stringify({
        requirement: task.command,
        step: node.goal,
        assigned: node.writeScope,
        feedback,
        revision: s.replans?.at(-1)?.feedback,
        memory: s.memory?.notes?.map((n) => n.text),
        references: s.project.references,
      }),
    ].join('\n')
  }
  return [
    '你在 Neko 独立工程副本内执行当前步骤。直接使用本地工具查找、阅读和修改代码。只改 assigned，不得改动验收测试或访问副本之外的路径。',
    s.project.projectTests || s.project.pytest
      ? '工程验收由 Neko 负责。不要安装依赖、联网或自行执行系统命令，只能用本步骤明确提供的测试入口。完成后简述改动。'
      : s.project.live
        ? '真实服务和浏览器由宿主启动和验收。仅做本地静态校验，禁止启动服务、安装依赖。'
        : s.project.suite
          ? '生成测试仅在宿主验收时存在，不能查找或运行生成测试文件。写入后仅校验分配文件语法，完成即简短确认。宿主会执行实际行为验收。'
          : '运行项目已有的相关测试或构建，依据失败输出定位并修复，再复测。不要安装依赖、联网、提交或重置 Git。结束时简述改动、测试结果及未解决问题。不要输出工具 JSON 或文件块。',
    '集中一次检索接口与挂载点，只读相关片段，避免整文件、重复命令和大段日志。合并独立操作。网页场景与视觉由宿主统一复测，静态网页只需本地语法检查。',
    ...(s.project.suite?.cases?.some((c) => c.kind === 'browser')
      ? [
          '小项目请一次批量提取必要的接口、模板与样式信息，避免轮流运行多条命令。尽量一次写完并一次检查。已有 HTML 标识索引时按需补读片段。',
        ]
      : []),
    s.project.projectTests
      ? '宿主对每个工程独立编译和运行内置测试。只用文件工具修改业务源码，保留测试（包括 Rust 内联测试）、清单和锁文件。目标：' +
        JSON.stringify(
          s.project.projectTests.targets.map(({ id, root }: { id: string; root: string }) => ({ id, root }))
        )
      : s.project.pytest
        ? '项目使用 pytest。由宿主准备独立环境。并行开发时其他模块可能尚未生成，只验证当前职责，集成后会由宿主在干净副本里运行所有测试。'
        : '若 Windows 中 node --test 因 spawn EPERM 无法创建子进程，可用 node 文件名.test.mjs 直接运行相同的 node:test 用例。区分环境问题和断言失败，不能跳过失败用例。',
    JSON.stringify({
      requirement: task.command,
      step: node.goal,
      assigned: node.writeScope,
      test: s.project.suite ? undefined : s.project.test,
      acceptance: s.planning?.acceptance,
      cases: s.project.suite?.cases?.map(({ input, expected }: { input: unknown; expected: unknown }) => [
        input,
        expected,
      ]),
      feedback,
      revision: s.replans?.at(-1)?.feedback,
      memory: s.memory?.notes?.map((n) => n.text),
      upstreamFiles: Object.keys(inputs),
      hints,
      htmlFileIdsClasses: node.duty === 'integrator' ? markupIndex(inputs) : undefined,
    }),
  ].join('\n')
}

type NativeUsage = {
  input: number
  output: number
  cached?: number
  cacheRead?: number
  thinking?: number
  reportedTotal?: number
}
type NativeFiles = Record<string, string | null>
export type NativeStepResult = {
  status: string
  reason?: string
  summary?: string
  totals?: NativeUsage
  usage?: NativeUsage
  receipt?: string
  billedMicros?: number
  cliExited?: boolean
  history?: {
    role: string
    content: string
    tool_calls?: import('./drivers/shared/completion.mts').ToolCall[]
    tool_call_id?: string
  }[]
  continueTools?: boolean
  draft?: JobState['workspaces'][string] & { files: Record<string, string> }
  nativeFiles?: NativeFiles
  files?: NativeFiles
  checks?: Awaited<ReturnType<typeof compileMember>>
}

// Retain both the live directory and the private receipt. A lost response must never
// turn into a second provider call. A changed account cannot inherit another session.
export async function runNativeStep({
  home,
  preparation,
  task,
  node,
  call,
  agent,
  request,
  record,
  mcp = undefined,
  pythonExecutable = request.pythonExecutable,
  pythonWheels = request.pythonWheels,
}: NativeStep): Promise<NativeStepResult> {
  const state = task.orchestration,
    receipt = state.project.nativeBase
  const ctx = {
    ...roots(home, task.workspacePath),
    signal: request.signal,
    git: hostTools(task.workspacePath).find('git') ?? null,
  }
  const inputs = dependencies(state, node)
  function resolveRequestAssemblyMarkup() {
    return request.assembly ? '-assembly' : request.markup ? '-markup' : ''
  }
  const key = nativeKey(state, node, call, inputs) + resolveRequestAssemblyMarkup()
  const prior = state.invocations.findLast((c) => c.id !== call.id && c.native?.key === key)
  let w: Awaited<ReturnType<typeof createMemberWorkspace>>,
    started = false,
    result: NativeStepResult | undefined,
    output: ReturnType<typeof nativeConsole> | undefined

  let python: Awaited<ReturnType<typeof preparePython>> | undefined
  try {
    const reopening = request.reopen
    async function applyReopening(reopening: NativeSession) {
      const reopened = (await listMemberWorkspaces(ctx)).find((x) => x.id === reopening.id)
      if (
        !reopened ||
        'error' in reopened ||
        reopened.taskId !== task.id ||
        reopened.memberId !== call.agentId ||
        reopened.baselineId !== receipt.id ||
        reopened.revision !== reopening.revision ||
        reopening.key !== key
      )
        throw Error('Workspace mismatch')
      // Validate the live directory and its registered inode. Never restore
      // the previous snapshot over edits just made by the original CLI.
      await collectChanges({ ...ctx, ...reopened })
      return reopened
    }
    async function applyPrior() {
      if (
        !required(required(prior, 'prior').native, 'prior.native').threadId &&
        required(prior, 'prior').providerCallState !== 'definitely_not_executed'
      )
        fail('NATIVE_SESSION_MISSING', '成员没有返回会话标识，停止自动重放。')
      const old = (await listMemberWorkspaces(ctx)).find(
        (x) => x.id === required(required(prior, 'prior').native, 'prior.native').id
      )
      if (
        !old ||
        'error' in old ||
        old.taskId !== task.id ||
        old.memberId !== call.agentId ||
        old.baselineId !== receipt.id
      )
        fail('WORKSPACE_MISMATCH', '找不到原工作区。')
      w = (await resumeMemberWorkspace({ ...ctx, ...old })).workspace
      return w
    }
    async function prepareNewWorkspace() {
      const options = { ...ctx, receipt, taskId: task.id, memberId: call.agentId }
      w = (await preparation?.claim(options)) ?? (await createMemberWorkspace(options))
      request.signal.throwIfAborted()
      const seed = { ...inputs }
      const restored = restoreOwner(state, node)
      function seedPreviousOutputs() {
        for (const name of node.writeScope) {
          const old = state.outputs?.[node.id]?.files?.[name]
          if (restored && (typeof old === 'string' || old === null)) seed[name] = old
          else if (
            typeof old === 'string' &&
            !Object.hasOwn(inputs, name) &&
            !state.replans?.at(-1)?.changed?.includes(name)
          )
            seed[name] = old
        }
      }
      seedPreviousOutputs()

      for (const [name, data] of Object.entries<string | Buffer>(seed)) {
        const { absolute } = await validateWorkspaceFile(w.root, name)
        if (data === null) {
          if (!state.project.fileOps?.some((o) => o.from === name))
            fail('INVALID_FILE_OPERATION', '未授权的删除')
          await unlink(absolute).catch((e) => {
            if (e.code !== 'ENOENT') throw e
          })
          continue
        }
        await mkdir(path.dirname(absolute), { recursive: true })
        await writeFile(absolute, data)
      }
      return w
    }
    async function openMemberWorkspace() {
      if (reopening) return applyReopening(reopening)
      if (prior) return applyPrior()
      return prepareNewWorkspace()
    }
    w = await openMemberWorkspace()

    function continuationState() {
      const threadId = agent.acpFiles ? undefined : prior?.native?.threadId
      return { threadId, resumed: !!threadId }
    }
    const session: NativeSession = {
      key,
      ...(request.assembly && { assemblyMode: request.incremental ? 'patch' : 'full' }),
      id: w.id,
      revision: w.revision,
      mode: w.mode,
      ...continuationState(),
      accountKey: prior?.native?.accountKey,
      totals: prior?.native?.totals,
    }
    const continued = prior?.native?.completedPrompt && session.resumed && !agent.functionCalling
    const prepare = async () => {
      python ??= await preparePython({
        root: task.workspacePath,
        pythonExecutable,
        pythonWheels,
        signal: ctx.signal,
        plan: state.project.pytest,
      })
      return python
    }
    function resolvePrompt() {
      const markup = request.markup || undefined
      return continued &&
        markup?.delta &&
        prior.status === 'succeeded' &&
        request.prompt === markup.prompt &&
        required(prior.native, 'prior.native').contextHash === markup.contextHash &&
        required(prior.native, 'prior.native').scriptHash === sha256(markup.source)
        ? markup.delta
        : continued && request.assembly && request.incremental && prior.status === 'succeeded'
          ? resumeAssembly(
              request.prompt,
              prior.native,
              state.outputs?.[node.id]?.files?.[node.writeScope[0]] ?? ''
            )
          : continued && !request.markup
            ? continuation(request.prompt, required(prior.native, 'prior.native').completedPrompt)
            : request.prompt
    }
    let prompt = resolvePrompt()
    function acpInstructions() {
      return agent.acpFiles
        ? '\n本轮只可用宿主提供的 read_text_file / write_text_file（Kimi 使用 ReadFile、WriteFile 或 StrReplaceFile）操作授权文件。工作目录为临时视图，宿主仅接收 ACP 文本文件请求。禁止 Shell、目录搜索、网络、委派和自行测试，宿主将执行全部验证。完成后简述修改。'
        : ''
    }
    prompt += acpInstructions()
    // Agy accept-edits cannot grant a command outside its workspace.
    // Keep the provider sandbox and let the host do its Python checks.
    function hostChecks() {
      return !!state.project.pytest && (agent.acpFiles || call.agentId.startsWith('neko:'))
    }
    const hostPythonChecks = hostChecks()
    async function preparePythonChecks() {
      if (state.project.pytest && !agent.functionCalling && !reopening) {
        const environment = await prepare()
        if (!hostPythonChecks) prompt += `\n${await memberPytestCommand(environment, w.root)}`
      }
    }
    await preparePythonChecks()

    const attachments = state.context?.attachments
    const imageKey =
      attachments?.length && request.images?.length === attachments.length
        ? sha256(JSON.stringify(attachments))
        : undefined
    const images =
      continued && imageKey && required(prior.native, 'prior.native').imageKey === imageKey
        ? []
        : request.images
    function recordWorkspaceOpening() {
      if (reopening) Object.assign(session, reopening)
      if (!reopening && !agent.functionCalling && request.prompt)
        request.onPrompt?.(prompt, images?.length ?? 0)
      if (!reopening) record(session, { kind: 'workspace', status: 'completed' })
    }
    recordWorkspaceOpening()

    output = nativeConsole({
      root: w.root,
      structured: !!request.assembly || !!request.markup,
      emit: (row) => request.onTerminal?.(row, w.id),
    })
    function restrictedFiles(): NativeRequest['native']['acpGrant'] {
      if (
        !agent.acpFiles ||
        request.assembly ||
        request.markup ||
        state.project.fileOps ||
        state.planning?.mcp
      )
        return
      return {
        shadowRoot: w.root,
        writeScope: node.writeScope,
        references: acpReferences(state, node),
        byteLimit: byteLimit(state.planning?.batchReview),
        report(operation, file, bytes) {
          output?.tool(operation, true, { file, bytes })
          record(session, { kind: 'tool', tool: operation, file, bytes, status: 'completed' })
        },
      }
    }
    function resolveNative() {
      return {
        output,
        acpGrant: restrictedFiles(),
        ...(hostPythonChecks && { hostPythonChecks }),
        ...(state.project.projectTests && { hostProjectChecks: true }),
        parallelAuthor: state.project.shared?.some(
          (g) => g.writers.includes(node.id) && g.writers.length > 1
        ),
        markupPatch: !!request.markup,
        assembly: request.assembly,
        incremental: request.incremental,
        onUsage:
          node.duty === 'integrator'
            ? (usage: TokenCount) => record(session, { kind: 'tokens', usage })
            : undefined,
        workspacePath: w.root,
        threadId: session.threadId,
        totals: session.totals,
        markupOnly:
          node.writeScope.every((f) => /\.(?:html?|css)$/i.test(f)) &&
          Boolean(state.project.suite?.cases?.every((c) => c.kind === 'browser')),
        interrupted: !!prior?.confirmedStoppedBy,
        onThread(id: string) {
          if (
            typeof id !== 'string' ||
            !/^[\w.-]{1,150}$/.test(id) ||
            (session.threadId && session.threadId !== id)
          )
            fail('SESSION_MISMATCH', '原生会话不一致。')
          session.threadId = id
          record(session, { kind: session.resumed ? 'resume' : 'start', status: 'completed' })
        },
        onEvent: (event: object) => record(session, { ...event }),
      }
    }
    const native = resolveNative()
    started = true
    const previousAccount = prior?.native?.accountKey ?? prior?.connection?.accountKey
    if (previousAccount) session.accountKey = previousAccount
    const api = agent.functionCalling
      ? {
          exchange: fishExchange(state, node, request.prompt, key),
          toolContext: {
            policy: workspacePolicy(await loadBaseline(ctx.store, receipt), w.root),
            buildInputs: [
              ...new Set([
                ...node.writeScope,
                ...Object.keys(inputs).filter((name) => inputs[name] !== null),
                ...state.project.references,
              ]),
            ],
            ...(state.planning?.mcp &&
              agent.agentId === 'dsh' &&
              mcp && {
                toolName: state.planning.mcp.tool,
                invokeMcp: (index: number) =>
                  mcp.callTask(state.planning.mcp, task.id, call.id, ctx.signal, index),
              }),
            ...(state.project.pytest && {
              async pytest() {
                const r = await runPytest(await prepare(), w.root, node.writeScope, ctx.signal)
                return { passed: r.status === 'passed', output: r.detail?.slice(0, 900) }
              },
            }),
            operations: operationsFor(state, node),
            assigned: node.writeScope,
            test: state.project.test,
            testHash: state.project.baseline?.[state.project.test],
          },
        }
      : {}
    if (!agent.runNative) throw Error('Missing native runner')
    const response = await agent.runNative({
      ...request,
      prompt,
      images,
      ...api,
      native,
      previousAccount,
      bindAccount(info: AccountBinding) {
        if (previousAccount && previousAccount !== info.accountKey) return false
        if (!request.bindAccount?.(info)) return false
        session.accountKey = info.accountKey ?? undefined
        return true
      },
    })
    result = response
    function finishProviderSession() {
      if (request.providerSession) Object.assign(session, request.providerSession())
      required(output, 'output').close()
      if (required(result, 'result').status !== 'succeeded') return result
      if (required(result, 'result').totals) session.totals = required(result, 'result').totals
      session.completedPrompt = contractHash(request.prompt)
      session.imageKey = imageKey
    }
    const finishProviderSessionResult = finishProviderSession()
    if (finishProviderSessionResult) return finishProviderSessionResult
    const completed = result

    async function writeAssembly() {
      const [name] = node.writeScope
      const { absolute } = await validateWorkspaceFile(w.root, name)
      let code: string | undefined
      try {
        const response = JSON.parse(
          required(required(result, 'result').summary, 'result.summary')
            .trim()
            .replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi, '')
        )
        function resolveRequestMarkupPatchScript() {
          return request.markup
            ? patchScript(request.markup.source, response.edits)
            : request.incremental
              ? patchScript(required(state.outputs[node.id].files?.[name], 'script'), response.edits)
              : response.code
        }
        code = resolveRequestMarkupPatchScript()
      } catch {}
      if (
        typeof code !== 'string' ||
        !code.trim() ||
        code.includes('\0') ||
        Buffer.byteLength(code) > 256 * 1024
      )
        return { ...completed, status: 'failed', reason: 'INVALID_FILE_BLOCKS', summary: '集成返回格式无效' }
      if (request.markup) {
        if (code === request.markup.source || (await readFile(absolute, 'utf8')) !== request.markup.source)
          return {
            ...completed,
            status: 'failed',
            reason: 'INVALID_FILE_BLOCKS',
            summary: '页面补丁没有变化或基线已变化',
          }
        session.assemblyMode = 'markup'
        session.contextHash = request.markup.contextHash
        session.scriptHash = sha256(code)
      } else {
        session.contextHash = assemblyContext(request.prompt ?? '')?.hash
        session.scriptHash = sha256(code)
      }
      await writeWorkspaceText(w.root, name, code)
      required(result, 'result').summary = 'Neko 已写入成员成果，等待宿主验证。'
      record(session, { kind: 'edit', file: name, status: 'completed' })
    }
    if (request.assembly || request.markup) {
      const writeAssemblyResult = await writeAssembly()
      if (writeAssemblyResult) return writeAssemblyResult
    }
    const saved = await saveCheckpoint({ ...ctx, ...w })
    session.revision = saved.workspace.revision
    session.checkpointId = saved.workspace.checkpointId
    function verifyCheckpointScope() {
      const extra = saved.changes.filter(
        (c) =>
          !node.writeScope.includes(c.path) &&
          !(
            Object.hasOwn(inputs, c.path) &&
            (inputs[c.path] === null ? c.type === 'deleted' : c.after?.sha256 === sha256(inputs[c.path]))
          )
      )
      if (extra.length) {
        session.scopeReview = changeReview(
          extra,
          node.writeScope,
          state.planning?.discovery?.excluded ?? []
        ).slice(0, 128)
        session.outsideCount = extra.length
      }
      record(session, {
        kind: 'checkpoint',
        status: extra.length ? 'failed' : 'completed',
        count: saved.changes.length,
      })
      if (extra.length) return { ...completed, status: 'failed', reason: 'WRITE_OUT_OF_SCOPE' }
    }
    const verifyCheckpointScopeResult = verifyCheckpointScope()
    if (verifyCheckpointScopeResult) return verifyCheckpointScopeResult

    function applyResultContinueTools() {
      const turns = (state.workspaces?.[node.id]?.turns ?? 0) + 1
      // Allow a bounded number of extra edit/check turns for each additional
      // file. The scheduler still reserves calls and cost before every turn.
      const maxTurns = Math.min(24, 12 + 4 * (node.writeScope.length - 1))
      if (turns >= maxTurns) return { ...completed, status: 'failed', reason: 'NATIVE_TOOL_LIMIT' }
      return { ...completed, draft: { turns, files: {} } }
    }
    if (required(result, 'result').continueTools) {
      return applyResultContinueTools()
    }
    async function collectNativeResult() {
      const base = await loadBaseline(ctx.store, receipt, { signal: ctx.signal })
      // The checkpoint may be packed even when an earlier revision was
      // loose. Keep the exact receipt returned by this save, not the latest
      // revision or the mutable worker directory.
      const checkpoint = await baselineManifest(ctx.store, saved.receipt, { signal: ctx.signal })
      const files: NativeFiles = Object.create(null)
      let bytes = 0
      async function readCheckedFile(entry: { size: number; sha256: string } | null, name: string) {
        if (!entry && state.project.fileOps?.some((o) => o.to === name))
          return { ...completed, status: 'failed', reason: 'FILE_OPERATION_INCOMPLETE' }
        bytes += entry?.size ?? 0
        if (
          !entry ||
          required(entry.size, 'entry.size') > singleFileLimit ||
          bytes > byteLimit(state.planning?.batchReview)
        )
          fail('INVALID_SOURCE', '缺少交付文件或文件过大。')
        const data = await baselineBytes(ctx.store, checkpoint, name, ctx.signal)
        if (sha256(data) !== entry.sha256 || data.includes(0) || !Buffer.from(data.toString()).equals(data))
          fail('INVALID_SOURCE', '交付内容不是有效文本。')
        files[name] = data.toString()
      }
      async function readDeliveryFile(name: string) {
        const diff = saved.changes.find((c) => c.path === name)
        const entry = diff ? diff.after : base.files[name]
        const op = operationsFor(state, node).find((o) => o.from === name)
        if (op) {
          const deleted = diff?.type === 'deleted' && base.files[name]
          const decided =
            op.resolver === node.id &&
            state.integration?.some((r: { file: string; manual: unknown }) => r.file === name && r.manual)
          if (deleted && (!decided || inputs[name] === null)) {
            files[name] = null
            return
          }
          function matchesDeletedOpTo() {
            return (
              deleted ||
              required(op, 'op').to ||
              required(op, 'op').owner === node.id ||
              (!hasConflictMarkers(inputs[name]) && !(decided && typeof inputs[name] === 'string'))
            )
          }
          if (matchesDeletedOpTo())
            return { ...completed, status: 'failed', reason: 'FILE_OPERATION_INCOMPLETE' }
        }
        const readCheckedFileResult = await readCheckedFile(entry, name)
        if (readCheckedFileResult) return readCheckedFileResult

        if (
          (sharedWriter(state, node) || state.project.fileOps) &&
          hasConflictMarkers(required(files[name], 'delivery'))
        )
          return { ...completed, status: 'failed', reason: 'MERGE_UNRESOLVED' }
      }
      async function collectDeliverables() {
        for (const name of node.writeScope) {
          const readDeliveryFileResult = await readDeliveryFile(name)
          if (readDeliveryFileResult) return readDeliveryFileResult
        }
      }
      const collectDeliverablesResult = await collectDeliverables()
      if (collectDeliverablesResult) return collectDeliverablesResult

      async function checkPythonBuild() {
        record(session, { kind: 'build', status: 'running' })
        const checks = await compileMember(await prepare(), w.root, node.writeScope, ctx.signal)
        const failed = checks.some((c) => !c.passed)
        record(session, { kind: 'build', status: failed ? 'failed' : 'completed' })
        if (failed) return { ...completed, status: 'failed', reason: 'INVALID_SYNTAX', files, checks }
      }
      if (hostPythonChecks) {
        const checkPythonBuildResult = await checkPythonBuild()
        if (checkPythonBuildResult) return checkPythonBuildResult
      }
      return {
        ...completed,
        summary: required(result, 'result').summary?.trim() || '工作区成果已保存',
        nativeFiles: files,
      }
    }
    return await collectNativeResult()
  } catch (e) {
    if (!started && request.reopen) return { status: 'unknown' }
    if (!started)
      return { status: 'not_started', reason: String(errorInfo(e).code || 'NATIVE_WORKSPACE_FAILED') }
    if (!result) return { status: 'unknown' }
    return { ...result, status: 'failed', reason: String(errorInfo(e).code || 'NATIVE_CHECKPOINT_FAILED') }
  } finally {
    output?.close()
    await python?.dispose().catch(() => {})
  }
}
