import { createHash } from 'node:crypto'
import type { SqlStore } from '../../../contracts.mjs'
import { bindBailian } from './cli.mjs'
import { bailianModel as modelId, rates } from './pricing.mjs'

export { rates }

export async function bailianResources(env: NodeJS.ProcessEnv) {
  const client = await bindBailian(env, modelId)
  if (!client) return
  const account = {
    providerId: 'bailian',
    connectionId: 'dsh-direct',
    accountKey: client.accountKey,
    configVersion: createHash('sha256')
      .update(modelId + rates.source)
      .digest('hex'),
  }
  return {
    accounts: [account],
    allowedKinds: ['unknown_quota'],
    direct: { modelId, invoke: client.invoke, builtin: true },
    verifyGrant(
      _db: unknown,
      scope: {
        connection: { connectionId?: string; accountKey?: string | null; configVersion?: string | number }
        providerId: string
        resourceKeys: string[]
      },
      kind: string,
      _capId: unknown,
      budgets: { maxCost?: { currency: string; amount: number } }
    ) {
      const c = scope.connection
      const authorized =
        kind === 'unknown_quota' &&
        scope.providerId === account.providerId &&
        c.accountKey === account.accountKey &&
        c.configVersion === account.configVersion &&
        c.connectionId === account.connectionId &&
        scope.resourceKeys.length === 1 &&
        scope.resourceKeys[0] === modelId &&
        budgets.maxCost?.currency === 'CNY' &&
        budgets.maxCost.amount > 0
      return { authorized }
    },
    releaseUnused(db: SqlStore, taskId: string, grantId: string) {
      // An active invocation owns its reservation through settlement.
      return !db
        .prepare("SELECT 1 FROM core_ledger WHERE task_id=? AND grant_id=? AND phase='held'")
        .get(taskId, grantId)
    },
  }
}
