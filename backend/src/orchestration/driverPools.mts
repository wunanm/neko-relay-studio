import type { RuntimeMember } from '../contracts.mjs'
import { required } from '../required.mts'
import { cloudPool } from './drivers/antigravity/pool.mts'
import { codexPool } from './drivers/codex/pool.mts'
import { kimiCliAgents } from './drivers/kimi/acp.mts'
import { driverRuntime as composeRuntime, type PoolFactory, type RuntimeContext } from './drivers/runtime.mts'
import { externalCliAgents } from './externalCli.mts'
import { textAgents } from './textAgents.mts'

function textPool({ env, resources }: RuntimeContext) {
  return { members: textAgents(env, resources?.accounts, resources?.direct) }
}
function cliPool({ env }: RuntimeContext) {
  const members: RuntimeMember[] = [...externalCliAgents(env), ...kimiCliAgents(env)].filter(
    (agent) => agent !== undefined
  )
  return {
    members,
    refresh(force: boolean, active: RuntimeMember[]) {
      const requests = active
        .filter(
          (agent) =>
            (members.includes(agent) || agent.desktopCli) &&
            (force || required(agent.health, 'agent.health').status === 'checking')
        )
        .map((agent) => agent.preparePlanning?.(true))
      return force ? Promise.all(requests) : Promise.allSettled(requests)
    },
  }
}
const builtinPools: PoolFactory[] = [textPool, codexPool, cloudPool, cliPool]

export function driverRuntime(context: RuntimeContext) {
  return composeRuntime(context, builtinPools)
}
