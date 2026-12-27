import { GitMerge, GitPullRequestArrow } from 'lucide-react'
import { useState } from 'react'
import { nameOf, type Task } from '../services/core'
import './MergePanel.css'

type Choice = { id: string; nodeId: string }
type Props = {
  external?: NonNullable<Task['orchestration']['mergePending']>['files']
  state: Task['orchestration']
  disabled: boolean
  resolve: (choices: Choice[]) => void
}
const statusText = {
  merged: '已自动合并',
  delegated: '等待集成裁决',
  integrated: '集成完成',
  resolved: '已按裁决合并',
  conflict: '等待裁决',
}
const snippet = (value: string | null) =>
  value === null
    ? '（删除整个文件）'
    : value === ''
      ? '（空内容）'
      : value.replaceAll('\r\n', '\n').replace(/\n$/, ' ↵')

export function MergePanel({ state: s, disabled, resolve, external }: Props) {
  const [picks, setPicks] = useState<Record<string, string>>({})
  const pending = external
    ? { files: external }
    : s.status === 'blocked' && s.blockedReason === 'MERGE_CONFLICT'
      ? s.mergePending
      : undefined
  const conflicts = pending?.files.flatMap((f) => f.conflicts) ?? []
  const selected = conflicts.filter((c) => picks[c.id])
  const groups =
    external?.map(({ file }) => ({ file, writers: ['disk', 'agent'], resolver: undefined })) ??
    s.project?.shared
  const title = external ? '核对外部修改' : '共享文件合并'
  const member = (id: string) =>
    external
      ? id === 'disk'
        ? '磁盘版本'
        : '任务候选'
      : nameOf(s.handoffs?.[id]?.to ?? s.assignments?.[id] ?? id)
  return (
    <section className="merge-view" aria-label={title}>
      <header>
        <GitMerge size={17} />
        <strong>{title}</strong>
        <small aria-live="polite">
          {pending
            ? `已选择 ${selected.length} / ${conflicts.length}`
            : `三方合并 · ${s.project?.shared?.length} 个文件`}
        </small>
      </header>
      {groups?.map(({ file, writers, resolver }) => {
        const row = external ? undefined : s.integration?.find((r) => r.file === file)
        const items = pending?.files.find((f) => f.file === file)?.conflicts
        return (
          <div className="merge-file" key={file}>
            <div>
              <code>{file}</code>
              {row && <strong data-wait={!!items}>{statusText[row.status]}</strong>}
            </div>
            <small>
              {writers.map(member).join('、')}
              {resolver ? ` → ${member(resolver)} 集成` : ' · 重叠修改需逐段确认'}
              {!!row?.manual && ` · 已采纳 ${row.manual} 段裁决`}
              {row?.status === 'integrated' && !!row.conflicts && ` · 已处理 ${row.conflicts} 处冲突`}
            </small>
            {items?.map((h) => (
              <fieldset key={h.id} disabled={disabled}>
                <legend>
                  {h.start === h.end
                    ? `第 ${h.start + 1} 行前插入`
                    : h.end === h.start + 1
                      ? `第 ${h.end} 行`
                      : `第 ${h.start + 1} 至 ${h.end} 行`}
                </legend>
                <div className="merge-base">
                  <small>共同基线</small>
                  <pre>{snippet(h.before)}</pre>
                </div>
                <div className="merge-options">
                  {h.options.map((v) => (
                    <label key={v.nodeId} data-chosen={v.nodeId === picks[h.id]}>
                      <span>
                        <input
                          type="radio"
                          name={h.id}
                          value={v.nodeId}
                          checked={v.nodeId === picks[h.id]}
                          onChange={() => setPicks((prev) => ({ ...prev, [h.id]: v.nodeId }))}
                        />
                        采纳 {member(v.nodeId)}
                      </span>
                      <pre>{snippet(v.text)}</pre>
                    </label>
                  ))}
                </div>
              </fieldset>
            ))}
          </div>
        )
      })}
      {pending ? (
        <footer>
          <small>
            {external
              ? '未冲突的行会自动保留。选择完成后预览最终差异，确认写入前不会修改项目。'
              : window.desktopAPI?.project
                ? '保留其他位置的改动。裁决后继续执行与验收，写回项目时仍需确认。'
                : '请在 Neko 桌面端选择冲突处理方式。'}
          </small>
          <button
            type="button"
            className="core-primary"
            disabled={disabled || selected.length !== conflicts.length}
            onClick={() => resolve(selected.map((c) => ({ id: c.id, nodeId: picks[c.id] })))}
          >
            <GitPullRequestArrow size={15} />
            {external ? '预览合并结果' : '确认裁决并继续'}
          </button>
        </footer>
      ) : (
        s.status === 'awaiting_approval' && (
          <small>
            各成员在独立副本上修改。不同位置自动合并，只有计划中获准写入该文件的下游集成成员可处理冲突。
          </small>
        )
      )}
    </section>
  )
}
