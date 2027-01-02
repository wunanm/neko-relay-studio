import { ReceiptText } from 'lucide-react'
import { createContext, useContext, useState } from 'react'
import { taskCharge } from '../../../packages/protocol/index.mts'
import { type Entry, nameOf, type Task } from '../services/core'
import { ensureValue } from '../viewValues'
import { MetricBar, RecordFilter } from './BoardMetrics'

type Props = { task: Task; entries: Entry[]; disabled: boolean; reconcile: (body: object) => void }
const Ledger = createContext<Props | null>(null)
const money = (n: number) => `¥${n.toFixed(6).replace(/0{1,4}$/, '')}`

import { pending, usage } from './usageStatus'

const phases: Record<string, string> = {
  held: '已预留',
  started: '调用中',
  pending_usage: '待核对用量',
  pending_bill: '待核对实扣',
  unresolved: '超期未核实',
  released: '已释放',
  usage_recorded: '已记录用量',
  reconciled: '已核对',
}
const kinds: Record<string, string> = {
  planner: '规划',
  plan_repair: '修正计划',
  review: '审查',
  execution: '执行',
}

function ReceiptForm({ entry: e, priced, uncertain }: { entry: Entry; priced: boolean; uncertain: boolean }) {
  const { disabled, reconcile } = ensureValue(useContext(Ledger), 'Ledger')
  const [empty, setEmpty] = useState(false)
  const [input, setInput] = useState('')
  const [output, setOutput] = useState('')
  const [amount, setAmount] = useState('')
  const [reference, setReference] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const tokens = input !== '' && output !== ''
  const adjustment =
    !empty &&
    ((tokens &&
      e.inputTokens != null &&
      (Number(input) !== e.inputTokens || Number(output) !== e.outputTokens)) ||
      (!!amount && e.billedCny != null && Number(amount) !== e.billedCny))
  const ready = empty || ((tokens || !!amount) && !!input === !!output)
  return (
    <form
      className="receipt-form"
      onChange={(event) => {
        if ((event.target as HTMLInputElement).type !== 'checkbox') setConfirmed(false)
      }}
      onSubmit={(event) => {
        event.preventDefault()
        if (!confirmed || !ready || disabled) return
        reconcile({
          invocationId: e.invocationId,
          reference: reference.trim(),
          confirmed,
          adjustment,
          outcome: empty ? 'not_executed' : 'executed',
          ...(!empty && tokens && { usage: { input: Number(input), output: Number(output) } }),
          ...(!empty && amount && { billedCny: amount }),
        })
      }}
    >
      <p>请按该次调用的明细填写。账单只有日汇总时，保留待核对状态。</p>
      <label>
        逐笔凭据编号
        <input
          value={reference}
          onChange={(ev) => setReference(ev.target.value)}
          required
          maxLength={160}
          placeholder="请求号或账单明细编号"
          autoComplete="off"
        />
      </label>
      {uncertain && (
        <label className="core-option">
          <input
            type="checkbox"
            checked={empty}
            onChange={(ev) => {
              setEmpty(ev.target.checked)
              setConfirmed(false)
            }}
          />
          供应商已确认未执行且无消耗
        </label>
      )}
      {!empty && (
        <>
          <div className="receipt-inputs">
            <label>
              输入 Token
              <input
                type="number"
                min="0"
                step="1"
                placeholder={String(e.inputTokens ?? '未知')}
                value={input}
                onChange={(ev) => setInput(ev.target.value)}
              />
            </label>
            <label>
              输出 Token
              <input
                type="number"
                min="0"
                step="1"
                placeholder={String(e.outputTokens ?? '未知')}
                value={output}
                onChange={(ev) => setOutput(ev.target.value)}
              />
            </label>
          </div>
          {priced && (
            <label>
              实际费用（元）
              <input
                type="number"
                min="0"
                step="0.000001"
                placeholder="未知可留空"
                value={amount}
                onChange={(ev) => setAmount(ev.target.value)}
              />
            </label>
          )}
        </>
      )}
      {adjustment && <p role="alert">本次将更正已记录的用量或实扣，原记录会保留。</p>}
      <label className="core-option">
        <input type="checkbox" checked={confirmed} onChange={(ev) => setConfirmed(ev.target.checked)} />
        已核实调用结束，确认{adjustment ? '更正原记录' : '录入明细'}
      </label>
      <button
        type="submit"
        className="core-primary"
        disabled={disabled || !confirmed || !reference.trim() || !ready}
      >
        {adjustment ? '保存更正' : '保存核对结果'}
      </button>
    </form>
  )
}

function BudgetSummary({ task, entries }: Pick<Props, 'task' | 'entries'>) {
  const s = task.orchestration,
    cap = s.policy?.budgets?.maxCost?.amount
  if (cap == null || !Number.isFinite(cap) || cap <= 0) return null
  const priced = entries.filter(
    (e) => e.phase !== 'released' && (e.reservedCny != null || e.billedCny != null || e.estimatedCny != null)
  )
  if (!priced.length) return null
  const used = priced.reduce(
    (sum, e) => sum + (taskCharge(e, e.reservedCny, e.estimatedCny, e.billedCny)?.amount ?? 0),
    0
  )
  const known = priced.filter((e) => e.estimatedCny != null)
  const estimated = known.reduce((sum, e) => sum + (e.estimatedCny ?? 0), 0)
  const left = Math.round((cap - used) * 1e6) / 1e6
  return (
    <section className="receipt-budget" data-over={left < 0} aria-label="本任务费用预算">
      <dl>
        {[
          ['任务上限', money(cap)],
          ['预算占用', money(used)],
          [left < 0 ? '超出上限' : '剩余可用', money(Math.abs(left))],
          [
            known.length === priced.length ? '按用量估算' : '已知用量估算',
            known.length ? money(estimated) : '待核对',
          ],
        ].map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <MetricBar value={used} total={cap} tone={left < 0 ? 'alert' : undefined} />
      <p>
        任务预算只计按金额计费的任务调用，咨询单独计费。核对完成前，按预留和实扣中的较高值占用预算，暂无实扣时用估算比较。实际扣费以供应商账单为准。
      </p>
    </section>
  )
}

function Journal() {
  const { task, entries } = ensureValue(useContext(Ledger), 'Ledger')
  const [filter, setFilter] = useState('all')
  const s = task.orchestration
  const taskUsage = usage(s.invocations, entries)
  const waiting = entries.filter((e) => e.kind === 'consultation' && pending(e)).length
  const count = taskUsage.unknown + waiting,
    missing = taskUsage.missing + waiting
  const taskEntries = entries.filter((e) => e.kind !== 'consultation')
  const billed = taskEntries.filter((e) => e.billedCny != null)
  const index = new Map(s.invocations.map((call) => [call.id, call]))
  const rows = entries.filter((e) => e.kind === 'consultation' || index.has(e.invocationId))
  const pendingRows = rows.filter(pending)
  const calls = rows.filter((e) => e.kind === 'consultation')
  const consultationBills = calls.filter((e) => e.billedCny != null)
  const shown = new Set(filter === 'pending' ? pendingRows : filter === 'consultation' ? calls : rows)
  return (
    <details className="receipt-ledger" open={count > 0 || undefined}>
      <summary>
        资源账本 · {entries.length} 次调用{count ? ` · ${count} 笔待核对` : ''}
        {missing ? ` · 其中 ${missing} 笔缺用量` : ''}
      </summary>
      <BudgetSummary task={task} entries={taskEntries} />
      {!!billed.length && (
        <p>
          任务已核实 {billed.length} 笔实扣 · {money(billed.reduce((sum, e) => sum + (e.billedCny ?? 0), 0))}
        </p>
      )}
      {!!consultationBills.length && (
        <p>
          咨询已核实 {consultationBills.length} 笔实扣 ·{' '}
          {money(consultationBills.reduce((sum, e) => sum + (e.billedCny ?? 0), 0))}
        </p>
      )}
      <RecordFilter
        name="调用明细"
        value={filter}
        onChange={setFilter}
        options={[
          ['all', '全部', rows.length],
          ['pending', '待核对', pendingRows.length],
          ['consultation', '咨询', calls.length],
        ]}
      />
      {filter !== 'all' && <p>筛选只影响下方明细。上方预算和实扣汇总仍按全部记录计算。</p>}
      {!shown.size && <p role="status">当前范围没有可显示的调用明细。</p>}
      {rows.map((e) => {
        const hidden = !shown.has(e)
        const call = index.get(e.invocationId)
        if (e.kind === 'consultation')
          return (
            <details key={e.invocationId} hidden={hidden} className="receipt-row">
              <summary>
                <strong>{nameOf(e.agentId)} · 咨询</strong>
                <span>{phases[e.phase]}</span>
                <small>
                  输入 {e.inputTokens ?? '—'} / 输出 {e.outputTokens ?? '—'} Token
                  {e.billedCny != null && ` · 实扣 ${money(e.billedCny)}`}
                </small>
              </summary>
              <p>
                独立计费 · {e.modelId} · {e.invocationId}
              </p>
            </details>
          )
        if (!call) return null
        const attempt = s.attempts.find((a) => a.id === call.attemptId)
        const priced =
          e.reservedCny != null ||
          s.reservations?.some((r) => r.invocationId === call.id && r.unit === 'unknown_cost') === true
        const uncertain = call.providerCallState === 'unknown' && e.inputTokens == null && e.billedCny == null
        const price =
          e.billedCny != null
            ? `实扣 ${money(e.billedCny)}`
            : e.estimatedCny != null
              ? `预估 ${money(e.estimatedCny)}`
              : e.agentId === 'codex'
                ? '订阅'
                : e.agentId.startsWith('neko:gemini-')
                  ? 'Gemini 额度'
                  : ''
        const renderReceiptRow = () => {
          return (
            <details key={call.id} hidden={hidden} className="receipt-row" data-pending={pending(e)}>
              <summary>
                <strong>
                  {nameOf(e.agentId)} · {kinds[call.kind] ?? call.kind}
                  {call.repairRound ? ` · 返工 ${call.repairRound}` : ''}
                </strong>
                <span>
                  {e.phase === 'unresolved'
                    ? '超期未核实 · ' +
                      (e.inputTokens == null || e.outputTokens == null ? '缺用量' : '核对实扣')
                    : (phases[e.phase] ?? e.phase)}
                </span>
                <small>
                  输入 {e.inputTokens ?? '—'}
                  {call.usage?.cached != null && `（含缓存 ${call.usage.cached}）`} / 输出{' '}
                  {e.outputTokens ?? '—'} Token{price && ` · ${price}`}
                </small>
                {e.cacheReadTokens != null && (
                  <small>另报缓存读取 {e.cacheReadTokens} Token，未计入输入</small>
                )}
                {e.sessionRemainder && (
                  <small>
                    会话补计 {e.sessionRemainder.turns} 轮合计，输入 {e.sessionRemainder.input} / 输出{' '}
                    {e.sessionRemainder.output}，单轮明细未知
                  </small>
                )}
              </summary>
              <p>
                {e.modelId} ·{' '}
                {call.startedAt && new Date(call.startedAt).toLocaleString('zh-CN', { hour12: false })}
              </p>
              <p>调用编号 · {call.id}</p>
              {e.requestId && <p>供应商请求号 · {e.requestId}</p>}
              {e.receipt && <p>返回凭据 · {e.receipt}</p>}
              {e.reservedCny != null && (
                <p>
                  原预留 {money(e.reservedCny)}
                  {e.billedCny != null &&
                    e.billedCny > e.reservedCny &&
                    ` · 超出预留 ${money(e.billedCny - e.reservedCny)}`}
                </p>
              )}
              {e.phase === 'unresolved' && <p role="alert">已超过核对期限，未知费用仍占用预算。</p>}
              {attempt?.review && <p>独立审查 · {attempt.review.passed ? '通过' : '退回修改'}</p>}
              {attempt?.observations?.map((o) => (
                <p key={o.evidenceId + o.file}>
                  v{o.planVersion} · {o.file} ·{' '}
                  {o.status === 'passed' ? '通过' : o.status === 'failed' ? '未通过' : '未完整验证'}
                </p>
              ))}
              {e.settlements?.map((r) => (
                <p key={r.reference}>
                  <ReceiptText size={13} /> {r.source === 'provider' ? '供应商回执' : '人工核对'}
                  {r.adjustment ? ' · 更正' : ''} · {r.reference}
                  {r.outcome === 'not_executed' ? ' · 确认未执行' : ''}
                  {r.usage && ` · ${r.usage.input} / ${r.usage.output} Token`}
                  {r.billedMicros != null && ` · ${money(r.billedMicros / 1e6)}`}
                </p>
              ))}
              {pending(e) ? (
                <ReceiptForm
                  key={e.settlements?.length ?? 0}
                  entry={e}
                  priced={priced}
                  uncertain={uncertain}
                />
              ) : (
                e.phase === 'reconciled' && (
                  <details key={e.settlements?.length}>
                    <summary>用新凭据更正</summary>
                    <ReceiptForm entry={e} priced={priced} uncertain={false} />
                  </details>
                )
              )}
            </details>
          )
        }
        return renderReceiptRow()
      })}
    </details>
  )
}

export default function UsageLedger(props: Props) {
  return (
    <Ledger.Provider value={props}>
      <Journal />
    </Ledger.Provider>
  )
}
