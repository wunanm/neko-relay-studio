import { useState } from 'react'
import { createPortal } from 'react-dom'
import { MessagesSquare } from 'lucide-react'
import { SpeakerAvatar } from '../components/NekoIcons'
import { Sheet } from './Members'
import { avatar, detail, option, type Round } from './api'
import type { Chat } from './useChat'
import { minuteSections, minuteText, tableEstimate, tableOrder } from './collaboration'
import './collaboration.css'

export function RoundtableLauncher({ chat }: { chat: Chat }) {
  const [open, show] = useState(false)
  if (chat.direct || chat.thread || chat.eligible.length < 2) return null
  return (
    <>
      <button
        type="button"
        className="n-table-start"
        disabled={!chat.tableReady}
        title={
          chat.tableReady
            ? '独立作答，可选交叉质询与整理纪要'
            : '请在主群空闲时发起，取消已有附件、引用或只读授权'
        }
        onClick={() => show(true)}
      >
        <MessagesSquare size={15} />
        圆桌讨论
      </button>
      {open && createPortal(<TableSetup chat={chat} close={() => show(false)} />, document.body)}
    </>
  )
}
function TableSetup({ chat, close }: { chat: Chat; close: () => void }) {
  const { typed, target, eligible, first, draft, name, person } = chat
  const [topic, edit] = useState(first ? typed.rest : draft.text)
  const [revision] = useState(chat.channel.revision)
  const [selected, setSelected] = useState(() => {
    const explicit = typed.recipients.map((seat) => seat.id)
    if (explicit.length >= 2) return explicit
    return [...new Set([...(target ? [target] : []), ...eligible.map((seat) => seat.id)])].slice(0, 3)
  })
  const [challenge, setChallenge] = useState(true)
  const [summarize, setSummarize] = useState(true)
  const attendees = selected.flatMap((id) => eligible.filter((seat) => seat.id === id))
  const plan = tableOrder(attendees, challenge, summarize)
  const routes = attendees.map((seat) => option(person(seat.id), seat))
  const estimate = tableEstimate(plan, topic, routes)
  const changed = attendees.length !== selected.length || revision !== chat.channel.revision
  const allowed =
    chat.tableReady && !changed && !!topic.trim() && selected.length >= 2 && selected.length <= 4
  function start() {
    if (!allowed) return
    close()
    void chat.startTable({ message: topic.trim(), relay: plan })
  }
  return (
    <Sheet title="圆桌讨论" close={close}>
      <label className="n-field">
        议题
        <textarea
          value={topic}
          onChange={(event) => edit(event.target.value)}
          className="n-table-topic"
          rows={3}
          maxLength={32000}
          placeholder="希望大家从不同角度讨论什么？"
        />
      </label>
      <div className="n-row n-sub">
        <b className="n-fill">参会工友 · {selected.length} / 4</b>
        先独立作答，互不见初稿
      </div>
      {eligible.map((seat) => {
        const route = option(person(seat.id), seat)
        const included = selected.includes(seat.id)
        return (
          <label key={seat.id} className="n-row n-table-person">
            <input
              type="checkbox"
              checked={included}
              disabled={!included && selected.length >= 4}
              onChange={() =>
                setSelected(included ? selected.filter((id) => id !== seat.id) : [...selected, seat.id])
              }
            />
            <SpeakerAvatar speaker={avatar(seat.id, route)} interactive={false} size={30} />
            <span className="n-fill n-cut">
              {name(seat.id)}
              <small>{detail(route)}</small>
            </span>
            <small>
              {route?.price === 'quota' ? '成员额度' : route?.price === 'metered' ? '按量计费' : '费用待核对'}
            </small>
          </label>
        )
      })}
      <div className="n-table-options">
        <label className="n-row">
          <input
            aria-label="交叉质询"
            type="checkbox"
            checked={challenge}
            onChange={(event) => setChallenge(event.target.checked)}
          />
          <span>
            交叉质询<small>互看观点摘要，指出反例、遗漏与风险</small>
          </span>
        </label>
        <label className="n-row">
          <input
            aria-label="生成纪要"
            type="checkbox"
            checked={summarize}
            onChange={(event) => setSummarize(event.target.checked)}
          />
          <span>
            生成纪要{selected[0] && summarize && ` · ${name(selected[0])}整理`}
            <small>归纳共识、分歧和待拍板选项</small>
          </span>
        </label>
      </div>
      <small>仅发送议题，不带历史、项目或附件。随时可停。</small>
      {changed && <div role="alert">参会配置已变化，请关闭后重新选择。</div>}
      <div className="n-actions n-row">
        <span className="n-fill n-table-budget">
          {selected.length < 2 ? (
            '请选择至少 2 位'
          ) : (
            <>
              <b>最多 {plan.limit} 次调用</b>
              <small>
                {estimate.fallback ? '粗估' : '按近期用量估算'} {estimate.min.toLocaleString()}–
                {estimate.max.toLocaleString()} Token
              </small>
            </>
          )}
        </span>
        <button type="button" className="n-primary n-table-approve" onClick={start} disabled={!allowed}>
          发起圆桌
        </button>
      </div>
    </Sheet>
  )
}
export function TableMinutes({ round, chat }: { round: Round; chat: Chat }) {
  const [copied, mark] = useState(false)
  const goal = chat.byId.get(round.root)
  const draft = round.candidate && chat.byId.get(round.candidate)
  const notes = round.minutes
  const content = notes ? minuteText(notes) : ''
  function promote() {
    chat.task(goal?.text ?? '根据圆桌纪要拟定后续方案', goal?.target, undefined, undefined, {
      kind: 'roundtable',
      text: content,
    })
  }
  const complete = round.kind === 'discussed'
  return (
    <section className="n-minutes">
      <h3>{complete ? (notes ? '圆桌纪要' : '圆桌讨论已结束') : '圆桌讨论已停止'}</h3>
      <button type="button" className="n-round-cost" onClick={() => chat.bill(round.root)}>
        {round.calls} 次 · {round.tokens.toLocaleString()} Token · {round.seconds || '< 0.1'} 秒
        {!!round.missing && ` · ${round.missing} 笔用量未结`}
      </button>
      {!complete && <p>{round.reason}。本轮不会自动重发。</p>}
      {notes && complete && (
        <>
          {minuteSections(notes).map(({ heading, points }) => (
            <div key={heading}>
              <b>{heading}</b>
              {points.length ? (
                <ul>
                  {[...new Set(points)].map((point) => (
                    <li key={point}>{point}</li>
                  ))}
                </ul>
              ) : (
                <small>暂无</small>
              )}
            </div>
          ))}
          <div className="n-row">
            <button
              type="button"
              className="n-btn"
              onClick={() =>
                navigator.clipboard
                  .writeText(content)
                  .then(() => mark(true))
                  .catch(() => chat.warn('复制失败，请选中纪要复制。'))
              }
            >
              {copied ? '已复制' : '复制纪要'}
            </button>
            <button type="button" className="n-btn" title="从纪要打开高级自定义编排" onClick={promote}>
              转任务
            </button>
          </div>
          {draft && !draft.collapsed && (
            <details className="n-source" data-id={draft.id}>
              <summary>查看{chat.name(draft.sender)}的原回复</summary>
              <div className="n-stream">{draft.text}</div>
            </details>
          )}
        </>
      )}
    </section>
  )
}
