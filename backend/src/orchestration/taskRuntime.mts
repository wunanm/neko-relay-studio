import path from 'node:path'
import type { JobRecord, RuntimeMember, StepSpec, StoreHandle } from '../contracts.mjs'
import { required } from '../required.mts'
import { catSeat } from './drivers/antigravity/models.mts'
import { nativeExecution, skillTarget } from './drivers/catalog.mts'
import { bindMember, channelDirectory } from './drivers/channelMembers.mts'
import { createEngine } from './engine.mts'
import { appendTerminal } from './nativeConsole.mts'
import { contextImages } from './projectContext.mts'
import { hash } from './taskDefinition.mts'

export function createTaskRuntime({
  localAgents,
  env,
  schedulingWeights,
  store,
  runtime,
  agents,
  checks,
  get,
  environment,
  mcp,
  pythonExecutable,
  pythonWheels,
  options,
  nativeHome,
  models,
  resources,
  skills,
  dataFile,
  update,
  deliver,
  browser,
  isOnline,
  broadcast,
  historyErrors,
  outputTails,
}: Pick<
  import('./engine/services.mjs').EngineServices,
  | 'env'
  | 'agents'
  | 'checks'
  | 'environment'
  | 'mcp'
  | 'pythonExecutable'
  | 'pythonWheels'
  | 'nativeHome'
  | 'resources'
  | 'update'
  | 'deliver'
  | 'browser'
  | 'isOnline'
> & {
  localAgents: RuntimeMember[]
  schedulingWeights?: object
  store: StoreHandle
  runtime: ReturnType<typeof import('./driverPools.mts').driverRuntime>
  get: (id: string) => JobRecord
  options: import('./engine/services.mjs').EngineServices['fileOptions']
  models: RuntimeMember[]
  skills?: {
    resolve: (
      task: JobRecord,
      target: string,
      active: boolean
    ) => ReturnType<import('./engine/services.mjs').EngineServices['skillsFor']>
  }
  dataFile: string
  broadcast: (name: string, payload: object) => void
  historyErrors: Set<string>
  outputTails: Map<string, Map<string, { text: string }[]>>
}) {
  // The host supplies provenance. A task request cannot opt into the measured pool.
  const injected = new Set(localAgents.map((a) => a.agentId))
  const originFor = (agent: RuntimeMember) =>
    injected.has(agent.agentId) || env.NEKO_SIMULATION === '1' ? 'simulation' : 'measured'
  const withProfiles = (pool: RuntimeMember[]) =>
    pool.map((agent: RuntimeMember) => ({
      ...agent,
      schedulingWeights,
      experienceFor: (node: StepSpec, plan: import('../contracts.mjs').PlanState) =>
        store.experience?.lookup({ ...agent, origin: originFor(agent) }, node, plan),
    }))
  const directoryForChat = () => channelDirectory(runtime.chatAgents())
  // Bound text participants never enter the general planner, project tools or another channel.
  // Suggestions never grant a new API budget or cross the current channel.
  function reviewAlternates(task: JobRecord) {
    const s = task.orchestration
    if (s.mode !== 'custom' || !s.project || s.workflow !== 'independent_review') return []
    const { routes } = directoryForChat()
    const seats =
      task.channelId &&
      required(required(store.channel(task.channelId), 'channel').members, 'value').map(
        (m: { key: string; id: string }) => {
          const profile = routes.get(m.key)?.profile
          return profile?.memberId === m.id ? profile.agentId : undefined
        }
      )
    const used = new Set(s.attempts.map((a) => catSeat(a.agentId)))
    return agents
      .filter(
        (a) =>
          !a.metered &&
          !a.priced &&
          !a.explicit &&
          !used.has(catSeat(a.agentId)) &&
          (!seats || seats.includes(a.agentId)) &&
          a.health?.status === 'available' &&
          a.health.remaining !== 0 &&
          a.capabilities?.tags?.includes('text') &&
          (!a.capabilities.roles || a.capabilities.roles.includes('reviewer'))
      )
      .map((a) => a.agentId)
  }
  function participants(task: import('./engine/services.mjs').ParticipantScope) {
    if (!task?.channelSeats) return agents
    const engineering = !!(task.orchestration.project || task.orchestration.planning)
    const directory = directoryForChat()
    return task.channelSeats.flatMap((m) => {
      const route = directory.routes.get(m.key)
      if (!route || route.profile.memberId !== m.id || route.profile.agentId !== m.agentId) return []
      const a = bindMember(directory, m, false)
      if (engineering) return route.option.canExecute ? [a] : []
      return [{ ...a, runNative: undefined }]
    })
  }
  const engine = createEngine({
    agents,
    participants,
    prepareSeats: runtime.prepareSeats,
    checks,
    read: get,
    readMembers(id) {
      const header = store.readHeader(id)
      return header && !header.partial ? header : get(id)
    },
    env,
    environment,
    mcp,
    pythonExecutable,
    pythonWheels,
    fileOptions: options,
    nativeHome,
    flights: () => store.flights,
    independent: (agent, task, call) =>
      call.origin === 'measured' &&
      models.includes(agent) &&
      !agent.explicit &&
      !!nativeExecution(agent, task, call, resources),
    skillsFor(task: JobRecord, agent: RuntimeMember) {
      const model = skillTarget(agent)
      return model ? skills?.resolve(task, model, true) : undefined
    },
    imagesFor: (task: JobRecord, agent: RuntimeMember) => contextImages(task, agent, path.dirname(dataFile)),
    resources,
    update,
    hash,
    deliver,
    browser,
    isOnline,
    onSummary: (payload) => broadcast('orchestration_summary', payload),
    onTerminal: (payload, archived = false) => {
      if (archived) {
        broadcast('orchestration_terminal', payload)
        return
      }
      const { taskId, invocationId, row } = payload
      // Persist the public record before it can be seen over SSE. A logging
      // failure should surface in the UI but must never replay a paid action.
      try {
        if (store.terminal?.write(payload) === false) return
      } catch {
        historyErrors.add(taskId)
      }
      if (!outputTails.has(taskId)) outputTails.set(taskId, new Map())
      const tails = required(outputTails.get(taskId), 'outputTails')
      if (!tails.has(invocationId)) tails.set(invocationId, [])
      appendTerminal(required(tails.get(invocationId), 'invocation'), row)
      broadcast('orchestration_terminal', payload)
    },
    withProfiles,
    originFor,
    learningStamp: () => store.experience?.stamp(),
    suggestLesson: (task: JobRecord, node: StepSpec, origin: string) =>
      store.experience?.suggest(task, node, origin),
    saveImages: store.saveImages,
    readImage: store.image,
  })

  return { directoryForChat, reviewAlternates, participants, withProfiles, engine }
}
