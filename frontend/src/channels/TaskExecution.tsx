import { ChevronDown, ClipboardList } from 'lucide-react'
import { Suspense, useState } from 'react'
import { coreLabel } from '../services/core'
import type { Chat } from './useChat'

export function discussInChat(chat: Chat, note: string, image?: string) {
  const { draft, attach, openDrawer } = chat

  const text = [
    draft.text,
    note
      .split('\n')
      .map((line) => `> ${line}`)
      .join('\n'),
  ]
    .filter(Boolean)
    .join('\n')
  if (text.length > 32000) throw Error('草稿超过 32000 字，请先缩短内容')
  if (image && chat.loadingFile) throw Error('请等附件读取完成')
  if (image) attach({ name: 'preview.png', image })
  chat.change({ ...draft, text })
  openDrawer()
  chat.input.current?.focus()
}

export function TaskExecution({ chat }: { chat: Chat }) {
  const { job, pin, change, draft, channel, progressPanel, drawer, openDrawer } = chat
  const [expanded, expand] = useState(false)
  if (!job) return null
  const show = expanded && !drawer && !!progressPanel
  const attention = job.status.startsWith('awaiting_') || job.status === 'needs_revision'
  return (
    <div className="n-job" data-attention={attention}>
      <div className="n-row">
        <ClipboardList size={16} aria-hidden="true" />
        <div className="n-job-choice n-fill">
          <select
            aria-label="当前任务"
            title={job.title}
            value={job.id}
            onChange={(event) => {
              pin(event.target.value)
              change({ ...draft, taskId: undefined })
            }}
          >
            {channel.tasks.map((task) => (
              <option value={task.id} key={task.id}>
                {task.title}
              </option>
            ))}
          </select>
          <span aria-hidden="true">
            <span className="n-cut">{job.title}</span>
            <ChevronDown size={15} />
          </span>
        </div>
        <button
          type="button"
          title={show ? '收起执行卡' : '展开执行卡'}
          aria-expanded={show}
          onClick={() => {
            if (!progressPanel) {
              openDrawer('relay')
              return
            }
            openDrawer()
            expand(!show)
          }}
        >
          <span aria-live="polite">
            {coreLabel(job.status)}
            {job.version > 0 && ` · v${job.version}`}
          </span>
          <ChevronDown size={14} aria-hidden="true" />
        </button>
      </div>
      {show && progressPanel && (
        <section aria-label="执行进度与审批" className="n-desk-panel n-inline-progress">
          <Suspense fallback={<p>正在同步任务…</p>}>
            {progressPanel(job.id, 'relay', openDrawer, (note, image) => discussInChat(chat, note, image))}
          </Suspense>
        </section>
      )}
    </div>
  )
}
