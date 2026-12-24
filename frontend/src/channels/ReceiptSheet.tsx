import { type Activity, type Room, type Receipt, strength, modelName } from './api'
import { Sheet } from './Members'

export function callsInRoom(room: Room | undefined, jobs: Activity[]) {
  return (
    (room?.channel.usage.calls ?? 0) +
    jobs.filter((j) => !room?.receipts.some((r) => r.messageId === j.key)).length
  )
}

export function missingReceipts(room: Room | undefined, jobs: Activity[]) {
  const pending =
    room?.receipts.filter(
      (r) =>
        jobs.some((j) => j.key === r.messageId) &&
        r.phase !== 'released' &&
        (r.input == null || r.output == null)
    ).length ?? 0
  return Math.max(0, (room?.channel.usage.missing ?? 0) - pending)
}

function discrepancy(r: Receipt) {
  if (r.phase === 'released') return ''
  if (r.cached != null && r.input != null && r.cached > r.input)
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
  const entries = room?.receipts.filter((r) => !root || r.relay === root || r.resume === root) ?? []
  const round = root ? room?.messages.find((m) => m.relay?.root === root)?.relay : undefined
  const sum = room?.channel.usage
  const conflicts =
    entries.filter(
      (r) =>
        discrepancy(r) ||
        (r.reportedTotal != null &&
          r.input != null &&
          r.output != null &&
          r.reportedTotal !== r.input + r.output)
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
        缓存读取和推理按客户端原值列示，不重复相加。金额未知不代表免费。
        {round ? '从最近 100 笔中筛出本轮记录。' : '下列为最近 100 笔，正式任务见工作台。'}
      </p>
      {round && entries.filter((r) => r.phase !== 'released').length < round.calls && (
        <strong>部分明细已超出最近 100 笔，合计仍含早期记录。</strong>
      )}
      {!round &&
        jobs
          .filter((j) => !room?.receipts.some((r) => r.messageId === j.key))
          .map((j) => (
            <div className="n-receipt" key={j.key}>
              {name(j.target)} · 正在提交，等待回执
            </div>
          ))}
      {entries.map((r) => {
        const active = jobs.some((j) => j.key === r.messageId)
        const total = r.input == null || r.output == null ? null : r.input + r.output
        return (
          <div className="n-receipt" key={r.messageId}>
            <b>
              {r.resume
                ? '决定后续写 · '
                : r.quick
                  ? '单次低档 · '
                  : r.reviewing
                    ? r.rework
                      ? '独立复查 · '
                      : '独立核对 · '
                    : r.rework
                      ? '原作者修订 · '
                      : r.step
                        ? '产出 ' + r.step + ' · '
                        : ''}
              {name(r.memberId ?? r.agentId)} · {r.driver && r.driver + ' · '}
              {modelName({ model: r.model?.replace(/-(low|medium|high|xhigh)$/, '') ?? '未记录型号' })}{' '}
              {strength(r.effort ?? r.model?.match(/-(low|medium|high|xhigh)$/)?.[1] ?? '')}
            </b>
            <small>
              {new Date(r.at).toLocaleString()} ·{' '}
              {r.phase === 'released'
                ? '已释放'
                : active
                  ? '进行中'
                  : total == null
                    ? '用量待核对'
                    : '输入 ' + r.input + ' + 输出 ' + r.output + ' = ' + total + ' Token'}{' '}
              · {r.billed == null ? '金额未知' : '¥' + r.billed / 1e6}
            </small>
            {r.phase !== 'released' && !active && (
              <small>
                客户端总量 {r.reportedTotal ?? '未提供'} · 缓存读取 {r.cached ?? '未提供'} · 推理{' '}
                {r.thinking ?? '未提供'}（Token）
              </small>
            )}
            {discrepancy(r) && <strong>{discrepancy(r)}</strong>}
            {r.reportedTotal != null && total != null && r.reportedTotal !== total && (
              <strong>客户端总量与输入输出之和不一致，请核对原始账单。</strong>
            )}
            {r.bytes != null && (
              <small>
                {r.preset === 'neko-consult-v1'
                  ? '精简咨询 · '
                  : r.preset === 'neko-vision-v1'
                    ? '精简看图 · '
                    : ''}
                Neko 发送 {r.bytes} 字节 · 历史 {r.history ?? 0} 条，客户端可能补充提示和工具描述。
              </small>
            )}
          </div>
        )
      })}
      {!entries.length && <p>{round ? '该轮明细已超出最近 100 笔。' : '还没有咨询记录'}</p>}
    </Sheet>
  )
}
