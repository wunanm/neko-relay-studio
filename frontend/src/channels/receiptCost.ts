import type { Activity, Receipt, Room } from './api'

let money: Intl.NumberFormat | undefined
function yuan(micros: number) {
  money ??= new Intl.NumberFormat('zh-CN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 6,
  })
  return `¥${money.format(micros / 1e6)}`
}
const reference = (micros: number) => `约 ${yuan(micros)}（参考估算，非最终账单）`

export function receiptCost(receipt: Receipt) {
  if (receipt.phase === 'released') return ''
  if (receipt.billed != null) return `已核定 ${yuan(receipt.billed)}`
  if (receipt.phase !== 'usage_recorded') return '账单待核对'
  if (receipt.quota) return '额度消耗'
  return receipt.reference ? reference(receipt.reference.micros) : '金额未核定'
}

// The room only carries the latest 100 receipts. Never present these subtotals
// as the lifetime cost or combine confirmed charges with estimates.
export function recentCost(receipts: Receipt[] = []) {
  let billed = 0,
    confirmed = 0,
    micros = 0,
    estimates = 0,
    quota = 0,
    unknown = 0
  for (const item of receipts) {
    if (item.phase === 'released') continue
    if (item.billed != null) {
      confirmed++
      billed += item.billed
    } else if (item.phase === 'usage_recorded') {
      if (item.quota) quota++
      else if (item.reference) {
        estimates++
        micros += item.reference.micros
      } else unknown++
    }
  }
  const count = confirmed + estimates + quota + unknown
  if (!count) return ''
  return [
    `最近 ${count} 笔用量回执`,
    confirmed && `已核定 ${confirmed} 笔 · ${yuan(billed)}`,
    estimates && `${estimates} 笔${reference(micros)}`,
    quota && `额度消耗 ${quota} 笔`,
    unknown && `金额未核定 ${unknown} 笔`,
  ]
    .filter(Boolean)
    .join('\n')
}

export function hasCall(receipts: Receipt[], key: string) {
  return receipts.some((receipt) => receipt.messageId === key || receipt.explore === key)
}
// Tool calls have separate ledger rows, but one visible job. Completed
// rows remain itemized while the next call is still running.
export function inProgress(receipt: Receipt, jobs: Activity[]) {
  return (
    receipt.phase === 'pending_usage' &&
    jobs.some((job) => job.key === (receipt.explore ?? receipt.messageId))
  )
}

export function callsInRoom(room: Room | undefined, jobs: Activity[]) {
  return (
    (room?.channel.usage.calls ?? 0) + jobs.filter((job) => !hasCall(room?.receipts ?? [], job.key)).length
  )
}
export function missingReceipts(room: Room | undefined, jobs: Activity[]) {
  const pending =
    room?.receipts.filter(
      (receipt) => inProgress(receipt, jobs) && (receipt.input == null || receipt.output == null)
    ).length ?? 0
  return Math.max(0, (room?.channel.usage.missing ?? 0) - pending)
}
