import { mkdir, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { TokenCount } from '../contracts.mjs'
import { errorInfo } from '../errorInfo.mts'
import { validateWorkspaceFile } from '../handoffBuilder.mts'
import { required } from '../required.mts'
import { requestedHold } from './candidateFailure.mts'
import { registration } from './drivers/catalog.mts'
import type { AccountBinding, NativeRequest } from './drivers/runtime.mts'
import { nativeBuildAccess } from './exploration.mts'
import { operationsFor } from './fileOps.mts'
import { hostTools } from './hostTools.mts'
import { hasConflictMarkers, sharedWriter } from './merge.mts'
import { writeAssembly } from './nativeAssembly.mts'
import { nativeConsole } from './nativeConsole.mts'
import { continuation, contractHash } from './nativeContext.mts'
import { acpReferences } from './nativePrompt.mts'
import {
  dependencies,
  type NativeFiles,
  type NativeSession,
  type NativeStep,
  type NativeStepResult,
  nativeKey,
  restoreOwner,
} from './nativeSession.mts'
import { checkpointAllowed, roots } from './nativeVerify.mts'
import { compileMember, memberPytestCommand, runPytest } from './pytest.mts'
import { preparePython } from './pythonEnv.mts'
import { byteLimit, singleFileLimit } from './reviewBatches.mts'
import { resumeAssembly } from './staticContext.mts'
import { toolExchange } from './toolExchange.mts'
import { baselineBytes, baselineManifest, loadBaseline } from './workspace/baseline.mts'
import {
  collectChanges,
  listMemberWorkspaces,
  resumeMemberWorkspace,
  saveCheckpoint,
} from './workspace/checkpoint.mts'
import { sha256 } from './workspace/manifest.mts'
import { createMemberWorkspace, workspacePolicy } from './workspace/materialize.mts'
import { fail } from './workspace/policy.mts'

export { acpReferences, markupIndex, nativePrompt } from './nativePrompt.mts'
export { dependencies, type NativeStepResult, nativeKey } from './nativeSession.mts'
export { authorizeNative, verifyNativeProject } from './nativeVerify.mts'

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
          exchange: toolExchange(state, node, request.prompt, key, call.id),
          toolContext: {
            local: nativeBuildAccess(home, state, ctx.signal),
            policy: workspacePolicy(await loadBaseline(ctx.store, receipt), w.root),
            buildInputs: [
              ...new Set([
                ...node.writeScope,
                ...Object.keys(inputs).filter((name) => inputs[name] !== null),
                ...state.project.references,
              ]),
            ],
            ...(state.planning?.mcp &&
              registration(agent.agentId)?.supportsMcp &&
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

    if (request.assembly || request.markup) {
      const writeAssemblyResult = await writeAssembly(
        { request, node, task, record },
        w.root,
        session,
        completed
      )
      if (writeAssemblyResult) return writeAssemblyResult
    }
    const saved = await saveCheckpoint({ ...ctx, ...w })
    session.revision = saved.workspace.revision
    session.checkpointId = saved.workspace.checkpointId
    if (!checkpointAllowed(saved, node, inputs, session, state.planning?.discovery?.excluded ?? [], record))
      return { ...completed, status: 'failed', reason: 'WRITE_OUT_OF_SCOPE' }
    // Preserve the receipt without requiring the worker to create a new file
    // or complete a rename just to request a hold.
    if (requestedHold(state, node.writeScope, completed)) return { ...completed, nativeFiles: {} }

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
