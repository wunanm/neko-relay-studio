import { MessagesSquare } from 'lucide-react'
import { lazy, Suspense, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Round } from './api'
import { minuteSections, minuteText } from './collaboration'
import type { Chat } from './useChat'
import type { StreamModel } from './useStreamModel'
import './collaboration.css'

const TableSetup = lazy(() => import('./TableSetup'))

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
        onClick={(event) => {
          // The launcher becomes hidden as soon as the dialog takes focus.
          const menu = event.currentTarget.closest('details')
          if (menu) {
            menu.open = false
            menu.querySelector('summary')?.focus({ preventScroll: true })
          }
          show(true)
        }}
      >
        <MessagesSquare size={15} />
        圆桌讨论
      </button>
      {open &&
        createPortal(
          <Suspense fallback={<p role="status">正在打开圆桌…</p>}>
            <TableSetup chat={chat} close={() => show(false)} />
          </Suspense>,
          document.body
        )}
    </>
  )
}
export function TableMinutes({ round, chat }: { round: Round; chat: StreamModel }) {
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
