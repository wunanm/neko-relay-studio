// UI-only spending consent. Each launch still needs its own desktop permit.
// Count the full per-task ceiling, even if a request fails or has no receipt.
export type SpendingConsent = {
  scope: string
  limit: number
  remaining: number
  until: number
  started: number
}
export function spendingConsent(scope: string, limit: number, now = Date.now()): SpendingConsent {
  const end = new Date(now)
  end.setHours(24, 0, 0, 0)
  if (!scope || ![5, 10, 20].includes(limit)) throw Error('会话额度无效')
  return { scope, limit, remaining: limit, until: end.getTime(), started: now }
}
export function reserveConsent(
  grant: SpendingConsent | undefined,
  scope: string,
  cost: number,
  now = Date.now()
) {
  if (
    !grant ||
    grant.scope !== scope ||
    !(grant.started <= now && now < grant.until) ||
    ![0.5, 2, 5, 10, 20].includes(cost) ||
    cost > grant.remaining
  )
    return
  return { ...grant, remaining: grant.remaining - cost }
}
