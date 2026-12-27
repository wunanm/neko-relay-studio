import { useEffect, useRef, useState } from 'react'
import { useDraft as usePicks, clearSent } from '../components/RichInput'
import type { CoreView } from '../components/CoreDesk'
import { Library, useLibrary } from '../components/Library'
import { loadRecord } from '../services/localHistory'
import { keyedRows } from '../viewValues'
import { ProjectFiles } from './ProjectFiles'
import { Sheet } from './Members'
import type { Chat, Materials } from './useChat'
import type { ModelCatalog } from '../types/relay'
import { WorkspaceContext } from './WorkspaceContext'
import './workspaceChannel.css'

type Props = { chat: Chat; view: CoreView; select: (items?: Materials) => void; catalog: ModelCatalog }
type ArchiveMessage = {
  name: string
  at: string
  text: string
  model?: string
  usage?: { input: number; output: number }
}

function Archive({ id }: { id: string }) {
  const [history, setHistory] = useState<ArchiveMessage[]>([])
  const [error, setError] = useState('')
  const [open, show] = useState(false)
  useEffect(() => {
    let disposed = false
    const key = `discussion:${id}`
    void loadRecord<ArchiveMessage[]>(key)
      .catch(() => JSON.parse(localStorage.getItem(key) ?? '[]'))
      .then((rows) => {
        if (!disposed && Array.isArray(rows))
          setHistory(rows.filter((row) => row && typeof row.text === 'string'))
      })
      .catch(() => {
        if (!disposed) setError('本机咨询记录暂时无法读取')
      })
    return () => {
      disposed = true
    }
  }, [id])
  if (error) return <small role="alert">{error}</small>
  if (!history.length) return null
  return (
    <>
      <button type="button" onClick={() => show(true)}>
        本机旧记录 · {history.length}
      </button>
      {open && (
        <Sheet title="本机旧记录 · 只读" close={() => show(false)}>
          <p>这些记录只在本机显示，不会带入会话。</p>
          <div className="n-history">
            {keyedRows(history).map(({ item, rowKey }) => (
              <article key={rowKey}>
                <small>
                  {String(item.name ?? '')} · {String(item.at ?? '')} {item.model && String(item.model)}
                </small>
                <pre>{item.text}</pre>
                {item.usage && (
                  <small>
                    输入 {String(item.usage.input)} · 输出 {String(item.usage.output)} Token
                  </small>
                )}
              </article>
            ))}
          </div>
        </Sheet>
      )}
    </>
  )
}

function IncomingReferences({ chat, id }: { chat: Chat; id: string }) {
  const [pending] = usePicks(id)
  const { draft, change, ready, attachMany, warn, loadingFile } = chat
  const applied = useRef<typeof pending>()
  useEffect(() => {
    if (!ready || loadingFile || applied.current === pending || (!pending.text && !pending.images.length))
      return
    const quote = pending.text
      .split('\n')
      .map((line) => `> ${line}`)
      .join('\n')
    const text = [draft.text, quote].filter(Boolean).join('\n')
    if (text.length > 32000) {
      warn('加入引用后草稿超过 32000 字，请先缩短内容。')
      return
    }
    try {
      if (pending.images.length)
        attachMany(pending.images.map((image, index) => ({ image, name: `preview-${index + 1}.png` })))
      applied.current = pending
      change({ ...draft, text })
      clearSent(id, pending)
    } catch (error) {
      warn((error as Error).message)
    }
  }, [ready, loadingFile, id, pending, draft, change, attachMany, warn])
  return null
}

function Amend({ chat, view }: Pick<Props, 'chat' | 'view'>) {
  const state = view.task.orchestration
  const [editor, set] = useState<{ note: string; version: string }>()
  const [busy, lock] = useState(false)
  const [error, fail] = useState('')
  if (
    !state.plan ||
    ![
      'awaiting_approval',
      'awaiting_test',
      'needs_revision',
      'awaiting_merge_approval',
      'awaiting_selection',
    ].includes(state.status)
  )
    return null
  const cap = state.policy.budgets.maxCalls
  const maxCalls = Math.max(
    cap,
    state.invocations.filter((call) => call.reason !== 'INTENT_INTERRUPTED').length + state.plan.nodes.length
  )
  const stale = editor?.version !== view.task.updatedAt
  const disabled = busy || !chat.online || chat.active || view.observation !== 'live'
  const close = () => {
    if (!busy) set(undefined)
  }
  async function submit() {
    if (!editor?.note.trim() || stale || disabled) return
    lock(true)
    fail('')
    try {
      await view.amend(editor.note.trim(), maxCalls)
      if (editor.note.trim() === chat.draft.text.trim()) chat.clearDraft()
      set(undefined)
      chat.openDrawer('relay')
    } catch (error) {
      fail((error as Error).message)
    } finally {
      lock(false)
    }
  }
  return (
    <>
      <button
        type="button"
        className="amend-open"
        disabled={disabled}
        onClick={() => {
          set({ note: chat.draft.text, version: view.task.updatedAt })
          fail('')
        }}
      >
        补充到任务
      </button>
      {editor && (
        <Sheet title={`补充到任务 · 计划 v${state.planVersion + 1}`} close={close}>
          <textarea
            aria-label="补充需求"
            rows={4}
            maxLength={4000}
            value={editor.note}
            onChange={(event) => set({ ...editor, note: event.target.value })}
          />
          <p>保留原成员、文件范围与验收测试。生成新计划后需重新确认，原候选保留在历史中。</p>
          <ol>
            {state.plan.nodes.map((node) => (
              <li key={node.id}>
                {node.goal} {node.writeScope.join(' · ')}
              </li>
            ))}
          </ol>
          <p>
            调用上限 {cap} {cap !== maxCalls && `→ ${maxCalls}`} 次，费用和 Token 上限不变。
          </p>
          {(stale || error) && <p role="alert">{stale ? '任务已变化，请关闭并重新核对。' : error}</p>}
          <button
            type="button"
            className="n-primary"
            disabled={stale || disabled || !editor.note.trim()}
            onClick={submit}
          >
            生成待确认计划
          </button>
        </Sheet>
      )}
    </>
  )
}

export function WorkspaceTools({ chat, view, select, catalog }: Props) {
  const { id, workspacePath, updatedAt } = view.task
  const [opened, show] = useState<'library' | 'files'>()
  const close = () => show(undefined)
  const lib = useLibrary(workspacePath, id)
  const attach = useRef<((files: File[]) => void) | null>(null)
  const { target, base, materials } = chat
  const { selected, busy } = lib
  useEffect(() => {
    if (!materials) return
    const unchanged =
      selected.length === materials.ids.length &&
      selected.every((row, index) => row.id === materials.ids[index])
    if (busy || !unchanged) select()
  }, [materials, selected, busy, select])
  const allow =
    target &&
    base &&
    !chat.direct &&
    !chat.auto &&
    !chat.multiple &&
    !chat.attachment &&
    !chat.thread &&
    !chat.draft.quote &&
    !chat.draft.resolveRound &&
    !chat.draft.handoff &&
    !chat.low &&
    !chat.exploration
  return (
    <div className="n-task-tools">
      <IncomingReferences chat={chat} id={id} />
      <Archive id={id} />
      {view.task.orchestration.project && (
        <button type="button" onClick={() => show('files')}>
          引用项目文件
        </button>
      )}
      <button type="button" onClick={() => show('library')}>
        资料库
      </button>
      <Amend chat={chat} view={view} />
      <WorkspaceContext chat={chat} view={view} selected={selected} catalog={catalog} />
      {materials && (
        <button type="button" onClick={() => select()}>
          取消本次资料 · {materials.ids.length} 份
        </button>
      )}
      {chat.invalidMaterials && <strong role="alert">资料引用条件已变，请取消后重新选择。</strong>}
      {opened === 'files' && (
        <Sheet drawer title="引用项目文件" close={close}>
          <ProjectFiles channel={chat.channel} taskId={id} go={close} attach={chat.attach} />
        </Sheet>
      )}
      {opened === 'library' && (
        <Sheet title="本次引用资料" close={close}>
          <div className="n-task-library">
            <Library lib={lib} attach={attach} disabled={chat.active} />
          </div>
          <p>
            {chat.direct || chat.thread
              ? '资料引用仅限群任务主会话，私聊和话题暂不支持。'
              : allow && target
                ? `只在本次咨询中发送给 ${chat.name(target)}，不自动附带任务记录。可单独勾选附当前任务。`
                : '请先在主会话单独点名一位工友，取消接力、附件及引用。'}
          </p>
          <button
            type="button"
            className="n-primary"
            disabled={!allow || !lib.ids.length || lib.busy || chat.active}
            onClick={() => {
              if (!allow || !target || !base) return
              select({
                id,
                ids: lib.ids,
                updatedAt,
                target,
                key: base.key,
                revision: chat.channel.revision,
                consume: () => {
                  select()
                  lib.sent()
                },
              })
              close()
            }}
          >
            本次附加 {lib.ids.length} 份资料
          </button>
        </Sheet>
      )}
    </div>
  )
}
