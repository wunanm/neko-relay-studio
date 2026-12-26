import type { RuntimeMember } from '../../contracts.mjs'
import { refreshesPool, registration } from './catalog.mjs'
import { cliCapabilities } from './cliContract.mjs'

// Factories are injected by the host. Network requests and project files cannot register code.
import type { Driver, PoolFactory, RuntimeContext } from './shared/driver.mjs'
export type {
  AccountBinding,
  Driver,
  MemberHooks,
  NativeRequest,
  Pool,
  PoolFactory,
  RuntimeContext,
} from './shared/driver.mjs'

export function driverRuntime(context: RuntimeContext, factories: PoolFactory[]) {
  const { localAgents, memberHub } = context
  const pools = factories.map((create) => create(context)).filter((pool) => pool !== undefined)
  const models = pools.flatMap((pool) => pool.members)
  function annotate(agent: RuntimeMember) {
    agent.capabilities = cliCapabilities(agent)
    return agent
  }
  models.forEach(annotate)
  let external: Driver[] = []
  const agents = [...localAgents, ...models]
  const syncAgents = () => agents.splice(0, agents.length, ...localAgents, ...models, ...external)
  let all = [...models]
  async function refresh(force = false, selected = pools) {
    const probes = selected.map((pool) => pool.refresh?.(force, models))
    if (force) await Promise.all(probes)
    else await Promise.allSettled(probes)
  }
  memberHub?.bind({
    list: () => all,
    refreshCats: (force = false) =>
      refresh(
        force,
        pools.filter((pool) => pool.chatOnly)
      ),
    apply({ disabled, custom, options }) {
      for (const driver of all) driver.invalidateTransport?.()
      for (const pool of pools) pool.invalidate?.()
      const configured = pools.flatMap((pool) => pool.configure?.(options) ?? pool.members)
      // A desktop binding replaces the same built-in seat, never a second
      // account behind the same channel key. Removing it restores the host.
      const replacements = new Set(custom.map((agent) => agent.agentId))
      all = [...configured.filter((agent) => !replacements.has(agent.agentId)).map(annotate), ...custom]
      models.splice(0, models.length, ...all.filter((agent) => !disabled.includes(agent.agentId)))
      syncAgents()
    },
  })
  return {
    models,
    agents,
    refresh,
    close: () =>
      Promise.allSettled([
        ...pools.map((pool) => pool.close?.()),
        ...all.map((driver) => driver.closeTransport?.()),
      ]),
    get external() {
      return external
    },
    replace(entries: { agentId: string }[]) {
      external = entries
      syncAgents()
    },
    async refreshMember(id: string) {
      for (const pool of pools)
        if (pool.name && refreshesPool(id, pool.name)) await pool.refresh?.(false, models)
    },
    async prepareSeats(seats: { agentId: string }[]) {
      for (const pool of pools)
        if (pool.name && seats.some((seat) => registration(seat.agentId)?.refreshPool === pool.name))
          await pool.refresh?.(false, models)
    },
    chatAgents() {
      const guests = pools.flatMap((pool) =>
        pool.chatOnly && pool.members.some((member) => models.includes(member)) ? pool.chatOnly() : []
      )
      return guests.length ? [...agents, ...guests] : agents
    },
  }
}
