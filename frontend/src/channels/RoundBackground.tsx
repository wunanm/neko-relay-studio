import { useState } from 'react'
import { executionExcerpt, shareableHistory, validAttachmentName } from '../../../packages/protocol/index.mts'
import {
  type TableBackground,
  tableFileLimit,
  tableHistoryLimit,
} from '../../../packages/protocol/tableBackground.mts'
import type { TableOrder } from './collaboration'
import { ProjectFiles } from './ProjectFiles'
import type { Chat } from './useChat'

type Props = {
  chat: Chat
  members: TableOrder['members']
  current?: TableBackground
  change: (value?: TableBackground) => void
}
export function RoundBackground({ chat, members, current, change }: Props) {
  const [picking, pick] = useState(false)
  const project = chat.channel.preferences?.project
  const recent = chat.messages.filter((row) => shareableHistory(row, '', chat.byId, project?.id)).slice(-4)
  const history = current?.kind === 'history' ? current.items : []
  const files = current?.kind === 'files' ? current.items : []
  return (
    <section className="n-table-background" aria-label="仅本轮背景">
      <b>本轮背景 · 可选</b>
      <small>只分享下方选中的原文片段。工友的回复可能引用这些内容。</small>
      {current && (
        <button type="button" onClick={() => change()}>
          清空背景
        </button>
      )}
      {!files.length && !picking && !!recent.length && (
        <details>
          <summary>近期群聊摘要 · 已选 {history.length} / 4</summary>
          {recent.map((row) => {
            const text = executionExcerpt(row.text, tableHistoryLimit)
            const name = `${(row.sender === 'user' ? '我' : chat.name(row.sender)).slice(0, 40)} · ${row.id}`
            const selected = history.some((item) => item.name === name && item.text === text)
            return (
              <label key={row.id}>
                <input
                  type="checkbox"
                  checked={selected}
                  disabled={!selected && history.length >= 4}
                  onChange={() => {
                    const items = selected
                      ? history.filter((item) => item.name !== name)
                      : [...history, { name, text }]
                    change(items.length ? { kind: 'history', recipients: members, items } : undefined)
                  }}
                />
                {name.split(' · ')[0]}
                <span>{text}</span>
              </label>
            )
          })}
        </details>
      )}
      {!history.length &&
        project &&
        (picking ? (
          <>
            <button type="button" onClick={() => pick(false)}>
              返回背景列表
            </button>
            <ProjectFiles
              channel={chat.channel}
              go={() => pick(false)}
              maxChars={tableFileLimit}
              addLabel="加入本轮背景"
              attach={({ name, text }) => {
                if (
                  !text?.trim() ||
                  !validAttachmentName(name) ||
                  files.length >= 3 ||
                  files.some((item) => item.name === name)
                )
                  throw Error('请选择不同名称的普通文本文件，最多 3 份。')
                change({
                  kind: 'files',
                  binding: project.id,
                  recipients: members,
                  items: [...files, { name, text }],
                })
              }}
            />
          </>
        ) : (
          <button type="button" disabled={files.length >= 3} onClick={() => pick(true)}>
            从已绑项目选择 · {files.length} / 3
          </button>
        ))}
      {current?.items.map(({ name, text }, index) => (
        <details key={name}>
          <summary>
            {current.kind === 'history' ? `发言 ${index + 1}` : name} · {text.length} 字
          </summary>
          <pre>{text}</pre>
          <button
            type="button"
            onClick={() => {
              const items = current.items.filter((_, i) => i !== index)
              change(items.length ? { ...current, items } : undefined)
            }}
          >
            移除片段
          </button>
        </details>
      ))}
    </section>
  )
}
