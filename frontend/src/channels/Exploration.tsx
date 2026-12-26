import type { Exploration } from './api'
import type { Chat } from './useChat'
import { readingList } from './collaboration'

export function ExplorationToggle({ chat }: { chat: Chat }) {
  if (chat.thread) return null
  if (!chat.channel.preferences?.project)
    return (
      <button type="button" title="先关联只读项目目录" onClick={() => chat.openDrawer('files')}>
        探索
      </button>
    )
  const explanation = chat.canExplore
    ? '仅本次查阅已关联的项目，点发送才授权'
    : '请选择一位支持只读探索的工友，取消附件、引用、低档或多选'
  return (
    <label className="n-read-toggle" title={explanation}>
      <input
        aria-label="本次只读项目"
        type="checkbox"
        checked={!!chat.exploration}
        disabled={!chat.canExplore}
        onChange={(event) => chat.allowRead(event.target.checked)}
      />
      探索
    </label>
  )
}
export function ReadingLog({ audit }: { audit: Exploration }) {
  const count = new Set(audit.records.map((record) => record.path)).size
  return (
    <details className="n-read-log">
      <summary>
        宿主已只读查阅 {count} 个文件 · {audit.steps} 步
      </summary>
      <small>累计 {(audit.bytes / 1024).toFixed(1)} KiB</small>
      {readingList(audit.records).map((line) => (
        <div key={line}>{line}</div>
      ))}
    </details>
  )
}
