import { useState } from 'react'
import { detail, option, type Person, type Room, type Seat } from './api'
import { Sheet } from './Members'
export type Grant = {
  extended?: boolean
  format: string
  reworks: number
  compact: boolean
  reviewer?: string
  maxChars?: number
  members: { id: string; key: string }[]
  limit: number
  revision: number
  first: string
}

type Props = {
  target?: string
  revision: number
  previous?: Grant
  eligible: Seat[]
  person: (id: string) => Person | undefined
  name: (id: string) => string
  at: (id: string) => void
  auto?: Grant
  canRelay: boolean
  showChoices: boolean
  advice?: NonNullable<Room['advice']>[number]
  configure: (open: boolean) => void
  apply: (settings?: Grant, persist?: boolean) => void
  remembered: boolean
}
export function RelayGrantSheet({
  target,
  revision,
  previous,
  eligible,
  person,
  name,
  at,
  auto,
  canRelay,
  showChoices,
  advice,
  configure,
  apply,
  remembered,
}: Props) {
  const [persist, setPersist] = useState(remembered)
  const [selected, include] = useState<string[]>(
      auto?.members.map((seat) => seat.id) ?? (target ? [target] : [])
    ),
    [limit, cap] = useState(auto?.limit ?? 5)
  const [format, shape] = useState(auto?.format ?? 'text')
  const [reworks, allowRepair] = useState(auto?.reworks ?? 0),
    [compact, brief] = useState(auto?.compact ?? true)
  const [extended, extend] = useState(auto?.extended ?? true)
  const [reviewer, review] = useState(auto?.reviewer ?? ''),
    [maxChars, bound] = useState(String(auto?.maxChars ?? ''))
  const reviewerKey = eligible.find((seat) => seat.id === reviewer)?.key
  const context =
    person(reviewer)?.options.find((option) => option.key === reviewerKey)?.contextWindow ?? 32768
  const reviewLimit = Math.min(extended ? 32000 : 1200, Math.floor(context * 0.4))
  function populate(settings?: Grant) {
    include(settings?.members.map((member) => member.id) ?? (target ? [target] : []))
    cap(settings?.limit ?? 5)
    review(settings?.reviewer ?? '')
    allowRepair(settings?.reworks ?? 0)
    shape(settings?.format ?? 'text')
    brief(settings?.compact ?? true)
    extend(settings?.extended ?? true)
    bound(String(settings?.maxChars ?? ''))
  }
  function authorize() {
    if (!target) return
    const settings = {
      format,
      reworks,
      compact,
      extended: !!reviewer && extended,
      reviewer: reviewer || undefined,
      maxChars: maxChars ? +maxChars : undefined,
      members: eligible.filter((member) => selected.includes(member.id)).map(({ id, key }) => ({ id, key })),
      limit,
      revision: revision,
      first: target,
    }
    apply(settings, persist)
    configure(false)
  }
  return (
    <Sheet title="交接审批" close={() => configure(false)}>
      <div className="n-row n-presets">
        <button
          type="button"
          className="n-btn"
          aria-pressed={!auto}
          onClick={() => {
            apply(undefined)
            configure(false)
          }}
        >
          请求批准
        </button>
        {previous && canRelay && (
          <button type="button" className="n-btn" onClick={() => populate(previous)}>
            沿用上次 · {previous.limit} 次
          </button>
        )}
      </div>
      {showChoices ? (
        <>
          <p>由谁先开始？</p>
          {eligible.map((member) => (
            <button
              type="button"
              className="n-btn"
              key={member.id}
              onClick={() => {
                at(member.id)
                configure(false)
              }}
            >
              {name(member.id)}
            </button>
          ))}
        </>
      ) : !canRelay ? (
        <p>接力从主群的一位工友开始。请先取消附件、引用、附带任务或多选。</p>
      ) : (
        <>
          <div className="n-row n-presets n-shortcuts">
            <small>核对并允许返工一次</small>
            {eligible
              .filter((seat) => seat.id !== target)
              .slice(0, 3)
              .map((seat) => (
                <button
                  type="button"
                  className="n-btn"
                  key={seat.id}
                  onClick={() => {
                    if (!target) return
                    include([target, seat.id])
                    review(seat.id)
                    cap(4)
                    allowRepair(1)
                  }}
                >
                  {name(seat.id)}
                </button>
              ))}
          </div>
          <p className="n-hint">本轮只读，逐次计费。离开后继续，随时可停止。</p>
          {eligible.map((member) => {
            const route = option(person(member.id), member)
            if (!route) return null
            return (
              <label className="n-row n-route" key={member.id}>
                <input
                  type="checkbox"
                  checked={selected.includes(member.id)}
                  disabled={target === member.id}
                  onChange={(event) => {
                    if (reviewer === member.id) {
                      review('')
                      allowRepair(0)
                    }
                    include(
                      event.target.checked
                        ? [...selected, member.id]
                        : selected.filter((id) => id !== member.id)
                    )
                  }}
                />
                <b>
                  {name(member.id)}
                  {member.id === target ? '（首位）' : ''}
                </b>
                <small>
                  {detail(route)} ·{' '}
                  {route.price === 'metered' ? '按量计费' : route.price === 'quota' ? '使用额度' : '费用未知'}
                </small>
              </label>
            )
          })}
          <label className="n-row n-route">
            总调用上限（含首位）
            <select
              aria-label="总调用上限"
              value={limit}
              onChange={(event) => {
                cap(+event.target.value)
                allowRepair(Math.min(reworks, Math.floor((+event.target.value - 2) / 2)))
              }}
            >
              {Array.from({ length: 11 }, (_, index) => index + 2).map((count) => (
                <option key={count} value={count}>
                  {count} 次
                </option>
              ))}
            </select>
          </label>
          <label className="n-row n-criteria">
            独立核对人
            <select
              aria-label="独立核对人"
              value={reviewer}
              onChange={(event) => {
                review(event.target.value)
                allowRepair(0)
              }}
            >
              <option value="">由我核对候选稿</option>
              {eligible
                .filter((member) => selected.includes(member.id) && member.id !== target)
                .map((member) => (
                  <option key={member.id} value={member.id}>
                    {name(member.id)}
                  </option>
                ))}
            </select>
          </label>
          {reviewer && (
            <>
              <label className="n-row n-criteria">
                自动返工
                <select
                  aria-label="自动返工"
                  value={reworks}
                  onChange={(event) => {
                    allowRepair(+event.target.value)
                    cap(Math.max(limit, 2 * Number(event.target.value) + 2))
                  }}
                >
                  <option value={0}>关闭 · 由我决定</option>
                  {[1, 2, 3].map((count) => (
                    <option key={count} value={count}>
                      {count} 轮 · 至少 {2 * count + 2} 次调用
                    </option>
                  ))}
                </select>
              </label>
              <small className="n-reserve">
                产出最多 {limit - 1 - 2 * reworks} 次，独立核对 {reworks + 1} 次。完整候选超过 {reviewLimit}{' '}
                字转人工。
              </small>
              <label className="n-row n-brief">
                <input
                  type="checkbox"
                  checked={extended}
                  onChange={(event) => extend(event.target.checked)}
                />
                允许核对长稿 · 按核对人上下文的 40% 计算，最多 32,000 字
              </label>
              <label className="n-row n-brief">
                <input type="checkbox" checked={compact} onChange={(event) => brief(event.target.checked)} />
                简短核对 · 给出关键依据
              </label>
            </>
          )}
          <div className="n-constraints">
            <label className="n-row n-criteria">
              正文字符上限
              <input
                type="number"
                min="1"
                max="32000"
                placeholder="可选"
                value={maxChars}
                onChange={(event) => bound(event.target.value)}
              />
              <small>含标点和换行</small>
            </label>
            <label className="n-row">
              正文格式
              <select aria-label="正文格式" value={format} onChange={(event) => shape(event.target.value)}>
                <option value="text">不限</option>
                <option value="line">单行</option>
                <option value="json">JSON</option>
              </select>
            </label>
          </div>
          {advice && (
            <p className="n-hint">
              本机学习 · 本群同档近 {advice.rounds} 次短稿接力，有 {advice.same} 次正文仅改标点或空格，平均{' '}
              {advice.mean} Token。简单问题建议直接发送。
            </p>
          )}
          <label className="n-row n-brief">
            <input type="checkbox" checked={persist} onChange={(event) => setPersist(event.target.checked)} />
            记为本群默认 · 点名已授权成员时沿用，点名核对人则与首位互换，每轮最多 {limit} 次
          </label>
          <div className="n-row n-authorize">
            <button
              type="button"
              className="n-primary"
              disabled={
                eligible.filter((member) => selected.includes(member.id)).length < 2 ||
                (!!maxChars && (!Number.isInteger(+maxChars) || +maxChars < 1 || +maxChars > 32000))
              }
              onClick={authorize}
            >
              {persist ? '保存本群默认' : '帮我批准 · 仅本轮'}
            </button>
            {selected.length < 2 ? (
              <small>至少再选择一位工友</small>
            ) : (
              <button
                type="button"
                onClick={() => {
                  apply(undefined)
                  configure(false)
                }}
              >
                改为单人直答
              </button>
            )}
          </div>
        </>
      )}
    </Sheet>
  )
}
