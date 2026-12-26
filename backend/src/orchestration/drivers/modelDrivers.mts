import type { AgentRun, RuntimeMember } from '../../contracts.mjs'
import type { Registration } from './catalog.mjs'
// A driver describes a trusted agent and binds a selected effort at dispatch.
// Never copy a browser-supplied program, account or model into the request.
export function standardDriver(agent: RuntimeMember, entry: Registration) {
  const model = agent.modelId ?? agent.agentId
  const effort = agent.reasoningEffort ?? entry.effort ?? ''
  return {
    model,
    modelLabel: model,
    effort,
    levels: [...new Set([effort, ...(entry.levels ?? [])])],
    run: (request: AgentRun, level: string | null) => {
      if (!agent.run) throw Error('工友未接入')
      return agent.run({ ...request, reasoningEffort: level || undefined })
    },
  }
}
export function tieredDriver(agent: RuntimeMember, entry: Registration) {
  const base = standardDriver(agent, entry)
  const tier = base.model.match(/-(low|medium|high|xhigh)$/)?.[1]
  const model = tier ? base.model.slice(0, -tier.length - 1) : base.model
  const effort = tier ?? base.effort
  const modelLabel =
    entry.modelAliases?.[model] ??
    model.replace(
      /^claude-(opus|sonnet)-(\d+)-(\d+)$/i,
      (_: unknown, family: string, major: unknown, minor: unknown) =>
        `Claude ${family === 'opus' ? 'Opus' : 'Sonnet'} ${major}.${minor}`
    )
  return { ...base, model, modelLabel, effort, levels: [effort] }
}
