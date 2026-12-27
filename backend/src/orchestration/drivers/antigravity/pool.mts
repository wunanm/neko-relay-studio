import { acpTransport } from '../shared/acpTransport.mts'
import type { RuntimeContext } from '../shared/driver.mjs'
import { detectAntigravity } from './acp.mts'
import { createCatTeam } from './agent.mts'
export function cloudPool({ env }: RuntimeContext) {
  if (env.NEKO_AGY_ENABLED !== '1') return
  const acp = acpTransport({
    source: 'native',
    discover: detectAntigravity,
    timeoutMs: 20000,
    initializeTimeoutMs: 20000,
    enabled: env.NEKO_NATIVE_ACP !== '0' && env.NEKO_AGY_ACP !== '0',
  })
  const team = createCatTeam({ acp, account: env.NEKO_AGY_ACCOUNT_KEY })
  return {
    name: 'cats',
    close: team.close,
    invalidate: team.invalidate,
    members: team.members,
    refresh: team.refresh,
    chatOnly: () => team.claude,
  }
}
