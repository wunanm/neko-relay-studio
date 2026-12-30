import { lazy, Suspense, useRef, useState } from 'react'
import { executionLimits, historyLimits } from '../../../packages/protocol/index.mts'
import { Sheet } from './Members'
import { ProjectBinding } from './ProjectFiles'
import type { Chat } from './useChat'
import './execution.css'

const CompanionPath = lazy(() => import('./CompanionPath'))
const recentHistory = `当前话题最近 ${historyLimits.rows} 条可分享问答合计最多 ${historyLimits.total} 字。每条先取最多 ${historyLimits.excerpt} 字，剩余空间优先补全最近的回复，单条回复最多 ${historyLimits.reply} 字。`

export function ExecutionControls({ chat }: { chat: Chat }) {
  const { execution, channel, update } = chat
  const [viewing, preview] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  function closePreview() {
    preview(false)
    requestAnimationFrame(() => trigger.current?.focus())
  }
  const names = execution.workers.map((worker) => worker.name).join('、')
  return (
    <div className="n-execution-settings">
      <ProjectBinding
        channel={channel}
        update={update}
        execution={execution}
        onChoosing={execution.chooseDirectory}
        open={() => chat.input.current?.focus()}
      />
      <div className="n-execution-meta">
        <span className="n-cut" title={names}>
          {names || '待选择工友'}
        </span>
        <span>
          最多 {executionLimits.maxCalls} 次 · {executionLimits.maxWallMs / 60000} 分钟
        </span>
        {execution.intent.mode === 'explain' || execution.intent.mode === 'plan' ? (
          <button type="button" onClick={() => execution.toggle(false)}>
            切回讨论并保留草稿
          </button>
        ) : null}
        {execution.intent.requireIndependentReview && (
          <span>独立复核 · {execution.intent.reviewerName ?? '另一位工友'}</span>
        )}
        {execution.canShare && (
          <label
            title={
              execution.quotePreview
                ? '附带这条回复对应的原提问。取消后不发送原问，也不用它定位文件。'
                : `${recentHistory}跳过本机备忘、隐藏内容、未确认消息和引用受限材料的回复。`
            }
          >
            <input
              type="checkbox"
              disabled={execution.pending}
              checked={!chat.fresh}
              onChange={(event) => chat.setFresh(!event.target.checked)}
            />
            {execution.quotePreview ? '带上原提问' : '最近问答'}
            {!chat.fresh && ` ${execution.history.length} 条`}
          </label>
        )}
        {!chat.fresh && (execution.historyOmitted > 0 || execution.truncated.some(Boolean)) && (
          <span>
            截短 {execution.truncated.filter(Boolean).length} 条 · 未带入 {execution.historyOmitted} 条
          </span>
        )}
        {(execution.history.length > 0 || execution.quotePreview) && (
          <button
            type="button"
            ref={trigger}
            aria-haspopup="dialog"
            aria-label="查看本轮问答"
            onClick={() => preview(true)}
          >
            查看本轮问答
          </button>
        )}
        {viewing && (execution.history.length > 0 || execution.quotePreview) && (
          <Sheet title="本轮携带的问答" close={closePreview}>
            <p className="n-hint">
              下列文字将随需求发给{names || '所选工友'}。
              {execution.quotePreview
                ? execution.history.length
                  ? `引用回复最多 ${historyLimits.reply} 字，原问最多 ${historyLimits.excerpt} 字。取消附带原问仍会发送所选回复。`
                  : `问答中只发送所选回复，不附带原提问。引用回复最多 ${historyLimits.reply} 字。`
                : recentHistory}
            </p>
            <ol className="n-execution-history">
              {execution.history.map((id, i) => {
                const row = chat.byId.get(id)
                return (
                  row &&
                  execution.excerpts[i] && (
                    <li key={id}>
                      <b>{row.sender === 'user' ? '我' : chat.name(row.sender)}</b>
                      <p>
                        {execution.excerpts[i]}
                        {execution.truncated[i] && <small>…（已截短）</small>}
                      </p>
                    </li>
                  )
                )
              })}
              {execution.quotePreview && (
                <li>
                  <b>引用回复</b>
                  <p>{execution.quotePreview}</p>
                </li>
              )}
            </ol>
            <div className="n-row n-actions">
              {execution.history.length > 0 && (
                <button
                  type="button"
                  disabled={execution.pending}
                  onClick={() => {
                    preview(false)
                    chat.setFresh(true)
                    requestAnimationFrame(() => chat.input.current?.focus())
                  }}
                >
                  {execution.quotePreview ? '本次不带原问' : '本次不带问答'}
                </button>
              )}
              <button className="n-primary" type="button" onClick={closePreview}>
                返回编辑
              </button>
            </div>
          </Sheet>
        )}
        {execution.requiresBinding && !execution.paidSeats.length && (
          <label>
            <input
              type="checkbox"
              checked={execution.confirmed}
              disabled={execution.pending}
              onChange={(e) => execution.confirmCost(e.target.checked)}
            />
            允许所选外部工友使用本次授权范围内的文件
          </label>
        )}
        <VerificationOptions chat={chat} />
        {execution.paths.modify.length > 0 && <span>修改目标 · {execution.paths.modify.join('、')}</span>}
        {execution.paths.references.length > 0 && (
          <span>只读参考 · {execution.paths.references.join('、')}</span>
        )}
        {execution.paths.forbiddenPaths.length > 0 && (
          <span>禁止修改 · {execution.paths.forbiddenPaths.join('、')}</span>
        )}
        {!!execution.paidSeats.length && (
          <div className="n-execution-billing">
            <label>
              本次上限
              <select
                aria-label="本次费用上限"
                value={execution.cost}
                disabled={execution.pending}
                onChange={(e) => execution.setCost(Number(e.target.value))}
              >
                {[0.5, 2, 5, 10, 20].map((c) => (
                  <option key={c} value={c}>
                    ¥{c.toFixed(2)}
                  </option>
                ))}
              </select>
            </label>
            {execution.workers.map(
              ({ name, route }) =>
                route.executionPrice && (
                  <span key={route.key}>
                    {name} · 输入 ¥{route.executionPrice.input} / 输出 ¥{route.executionPrice.output} 每百万
                    Token
                  </span>
                )
            )}
            {execution.allowance ? (
              <>
                <span>
                  本会话剩余 ¥{execution.allowance.remaining.toFixed(2)} / ¥
                  {execution.allowance.limit.toFixed(2)} ·{' '}
                  {execution.usingAllowance ? '本次按上限占用' : '本次需单独确认'}
                </span>
                <button type="button" disabled={execution.pending} onClick={() => execution.consentLimit(0)}>
                  撤销额度
                </button>
              </>
            ) : (
              execution.repeatable &&
              execution.cost < 20 && (
                <details>
                  <summary>可选 · 本会话沿用计费确认</summary>
                  <p>
                    仅限当前项目、工友、费率和单次上限。每次按上限扣减可用额度，失败也占用。刷新、切换会话或本地午夜失效。实际费用请查账本。
                  </p>
                  {[5, 10, 20]
                    .filter((n) => n > execution.cost)
                    .map((n) => (
                      <button
                        type="button"
                        key={n}
                        disabled={execution.pending}
                        onClick={() => execution.consentLimit(n)}
                      >
                        同意合计最多 ¥{n}
                      </button>
                    ))}
                </details>
              )
            )}
            {!execution.usingAllowance && (
              <label>
                <input
                  type="checkbox"
                  disabled={execution.pending}
                  checked={execution.confirmed}
                  onChange={(e) => execution.confirmCost(e.target.checked)}
                />
                同意本次规划和执行合计最多 ¥{execution.cost.toFixed(2)}
              </label>
            )}
          </div>
        )}
        {execution.error && (
          <button type="button" disabled={execution.pending} onClick={execution.retry}>
            重新核对目录
          </button>
        )}
      </div>
    </div>
  )
}

function VerificationOptions({ chat }: { chat: Chat }) {
  const { execution } = chat
  return (
    <>
      {' '}
      {execution.offerUnit && (
        <label title="仅当目标唯一且测试文件不存在时，允许创建同目录测试草稿。不会执行测试或直接写回。">
          <input
            type="checkbox"
            checked={execution.draftUnit}
            disabled={execution.pending}
            onChange={(e) => execution.confirmDraft(e.target.checked)}
          />
          允许新建同目录单测草稿（不运行）
        </label>
      )}
      {execution.native && (
        <label>
          <input
            type="checkbox"
            disabled={execution.pending || !execution.path}
            checked={execution.projectTypes}
            onChange={(e) => execution.confirmTypes(e.target.checked)}
          />
          仅本次 · 跨目录检查类型（本机只读）
        </label>
      )}
      {execution.projectTypes && (
        <span>
          适用于 TypeScript，JavaScript 项目需检测到
          tsc。从原始快照读取静态依赖，新单测只补同名实现及其依赖。不执行、不发给模型。
        </span>
      )}
      <label title="仅在隔离副本运行已有测试，测试代码将实际执行">
        <input
          type="checkbox"
          checked={execution.runCompanion}
          disabled={execution.pending}
          onChange={(e) => execution.confirmTests(e.target.checked)}
        />
        允许运行配套测试（需确认计划）
      </label>
      {execution.runCompanion && (
        <div className="n-execution-billing">
          <label>
            <input
              type="checkbox"
              disabled={execution.pending}
              checked={execution.companionTest !== undefined}
              onChange={(e) => execution.chooseTest(e.target.checked ? '' : undefined)}
            />
            指定一份测试（可跨目录）
          </label>
          {execution.companionTest !== undefined ? (
            <Suspense fallback={<span role="status">正在加载测试选择器…</span>}>
              <CompanionPath chat={chat} />
            </Suspense>
          ) : (
            <span>仅匹配同目录同名测试</span>
          )}
          <span>确认计划后将在隔离副本中执行测试与候选代码。只选择可信的测试。</span>
        </div>
      )}
    </>
  )
}
