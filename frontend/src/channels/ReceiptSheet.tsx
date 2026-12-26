import { type Activity, type Room, type Receipt, strength } from './api'
import { Sheet } from './Members'
import { tableStage } from './collaboration'
import { receiptCost, hasCall, inProgress, callsInRoom, missingReceipts } from './receiptCost'

function discrepancy(receipt: Receipt) {
  if (receipt.phase === 'released') return ''
  if (receipt.cached != null && receipt.input != null && receipt.cached > receipt.input)
    return '缓存读取大于输入，统计口径待核对。缓存单列，不计入输入与输出之和。'
  return ''
}

export function ReceiptSheet({
  root,
  room,
  jobs,
  close,
  name,
}: {
  root?: string
  room?: Room
  jobs: Activity[]
  close: () => void
  name: (id: string) => string
}) {
  const entries =
    room?.receipts.filter((receipt) => !root || receipt.relay === root || receipt.resume === root) ?? []
  const round = root ? room?.messages.find((message) => message.relay?.root === root)?.relay : undefined
  const sum = room?.channel.usage
  const conflicts =
    entries.filter(
      (receipt) =>
        discrepancy(receipt) ||
        (receipt.reportedTotal != null &&
          receipt.input != null &&
          receipt.output != null &&
          receipt.reportedTotal !== receipt.input + receipt.output)
    ).length ?? 0
  return (
    <Sheet
      title={round?.continuation ? '接力与续写账本' : round ? '本轮咨询账本' : '本会话咨询账本'}
      close={close}
    >
      {round ? (
        <b>
          {round.calls} 次咨询 · 已知输入 + 输出 {round.tokens.toLocaleString()} Token
        </b>
      ) : (
        <b>
          {callsInRoom(room, jobs)} 次咨询 · {jobs.length} 进行中 · 已知输入 + 输出{' '}
          {sum?.tokens.toLocaleString()} Token
        </b>
      )}
      {round?.continuation && <p className="n-hint">已包含答复后续写。等待你决定的时间不计入执行耗时。</p>}
      <p className="n-hint">
        缺少用量回执 {round?.missing ?? missingReceipts(room, jobs)} 笔。
        {conflicts > 0 && <strong>最近记录中有 {conflicts} 笔统计口径待核对。</strong>}
        缓存读取和推理按客户端原值列示，不重复相加。未核定金额不代表免费。
        {round ? '从最近 100 笔中筛出本轮记录。' : '下列为最近 100 笔，正式任务见工作台。'}
      </p>
      {round && entries.filter((receipt) => receipt.phase !== 'released').length < round.calls && (
        <strong>部分明细已超出最近 100 笔，合计仍含早期记录。</strong>
      )}
      {!round &&
        jobs
          .filter((job) => !hasCall(room?.receipts ?? [], job.key))
          .map((job) => (
            <div className="n-receipt" key={job.key}>
              {name(job.target)} · 正在提交，等待回执
            </div>
          ))}
      {entries.map((receipt) => {
        const active = inProgress(receipt, jobs)
        const total = receipt.input == null || receipt.output == null ? null : receipt.input + receipt.output
        return (
          <div className="n-receipt" key={receipt.messageId}>
            <b>
              {receiptPurpose(receipt)}
              {name(receipt.memberId ?? receipt.agentId)} · {receipt.driver && `${receipt.driver} · `}
              {receipt.model ?? '未记录型号'}{' '}
              {strength(receipt.effort ?? receipt.model?.match(/-(low|medium|high|xhigh)$/)?.[1] ?? '')}
            </b>
            <small>
              {new Date(receipt.at).toLocaleString()} ·{' '}
              {receipt.phase === 'released'
                ? '已释放'
                : active
                  ? '进行中'
                  : total == null
                    ? '用量待核对'
                    : `输入 ${receipt.input} + 输出 ${receipt.output} = ${total} Token`}
              {receipt.phase !== 'released' && !active && ` · ${receiptCost(receipt)}`}
            </small>
            {receipt.reference && receipt.billed == null && !active && (
              <small>
                {receipt.reference.label} · {receipt.reference.updatedAt} · 每百万 Token 输入 ¥
                {receipt.reference.input}，输出 ¥{receipt.reference.output}，未计折扣和缓存优惠。
              </small>
            )}
            {receipt.phase !== 'released' && !active && (
              <small>
                客户端总量 {receipt.reportedTotal ?? '未提供'} · 缓存读取 {receipt.cached ?? '未提供'} · 推理{' '}
                {receipt.thinking ?? '未提供'}（Token）
              </small>
            )}
            {discrepancy(receipt) && <strong>{discrepancy(receipt)}</strong>}
            {receipt.reportedTotal != null && total != null && receipt.reportedTotal !== total && (
              <strong>客户端总量与输入输出之和不一致，请核对原始账单。</strong>
            )}
            {receipt.bytes != null && (
              <small>
                Neko 发送 {receipt.bytes} 字节 · 历史 {receipt.history ?? 0}{' '}
                条，客户端可能补充提示和工具描述。
              </small>
            )}
          </div>
        )
      })}
      {!entries.length && <p>{round ? '该轮明细已超出最近 100 笔。' : '还没有咨询记录'}</p>}
    </Sheet>
  )
}

function receiptPurpose(receipt: Receipt) {
  if (receipt.explore) return `项目只读 · 第 ${receipt.step ?? 1} 次 · `
  if (receipt.mode === 'roundtable') return `圆桌 · ${tableStage(receipt.stage)} · `
  if (receipt.resume) return '决定后续写 · '
  if (receipt.quick) return '单次低档 · '
  if (receipt.reviewing) return receipt.rework ? '独立复查 · ' : '独立核对 · '
  if (receipt.rework) return '原作者修订 · '
  return receipt.step ? `产出 ${receipt.step} · ` : ''
}
