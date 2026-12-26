import { core, type Task } from '../../services/core'
import { paths } from './fileScope'
import type { TaskPlan } from './useTaskPlan'
export function createSubmission(plan: TaskPlan) {
  const { channelId, channelRevision } = plan.input
  const {
    textOnly,
    smart,
    preference,
    setPreference,
    project,
    strategy,
    files,
    setFiles,
    discover,
    exclude,
    excludePaths,
    setChanges,
    second,
    setSecond,
    refs,
    setRefs,
    testFile,
    setTestFile,
    setAcceptance,
    setAutoWrite,
    setEngineering,
    engineering,
    setNative,
    exploring,
    native,
    batchReview,
    invalidBatch,
    fileOps,
    directoryOps,
    memory,
    context,
    runtime,
    projectTests,
    projectOptions,
    scope,
    hasTest,
    generateTests,
    visual,
    adapterProblem,
    automation,
    first,
    split,
    dual,
  } = plan.projectPlan
  const {
    rework,
    setRework,
    integrationLimit,
    cost,
    request,
    primary,
    secondary,
    team,
    external,
    permitted,
    confirm,
    binding,
    hasFish,
    mcp,
    subtasks,
    warning,
    direct,
    launch,
  } = plan.membership
  const { ready } = plan
  async function create(
    title: string,
    workspacePath: string,
    command: string,
    attachments?: { files: string[]; images: string[]; libraryIds: string[] }
  ) {
    if (!primary || !ready) throw Error(warning || '请检查团队和授权设置')
    const author = primary.agentId
    const critic = secondary?.agentId
    const resolveRounds = () => ((project ? strategy === 'review_loop' : dual && rework) ? 2 : 1)
    const rounds = resolveRounds()
    const members = dual ? [author, critic] : [author]
    const resolveInitialCalls = () =>
      smart ? 6 : project && strategy === 'hybrid' ? 3 : members.length * rounds
    const initialCalls = resolveInitialCalls()
    const resolveMaxCalls = () =>
      smart
        ? team.maxCalls
        : automation
          ? members.length + Number(strategy === 'hybrid') + members.length * automation.maxReworks
          : initialCalls
    const maxCalls = resolveMaxCalls()
    if (
      exploring &&
      (attachments?.images.length || attachments?.files.length || attachments?.libraryIds.length)
    )
      throw Error('请先移除手动附件，或返回精准范围。')
    if (mcp.problem) throw Error(mcp.problem)
    if (invalidBatch) throw Error('请核对分批审阅设置。')
    if (adapterProblem) throw Error(adapterProblem)
    const resolveAutomation = () =>
      textOnly ? undefined : exploring ? { maxReworks: 2, autoDeliver: false } : automation
    const buildTaskContext = () =>
      !textOnly &&
      attachments &&
      (context.snippets.length ||
        attachments.files.length ||
        attachments.images.length ||
        attachments.libraryIds.length)
        ? { context: { ...attachments, snippets: context.snippets } }
        : {}
    const resolveProjectMode = () =>
      project
        ? {
            mode: 'custom',
            project: {
              strategy,
              members,
              files: paths(files),
              secondFiles: split ? paths(second) : [],
              references: paths(refs),
              test: testFile.trim(),
              racePolicy: first ? 'first_success' : 'all_then_select',
            },
          }
        : dual
          ? {
              mode: 'custom',
              collaboration: { author, reviewer: critic, maxReworks: rounds - 1 },
              selection: { candidates: [author, critic] },
            }
          : { mode: 'single', singleAgent: author }
    const resolvePlanning = () =>
      textOnly
        ? {
            textOnly: true,
            files: [],
            references: [],
            test: '',
            proposeFiles: false,
            generateTests: false,
          }
        : exploring
          ? {
              engineering: true,
              batchReview,
              files: [],
              references: [],
              test: '',
              proposeFiles: true,
              generateTests: true,
              exploration: { exclude: paths(exclude) },
            }
          : {
              ...projectOptions,
              ...(visual && { visual: true }),
              ...(engineering && { engineering: true }),
              ...(native && { native: true, batchReview }),
              ...(mcp.value && { mcp: mcp.value }),
              ...(runtime.live && { live: runtime.choice }),
              ...(fileOps.length && { fileOps }),
              ...(directoryOps.length && { directoryOps }),
              files: scope,
              references: paths(refs),
              test: hasTest ? testFile.trim() : '',
              proposeFiles: !projectTests,
              generateTests,
            }
    const buildTaskRequest = () => ({
      ...(channelId && { channelId, channelRevision }),
      title: title || command.split('\n')[0].slice(0, 54),
      command,
      workspacePath,
      ...(memory.selection && { memory: memory.selection }),
      ...(smart
        ? {
            mode: 'smart',
            preference,
            team: team.settings,
            selection: { candidates: team.pool },
            ...buildTaskContext(),
            planning: {
              ...(subtasks && { subtasks }),
              ...resolvePlanning(),
            },
          }
        : resolveProjectMode()),
      approvalPolicy: { plan: direct ? 'auto' : 'required', merge: 'required' },
      automation: resolveAutomation(),
      budgets: {
        maxCalls,
        ...(native && integrationLimit && { maxIntegrationTokens: Number(integrationLimit) }),
        maxWallMs: smart && engineering ? 1800000 : 600000,
        maxCost: hasFish ? { amount: Number(cost), currency: 'CNY' } : undefined,
      },
      unknownResources: hasFish ? { grantsAllowed: true, allowedKinds: ['unknown_quota'] } : undefined,
    })
    const body = buildTaskRequest()
    const signature = JSON.stringify([launch, body])
    if (request.current?.signature !== signature) request.current = { signature, key: crypto.randomUUID() }
    const requestKey = request.current.key
    const applyExternal = async () => {
      if (permitted !== binding || !window.desktopAPI?.members) throw Error('请确认本次外部成员授权')
      await window.desktopAPI.members({
        action: 'permit',
        task: { ...body, idempotencyKey: requestKey },
      })
    }
    if (external.length) {
      await applyExternal()
    }
    async function launchDesktop() {
      if (!window.desktopAPI?.project) throw Error('桌面连接已断开，请重新打开任务。')
      return (await window.desktopAPI.project({
        action: 'launch',
        body: { ...body, idempotencyKey: requestKey },
      })) as { task: Task }
    }
    const { task } = launch ? await launchDesktop() : await core.post('', body, requestKey)
    request.current = undefined
    confirm('')
    setRework(false)
    setAcceptance('manual')
    setAutoWrite(false)
    discover(false)
    excludePaths('')
    setEngineering(true)
    setNative(false)
    setPreference('balanced')
    setChanges('')
    setFiles('')
    setSecond('')
    setTestFile('')
    setRefs('')
    return task
  }
  return create
}
