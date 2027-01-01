import type {
  FlightProgress,
  JobRecord,
  JobState,
  RecordedCall,
  RuntimeMember,
  SqlStore,
  StepSpec,
  TerminalEntry,
  TurnResult,
} from '../../contracts.mjs'
import { required } from '../../required.mts'
import { triageSchema } from '../decisionRouter.mts'
import { registration } from '../drivers/catalog.mts'
import { isLocalCli } from '../drivers/cliContract.mts'
import { toolStep, usesTools } from '../engineering.mts'
import { discoveryAccess, nativeBuildAccess } from '../exploration.mts'
import { assemblyPrompt, compilePage, integrationMeter } from '../integration.mts'
import type { reproduceReview } from '../isolatedJs.mts'
import { lessonPrompt } from '../lessons.mts'
import { hasMemberConsent } from '../memberConsent.mts'
import { sharedWriter } from '../merge.mts'
import { dependencies, nativeKey, nativePrompt, runNativeStep } from '../native.mts'
import { appendTerminal } from '../nativeConsole.mts'
import { startNativePreparation } from '../nativePreparation.mts'
import { isPlanning, plannerNode, schemaFor } from '../planner.mts'
import { checkCandidate } from '../project.mts'
import { contextText } from '../projectContext.mts'
import { memberTask } from '../readBoundary.mts'
import { recoveryPrompt, recoverySchema } from '../replan.mts'
import { readReview } from '../review.mts'
import { receiptId, reconcile } from '../settlement.mts'
import { leafModulePrompt, markupPacket } from '../staticContext.mts'
import { taskOperations } from '../taskOperations.mts'
import { triagePrompt } from '../tieredPlan.mts'
import { toolExchange } from '../toolExchange.mts'
import { compareImages, comparisonSchema, visualNode } from '../visualComparison.mts'
import { previousFeedback, promptFor } from './promptBuilder.mts'
import type { Services } from './services.mjs'

function copyFlightMetadata(
  p: FlightProgress,
  active: RecordedCall,
  s: JobState,
  node: StepSpec,
  call: RecordedCall
) {
  if (p.account) {
    active.connection.accountKey = p.account.accountKey
    active.quota = p.account.quota
  }
  if (p.requestId) active.requestId = p.requestId
  if (p.lookup) active.receiptSource = registration(call.agentId)?.receiptLookup
  if (p.session) active.native = p.session
  if (p.activity) active.activity = p.activity
  if (p.degraded) s.historyDegraded = true
  if (p.usage) active.integrationBudget = integrationMeter(s, node, call.id, p.usage)
}

export function createTurnExecutor({
  localCliCalls,
  participants,
  lifecycle,
  onSummary,
  update,
  flights,
  onTerminal,
  env,
  hash,
  reserve,
  read,
  mcp,
  imagesFor,
  skillsFor,
  independent,
  nativeHome,
  fileOptions,
  pythonExecutable,
  pythonWheels,
  readImage,
  settle,
}: Services<
  | 'localCliCalls'
  | 'participants'
  | 'lifecycle'
  | 'onSummary'
  | 'update'
  | 'flights'
  | 'onTerminal'
  | 'env'
  | 'hash'
  | 'reserve'
  | 'read'
  | 'mcp'
  | 'imagesFor'
  | 'skillsFor'
  | 'independent'
  | 'nativeHome'
  | 'fileOptions'
  | 'pythonExecutable'
  | 'pythonWheels'
  | 'readImage'
  | 'settle'
>) {
  function invoke(
    task: JobRecord,
    call: RecordedCall,
    controller: AbortController,
    group?: import('./services.mjs').WorkGroup,
    planningPool?: import('../../contracts.mjs').RuntimeMember[],
    pickup = false,
    firstPlan?: import('../desktopLaunch.mts').FirstPlan
  ) {
    const work = invokeOnce(task, call, controller, group, planningPool, pickup, firstPlan)
    if (pickup || !isLocalCli(call) || call.effectivePermissions.exec === 'native') return work
    localCliCalls.set(call.id, { id: task.id, work })
    return work.finally(() => localCliCalls.delete(call.id))
  }

  async function invokeOnce(
    task: JobRecord,
    call: RecordedCall,
    controller: AbortController,
    group: import('./services.mjs').WorkGroup | undefined,
    planningPool: import('../../contracts.mjs').RuntimeMember[] | undefined,
    pickup: boolean,
    firstPlan?: import('../desktopLaunch.mts').FirstPlan
  ) {
    const agents = participants(task)
    const { id } = task
    const agent = agents.find((a: { agentId: string }) => a.agentId === call.agentId)
    const planning = ['planner', 'plan_repair'].includes(call.kind)
    const triage = planning && task.orchestration.decisionTier === 'L1'
    const recovering = planning && !!task.orchestration.recoveryPlan
    const comparing = call.kind === 'visual_review'
    const native = call.kind === 'execution' && call.effectivePermissions.exec === 'native'
    function resolveNode(): StepSpec | undefined {
      return planning
        ? plannerNode
        : comparing
          ? visualNode(task.orchestration)
          : task.orchestration.plan.nodes.find((n) => n.id === call.nodeId)
    }
    const node = required(resolveNode(), '执行步骤')
    const timeoutMs = call.effectivePermissions.maxRuntimeMs
    const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, 2147483647))
    // Only provider-visible summaries belong on the timeline. No candidate code or raw model deltas.
    const terminal: TerminalEntry[] = []
    let publicSummary = '',
      lastPreview = 0,
      finished = false
    const context: { saved: number; skills?: string[]; bytes?: number; images?: number; preset?: string } = {
      saved: 0,
    }
    const onDelta = (event: { type?: string; summaryDelta?: unknown; textDelta?: unknown }) => {
      if (
        finished ||
        lifecycle.closed ||
        controller.signal.aborted ||
        event?.type !== 'reasoning_delta' ||
        typeof event.summaryDelta !== 'string' ||
        publicSummary.length >= 2000
      )
        return
      publicSummary += event.summaryDelta.slice(0, 2000 - publicSummary.length)
      if (Date.now() - lastPreview >= 250) {
        lastPreview = Date.now()
        onSummary?.({ taskId: id, invocationId: call.id, summary: publicSummary })
      }
    }
    let result: TurnResult | undefined
    let operations: Awaited<ReturnType<typeof taskOperations>> | undefined
    let preparation: ReturnType<typeof startNativePreparation>
    try {
      const bindAccount = ({ accountKey, quota }: import('../drivers/runtime.mts').AccountBinding) =>
        !lifecycle.closed &&
        !controller.signal.aborted &&
        (!agent?.acpFiles ||
          (accountKey === call.connection.accountKey && hasMemberConsent(task.orchestration, agent))) &&
        Boolean(
          update(id, 'accountVerified', (current: JobRecord) => {
            const state = current.orchestration
            const active = state.invocations.find((i) => i.id === call.id)
            if ((!isPlanning(state) && state.status !== 'running') || active?.status !== 'running') return
            active.connection.accountKey = accountKey
            active.quota = quota
            return state
          })
        )
      // Capture the provider ID before waiting for the response body. Adapter callbacks are
      // bound to the original invocation, even when another attempt has since been started.
      const onRequestId = (value: string) => {
        if (lifecycle.closed || !receiptId(value)) return
        update(id, 'providerRequest', ({ orchestration: s }: { orchestration: JobState }) => {
          const active = s.invocations.find((c) => c.id === call.id)
          if (active?.status !== 'running' || active.requestId) return
          active.requestId = value
          return s
        })
      }
      const onFinalReceipt = (evidence: object) => {
        if (lifecycle.closed) return
        return update(
          id,
          'providerReceipt',
          ({ orchestration: s }: { orchestration: JobState }, now: string, db: SqlStore) =>
            reconcile(
              s,
              {
                ...(evidence as Omit<Parameters<typeof reconcile>[1], 'invocationId'>),
                invocationId: call.id,
              },
              db,
              now,
              'provider'
            )
        )
      }
      const follow = async () => {
        const result = await required(flights(), 'flights').observe(
          task,
          call,
          controller.signal,
          () => lifecycle.closed,
          (p, rows, rev) => {
            Object.assign(context, p.context)
            if (p.preview && p.preview !== publicSummary) {
              publicSummary = p.preview
              onSummary?.({ taskId: id, invocationId: call.id, summary: publicSummary })
            }
            const change = update(id, 'nativeFlight', ({ orchestration: s }: { orchestration: JobState }) => {
              const active = s.invocations.find((c) => c.id === call.id)
              if (active?.status !== 'running' || active.attemptId !== call.attemptId) return
              if ((active.flightRevision ?? 0) >= rev) return
              active.flightRevision = rev

              copyFlightMetadata(p, active, s, node, call)

              for (const row of rows) {
                active.terminal ??= []
                appendTerminal(active.terminal, row)
              }
              return s
            })
            if (change)
              for (const row of rows) {
                try {
                  onTerminal?.(
                    {
                      taskId: id,
                      invocationId: call.id,
                      nodeId: call.nodeId,
                      agentId: call.agentId,
                      workspaceId: p.session.id,
                      row,
                    },
                    true
                  )
                } catch {}
              }
          }
        )
        return result
      }
      async function runBoundAgent(agent: RuntimeMember) {
        function matchesCallKindExecution() {
          return (
            call.kind === 'execution' &&
            ((task.orchestration.planning?.subtasks &&
              (registration(agent.agentId)?.supportsSubtasks || call.origin === 'simulation') &&
              env.NEKO_SUBTASKS_ENABLED === '1') ||
              (task.orchestration.planning?.mcp?.queries && registration(agent.agentId)?.supportsMcp))
          )
        }
        if (matchesCallKindExecution()) {
          operations = await taskOperations({
            task,
            parent: call,
            agents,
            signal: controller.signal,
            update,
            hash,
            book: reserve,
            read,
            env,
            mcp,
          })
        }
        const queue = flights?.()
        const detached = !triage && !recovering && !operations && queue && independent?.(agent, task, call)
        if (native && !detached && !pickup) {
          preparation = startNativePreparation(nativeHome, task, call, controller.signal, () =>
            lifecycle.closed || finished ? undefined : read(id)
          )
        }
        const usingTools = native && agent.functionCalling
        const images = usingTools || triage ? [] : ((await imagesFor?.(task, agent)) ?? [])
        const { view, step, restricted } = memberTask(task, node)
        const noSkills = comparing || usingTools || triage || recovering || restricted
        const skills = noSkills ? null : await skillsFor?.(task, agent)
        const hasOps = Boolean(task.orchestration.project?.fileOps)
        const compact = native && !hasOps && !sharedWriter(task.orchestration, node)
        const page =
          compact && registration(agent.agentId)?.promptDialect === 'assembly' && node.duty === 'integrator'
            ? compilePage(task.orchestration, node, dependencies(task.orchestration, node), skills?.names)
            : undefined
        if (page)
          page.incremental = !!page.prior && task.orchestration.repairs?.at(-1)?.reason !== 'submission'
        const markup =
          compact &&
          registration(agent.agentId)?.promptDialect === 'markup' &&
          markupPacket(task, node, previousFeedback(task.orchestration, node.id), skills?.names)
        const leaf =
          compact &&
          registration(agent.agentId)?.promptDialect === 'markup' &&
          !skills?.text &&
          leafModulePrompt(task, node, previousFeedback(task.orchestration, node.id))
        const reminder = lessonPrompt(
          task.orchestration.attempts.find((a) => a.id === call.attemptId)?.lesson
        )
        function matchesPrompt() {
          return (
            leaf ||
            (markup
              ? markup.prompt
              : page
                ? assemblyPrompt(task, node, page, previousFeedback(task.orchestration, node.id))
                : native
                  ? nativePrompt(task, node, previousFeedback(task.orchestration, node.id), skills?.names)
                  : promptFor(view, step, agent, context))
          )
        }
        function requestPrompt() {
          if (recovering) return recoveryPrompt(view)
          if (triage) return triagePrompt(view)
          // Native steps use their own prompt builders. Give them the same bounded,
          // non-authoritative conversation references as file-block workers.
          const references =
            native && task.orchestration.context?.conversation
              ? contextText(task.orchestration, node, context)
              : ''
          return (skills?.text || '') + reminder + matchesPrompt() + references
        }
        const prompt = requestPrompt()
        if (skills?.names.length) context.skills = skills.names
        function serializedInput() {
          return usingTools
            ? JSON.stringify(
                toolExchange(
                  task.orchestration,
                  node,
                  prompt,
                  nativeKey(task.orchestration, node, call),
                  call.id
                )
              )
            : prompt
        }
        context.bytes = Buffer.byteLength(serializedInput())
        const run = async (files: string[]): Promise<TurnResult> => {
          if (controller.signal.aborted) return { status: 'not_started', reason: 'EXECUTION_INTERRUPTED' }
          context.images = files.length
          function buildRequest() {
            return {
              ...call,
              ...(triage && { reasoningEffort: 'low', maxOutputTokens: 512 }),
              orchestrationMcp: operations?.credentials,
              markup,
              assembly: !!page || !!leaf,
              incremental: !!page?.incremental,
              images: files,
              invocationId: call.id,
              prompt,
              onRequestId,
              onFinalReceipt,
              onDelta,
              timeoutMs,
              signal: controller.signal,
              bindAccount,
              onTerminal(row: TerminalEntry, workspaceId: string) {
                if (finished || lifecycle.closed || controller.signal.aborted) return
                appendTerminal(terminal, row)
                // Live telemetry must not turn a successful command into a failed execution.
                try {
                  onTerminal?.({
                    taskId: id,
                    invocationId: call.id,
                    nodeId: call.nodeId,
                    agentId: call.agentId,
                    workspaceId,
                    row,
                  })
                } catch {}
              },
              onPrompt(actual: string, images: number) {
                context.images = images
                const bytes = Buffer.byteLength(actual)
                context.saved =
                  (context.saved ?? 0) + Math.max(0, required(context.bytes, 'context.bytes') - bytes)
                context.bytes = bytes
              },
              outputSchema: recovering
                ? recoverySchema
                : triage
                  ? triageSchema
                  : planning
                    ? schemaFor(task.orchestration)
                    : comparing
                      ? comparisonSchema(task.orchestration)
                      : undefined,
            }
          }
          const request = buildRequest()
          const preset = agent.contextPresetFor?.(request)
          if (preset) context.preset = preset
          if (detached && queue) {
            const { prompt, images, markup, assembly, incremental, outputSchema } = request
            queue.launch(task, call, {
              home: nativeHome,
              context,
              effort: agent.reasoningEffort,
              input: {
                prompt,
                images,
                markup,
                assembly,
                incremental,
                outputSchema,
                ...(task.orchestration.project?.pytest && { pythonExecutable, pythonWheels }),
              },
            })
            return follow()
          }
          if (!native) return runReadOnly()
          async function runReadOnly() {
            if (!agent.run) throw Error('AGENT_NOT_REGISTERED')
            // A driver may not acknowledge cancellation. Once dispatch is possible,
            // a timeout without a receipt is unknown and cannot trigger automatic replay.
            const pending = agent.run(request)
            const response = triage ? await boundedTriage(pending, controller.signal) : await pending
            if (!('status' in response) || typeof response.status !== 'string')
              throw Error('AGENT_INVALID_RESULT')
            return response as TurnResult
          }
          return runNativeStep({
            home: nativeHome,
            preparation,
            pythonExecutable,
            pythonWheels,
            task,
            node,
            agent,
            call,
            request,
            mcp: operations
              ? {
                  callTask: (
                    binding: Parameters<NonNullable<typeof operations>['invokeTool']>[0],
                    _task: unknown,
                    _call: unknown,
                    _signal: unknown,
                    index: number
                  ) => required(operations, 'operations').invokeTool(binding, index),
                }
              : mcp,
            record(
              session: NonNullable<RecordedCall['native']>,
              event: { kind?: string; usage?: RecordedCall['usage'] }
            ) {
              if (lifecycle.closed || finished || controller.signal.aborted)
                throw Error('Native turn stopped')
              const saved = update(
                id,
                'nativeActivity',
                ({ orchestration: s }: { orchestration: JobState }, now: string) => {
                  const active = s.invocations.find((c) => c.id === call.id)
                  if (active?.status !== 'running') return
                  active.native = { ...session }
                  if (terminal.length) active.terminal = terminal.slice()
                  if (event.kind === 'tokens') {
                    active.integrationBudget = integrationMeter(s, node, call.id, event.usage)
                    return s
                  }
                  active.activity = [...(active.activity ?? []).slice(-49), { ...event, at: now }]
                  return s
                }
              )
              if (!saved) throw Error('Native invocation inactive')
            },
          })
        }
        result = comparing ? await compareImages(task, images, readImage, run) : await run(images)
      }
      if (pickup) result = await follow()
      else if (!agent || agent.modelId !== call.modelId || !hasMemberConsent(task.orchestration, agent))
        result = { status: 'not_started', reason: 'CONNECTION_CHANGED' }
      else {
        await runBoundAgent(agent)
      }
      async function handleSucceeded(result: TurnResult) {
        if (!native && !call.retryReason && usesTools(task.orchestration, node))
          result = await toolStep(
            task.orchestration,
            node,
            result,
            controller.signal,
            discoveryAccess(nativeHome, task.orchestration, controller.signal)
          )
        // Only persist turns whose edits already have a private checkpoint. A
        // tool turn also owns its complete request/result pairs for the next call.
        if (
          native &&
          (result.nativeFiles || (result.draft && result.continueTools && result.history)) &&
          !lifecycle.closed &&
          !controller.signal.aborted
        ) {
          update(id, 'nativeReceipt', ({ orchestration: s }: { orchestration: JobState }) => {
            const active = s.invocations.find((c) => c.id === call.id)
            if (active?.status !== 'running' || !active.native?.checkpointId) return
            const data = {
              callId: active.id,
              attemptId: active.attemptId,
              planHash: s.planHash,
              checkpointId: active.native.checkpointId,
              result,
              ...(context.bytes && {
                promptBytes: context.bytes,
                contextBytesSaved: context.saved,
                ...(context.preset && { contextPreset: context.preset }),
              }),
            }
            s.localReceipts ??= {}
            s.localReceipts[active.id] = { data, digest: hash(data) }
            return s
          })
        }
        if (result.status === 'succeeded' && !result.draft) {
          result = await checkCandidate(
            node,
            result,
            native ? result.nativeFiles : undefined,
            task,
            controller.signal,
            pythonExecutable,
            { ...fileOptions, local: nativeBuildAccess(nativeHome, task.orchestration, controller.signal) }
          )
        }
        return result
      }
      if (
        !controller.signal.aborted &&
        result?.status === 'succeeded' &&
        task.orchestration.project &&
        node.writeScope.length
      ) {
        result = await handleSucceeded(result)
      }
    } catch {
      function resolveResultPickupAgent() {
        return !result && (pickup || agent?.connection || triage)
          ? { status: 'unknown' }
          : { status: 'failed', reason: 'AGENT_FAILED', usage: result?.usage }
      }
      result = resolveResultPickupAgent()
    } finally {
      await preparation?.dispose().catch(() => {})
      await operations?.close()
      finished = true
      clearTimeout(timer)
    }
    if (lifecycle.closed && !localCliCalls.get(call.id)?.cancelling) return
    if (
      controller.signal.aborted &&
      !triage &&
      !pickup &&
      !agent?.connection &&
      result?.status !== 'not_started'
    )
      result = { ...result, status: 'failed', reason: 'EXECUTION_ABORTED' }
    let reviewProbe: Awaited<ReturnType<typeof reproduceReview>>
    if (
      call.kind === 'review' &&
      !call.structuredReview &&
      result?.status === 'succeeded' &&
      task.orchestration.testResult?.status === 'passed' &&
      typeof result.summary === 'string'
    ) {
      const objection = readReview(result.summary, '', undefined, false).reason
      if (objection)
        reviewProbe = await (await import('../isolatedJs.mts')).reproduceReview(
          task.orchestration.documents,
          objection,
          task.command,
          controller.signal
        )
      if (lifecycle.closed) return
    }
    // Keep filesystem I/O outside the write lock. If cancellation or another
    // command wins during preparation, settle the receipt on the live state
    // without carrying the original launch capability across the change.
    let prepared: { version: string; state: JobState } | undefined
    if (planning && firstPlan && result?.status === 'succeeded' && !controller.signal.aborted) {
      const draft = read(id)
      const next = settle(draft, new Date().toISOString(), call.id, result, planningPool)
      if (next?.status === 'awaiting_approval') {
        prepared = { version: draft.updatedAt, state: next }
        await firstPlan.prepare({ ...draft, orchestration: next })
        if (lifecycle.closed) return
      }
    }
    const current = update(id, 'result', (current: JobRecord, now: string, db: SqlStore) => {
      const state =
        prepared && firstPlan && prepared.version === current.updatedAt && !controller.signal.aborted
          ? firstPlan.approve({ ...current, orchestration: prepared.state }, now, db)
          : settle(current, now, call.id, required(result, 'result'), planningPool, reviewProbe)
      const settled = state?.invocations.find((c: { id: string }) => c.id === call.id)
      if (
        state &&
        settled &&
        node.duty === 'integrator' &&
        settled.providerCallState !== 'definitely_not_executed'
      )
        settled.integrationBudget = integrationMeter(state, node, call.id, settled.usage)
      if (settled && terminal.length) settled.terminal = terminal
      if (settled && publicSummary) settled.publicSummary = publicSummary
      if (settled && context.bytes && settled.providerCallState !== 'definitely_not_executed') {
        if (context.preset) settled.contextPreset = context.preset
        if (context.skills) settled.skills = context.skills
        if (context.images) settled.imageCount = context.images
        settled.promptBytes = context.bytes
        settled.contextBytesSaved = context.saved
      }
      return state
    })
    if (planning) return current?.orchestration
    function applyNodeCompetitionPolicy() {
      for (const [other, sibling] of group ?? []) if (other !== call.id) sibling.abort()
    }
    if (node.competition?.policy === 'first_success' && current?.orchestration.firstCandidate === node.id) {
      applyNodeCompetitionPolicy()
    }
    return current?.orchestration
  }

  return invoke
}

export async function boundedTriage<T>(work: Promise<T> | T, signal: AbortSignal) {
  const stop = Promise.withResolvers<{ status: 'unknown' }>()
  const abort = () => stop.resolve({ status: 'unknown' })
  if (signal.aborted) abort()
  else signal.addEventListener('abort', abort, { once: true })
  try {
    return await Promise.race([work, stop.promise])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}
