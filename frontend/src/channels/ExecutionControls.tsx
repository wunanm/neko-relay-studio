import { useRef, useState } from 'react'
import { Sheet } from './Members'
import { executionLimits, executionExcerpt } from '../../../packages/protocol/index.mts'
import { ProjectBinding } from './ProjectFiles'
import type { Chat } from './useChat'
import './execution.css'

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
        {execution.canShare && (
          <label title="仅带当前话题最近 6 条可分享的问答，每条最多 1000 字。跳过本机备忘、隐藏内容、未确认消息和引用受限材料的回复。">
            <input
              type="checkbox"
              disabled={execution.pending}
              checked={!chat.fresh}
              onChange={(event) => chat.setFresh(!event.target.checked)}
            />
            最近问答{!chat.fresh && ` ${execution.history.length} 条`}
          </label>
        )}
        {execution.history.length > 0 && (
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
        {viewing && execution.history.length > 0 && (
          <Sheet title="本轮携带的问答" close={closePreview}>
            <p className="n-hint">
              下列文字将随需求发给{names || '所选工友'}。最多带上本话题最近 6 条可分享的问答，每条最多 1000
              字。
            </p>
            <ol className="n-execution-history">
              {execution.history.map((id) => {
                const row = chat.byId.get(id)
                return (
                  row && (
                    <li key={id}>
                      <b>{row.sender === 'user' ? '我' : chat.name(row.sender)}</b>
                      <p>{executionExcerpt(row.text)}</p>
                    </li>
                  )
                )
              })}
            </ol>
            <div className="n-row n-actions">
              <button
                type="button"
                disabled={execution.pending}
                onClick={() => {
                  preview(false)
                  chat.setFresh(true)
                  requestAnimationFrame(() => chat.input.current?.focus())
                }}
              >
                本次不带问答
              </button>
              <button className="n-primary" type="button" onClick={closePreview}>
                返回编辑
              </button>
            </div>
          </Sheet>
        )}
        {execution.error && (
          <button type="button" onClick={execution.retry}>
            重新核对目录
          </button>
        )}
      </div>
    </div>
  )
}
