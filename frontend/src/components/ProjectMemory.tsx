import { focusOnOpen } from '../viewValues'
import { useCommittedCallback } from '../services/useCommittedCallback'
import { useEffect, useRef, useState } from 'react'
import { Bookmark, Check, ChevronDown, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { core, learningChanges, type MemoryBook, type Recall, type Task } from '../services/core'
import './TaskStudio.css'

type Draft = { text: string; id?: string }
type Options = { active: boolean; workspace: string; task?: Task; command?: string }
const describe = (e: unknown) => (e instanceof Error ? e.message : '无法读取项目记忆')

// Keep lexical matching available during inference and offline model failures.
const topics = [
  /手机|移动端|窄屏|响应式|mobile/,
  /无障碍|可访问性|键盘|焦点|a11y/,
  /主题|配色|颜色|色板|样式|css/,
  /打包|安装包|发布|构建|build/,
  /单测|测试|回归|验收|pytest|vitest/,
  /接口|请求|响应体|\bapi\b/,
]
function terms(text: string) {
  const value = text.normalize('NFKC').toLowerCase()
  const words = new Set(value.match(/[a-z][a-z0-9_+-]+/g) ?? [])
  for (const run of value.match(/[\p{Script=Han}]+/gu) ?? []) {
    for (let i = 1; i < run.length; i++) words.add(run.slice(i - 1, i + 1))
  }
  for (const common of [
    '使用',
    '项目',
    '保持',
    '优先',
    '需要',
    '修改',
    '实现',
    '这个',
    '进行',
    '不要',
    '必须',
    '功能',
  ])
    words.delete(common)
  topics.forEach((pattern, i) => {
    if (pattern.test(value)) words.add(`#${i}`)
  })
  return words
}
function related(command: string, book?: MemoryBook, recall?: Recall) {
  if (!command.trim() || !book?.notes.length) return []
  const text = command.slice(0, 4000).normalize('NFKC').toLowerCase()
  const query = terms(text)
  return book.notes
    .map((n) => {
      const hint = book.hints
        ?.filter((h) => h.id === n.id && h.words.some((w) => text.includes(w)))
        .sort((a, b) => b.selected / b.total - a.selected / a.total)[0]
      const overlap = [...terms(n.text)].reduce((s, w) => s + (query.has(w) ? 1 : 0), 0)
      const hit = recall?.matches.find((m) => m.id === n.id)
      const similarity = hit?.relevance ?? hit?.similarity
      return {
        id: n.id,
        hint,
        similarity,
        score: Math.min(4, overlap) + (hint ? 2 + hint.selected / hint.total : 0) + (similarity ?? 0) * 5,
      }
    })
    .filter((n) => n.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 2)
}

export function useProjectMemory({ active, workspace, task, command = '' }: Options) {
  const scope = active && workspace ? JSON.stringify([workspace, task?.id]) : ''
  const [loaded, setLoaded] = useState<{ scope: string; book: MemoryBook }>()
  const [picked, select] = useState<string[]>([])
  const [draft, edit] = useState<Draft>()
  const [remove, ask] = useState('')
  const [message, notify] = useState('')
  const [problem, fail] = useState('')
  const [busy, lock] = useState(false)
  const [open, toggle] = useState(false)
  const [search, setSearch] = useState('')
  const [result, setResult] = useState<{ book: MemoryBook; query: string; data: Recall }>()
  const pending = useRef(0)
  const book = loaded?.scope === scope ? loaded.book : undefined
  const notes = book?.notes ?? []
  const ids = notes.filter((n) => picked.includes(n.id)).map((n) => n.id)
  const query = ((open && search.trim()) || command).trim().slice(0, 4000)
  const recall = result && result.book === book && result.query === query ? result.data : undefined
  useEffect(() => {
    if (!book?.notes.length || !query || !scope) return
    let current = true
    const timer = setTimeout(async () => {
      const data = await core
        .recall(workspace, book.version, query)
        .catch((): Recall => ({ status: 'unavailable', matches: [] }))
      if (current) setResult({ book, query, data })
    }, 450)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [workspace, scope, query, book])
  const matches = related(query, book, recall)
  const recommended = matches.map((m) => m.id)
  const displayed = [...notes].sort(
    (a, b) =>
      (matches.find((m) => m.id === b.id)?.score ?? 0) - (matches.find((m) => m.id === a.id)?.score ?? 0)
  )
  const selection = !task && book && ids.length ? { version: book.version, ids } : undefined

  async function change(action: 'list' | 'save' | 'forget', item?: Partial<Draft>, refreshHints = false) {
    if (!scope) return
    const seq = ++pending.current
    lock(true)
    fail('')
    notify('')
    try {
      const next = await core.memory({
        workspacePath: workspace,
        action,
        version: book?.version,
        ...item,
        ...(task && action === 'save' && !item?.id ? { taskId: task.id } : {}),
      })
      if (seq !== pending.current) return
      if (refreshHints) {
        setLoaded((prev) =>
          prev?.scope === scope && prev.book.version === next.version ? { scope, book: next } : prev
        )
        return
      }
      setLoaded({ scope, book: next })
      if (action === 'list') select([])
      else {
        select((prev) => prev.filter((id) => id !== item?.id))
        notify(
          action === 'forget'
            ? '已从今后的项目记忆移除'
            : item?.id
              ? '约定已更新'
              : task
                ? '已采纳到项目记忆'
                : '已保存。勾选后才会用于本次任务。'
        )
      }
      ask('')
      edit(undefined)
    } catch (e) {
      if (seq === pending.current) fail(describe(e))
    } finally {
      if (seq === pending.current) lock(false)
    }
  }
  const hasTask = !!task
  const changeEvent = useCommittedCallback(change)
  useEffect(() => {
    ++pending.current
    setSearch('')
    setResult(undefined)
    toggle(false)
    setLoaded(undefined)
    select([])
    ask('')
    edit(undefined)
    fail('')
    notify('')
    lock(false)
    if (!scope || hasTask) return
    const ticket = pending.current
    const timer = setTimeout(() => {
      if (ticket === pending.current) void changeEvent('list')
    }, 280)
    return () => {
      clearTimeout(timer)
      pending.current++
    }
  }, [changeEvent, hasTask, scope])
  useEffect(() => {
    if (!scope || hasTask) return
    const refresh = () => {
      setLoaded((prev) => prev && { ...prev, book: { ...prev.book, hints: undefined } })
      if (!busy && book) void changeEvent('list', undefined, true)
    }
    learningChanges.addEventListener('change', refresh)
    return () => learningChanges.removeEventListener('change', refresh)
  }, [changeEvent, hasTask, scope, busy, book])

  const ideas = task
    ? [
        ...new Set(
          [
            ...(task.orchestration.planning?.acceptance ?? []),
            ...task.command
              .split(/[\n。]+/)
              .filter((s) => /约定|优先|沿用|禁止|必须|保持|遵循|使用|避免/.test(s)),
          ]
            .map((s) => s.trim())
            .filter((s) => s && s.length <= 400 && !notes.some((n) => n.text === s))
        ),
      ].slice(0, 3)
    : []
  function begin(next: Draft) {
    edit(next)
    ask('')
    fail('')
    notify('')
  }
  const renderNsTools = () => (
    <div className="ns-tools">
      {book && (
        <button
          type="button"
          disabled={busy || !!draft || notes.length >= 64}
          onClick={() => begin({ text: '' })}
        >
          <Plus size={14} />
          添加约定
        </button>
      )}
      {!task && !!notes.length && (notes.length <= 8 || !!ids.length) && (
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            select(ids.length === notes.length || notes.length > 8 ? [] : notes.map((n) => n.id))
          }
        >
          {ids.length === notes.length || notes.length > 8 ? '清空选择' : '本次使用全部'}
        </button>
      )}
      {!task && !!recommended.length && (
        <button
          type="button"
          disabled={
            busy || recommended.every((id) => ids.includes(id)) || new Set([...ids, ...recommended]).size > 8
          }
          onClick={() => select([...new Set([...ids, ...recommended])])}
        >
          勾选推荐
        </button>
      )}
      <button type="button" disabled={busy} title="刷新并清空本次选择" onClick={() => void change('list')}>
        <RefreshCw size={13} />
        刷新
      </button>
      {book && (
        <small>
          已存 {notes.length} / 64{!task && ` · 已选 ${ids.length} / 8`}
        </small>
      )}
    </div>
  )
  const renderOrcaNsSearch = () => (
    <>
      <input
        type="search"
        className="orca-input ns-search"
        aria-label="搜索项目记忆"
        value={search}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.preventDefault()
        }}
        onChange={(e) => setSearch(e.target.value)}
        placeholder={command ? '按当前需求推荐，也可输入其他意思查找' : '用自己的话查找相关约定'}
      />
      {query && (
        <small aria-live="polite" aria-atomic="true">
          {!recall
            ? '正在本机匹配记忆…'
            : recall.status === 'ready'
              ? '本机语义检索 · 已索引 ' +
                recall.indexed +
                ' 条 · ' +
                (recall.matches.length ? `语义相关 ${recall.matches.length} 条` : '暂无明显语义匹配')
              : recall.status === 'paused'
                ? '学习已暂停，使用关键词匹配'
                : recall.status === 'stale'
                  ? '约定已更新，请刷新项目记忆'
                  : '语义模型暂不可用，使用关键词匹配'}
        </small>
      )}
    </>
  )
  const renderPanel = () => (
    <summary>
      <Bookmark size={15} />
      项目记忆
      <small>
        {!scope
          ? '先选择目录'
          : busy
            ? '同步中…'
            : task
              ? '采纳与管理'
              : ids.length
                ? `本次使用 ${ids.length} 条`
                : recommended.length
                  ? `推荐 ${recommended.length} 条`
                  : notes.length
                    ? `${notes.length} 条待选`
                    : '按项目保存约定'}
      </small>
      <ChevronDown size={14} />
    </summary>
  )
  const panel = (
    <details
      className="ns-memory"
      open={open}
      onToggle={(e) => {
        toggle(e.currentTarget.open)
        if (!e.currentTarget.open) setSearch('')
        if (e.currentTarget.open && scope && !book && !busy) void change('list')
      }}
    >
      {renderPanel()}
      {scope && open && (
        <div className="ns-book">
          <p>
            {task
              ? '新约定供以后同目录的任务选用。当前任务仍使用创建时的内容。'
              : '仅勾选的约定会发给本次成员，每次最多 8 条。语义检索在本机进行。'}
          </p>
          {!!notes.length && renderOrcaNsSearch()}
          {matches.map(
            ({ id, hint }) =>
              hint && (
                <p key={id}>
                  同主题最近 {hint.total} 个通过验收的任务里，你有 {hint.selected} 次选了「
                  {notes.find((n) => n.id === id)?.text}」。
                </p>
              )
          )}
          {renderNsTools()}
          {!!ideas.length && book && !draft && (
            <div className="ns-ideas">
              <small>从本次需求与验收条件中选择一句，编辑后采纳</small>
              {ideas.map((idea) => (
                <button
                  type="button"
                  key={idea}
                  disabled={busy || notes.length >= 64}
                  onClick={() => begin({ text: idea })}
                >
                  <Plus size={13} />
                  {idea}
                </button>
              ))}
            </div>
          )}
          {draft && (
            <div className="ns-edit">
              <textarea
                ref={focusOnOpen}
                rows={3}
                className="orca-input"
                aria-label="项目约定内容"
                maxLength={400}
                placeholder="例如，界面沿用现有主题，按钮支持键盘操作"
                value={draft.text}
                onChange={(e) => edit({ ...draft, text: e.target.value })}
              />
              <div className="ns-tools">
                <small>{draft.text.length} / 400</small>
                <button type="button" disabled={busy} onClick={() => edit(undefined)}>
                  取消编辑
                </button>
                <button
                  type="button"
                  className="ns-save"
                  disabled={busy || !draft.text.trim()}
                  onClick={() => void change('save', draft)}
                >
                  <Check size={14} />
                  {draft.id ? '保存修改' : '采纳到项目记忆'}
                </button>
              </div>
            </div>
          )}
          {problem && <p role="alert">{problem}</p>}
          {message && (
            <p aria-live="polite" aria-atomic="true">
              {message}
            </p>
          )}
          {book && !notes.length && !draft && !ideas.length && (
            <small>还没有保存约定。可以记录代码风格、测试方式或交付要求。</small>
          )}
          <div className="ns-note-list">
            {displayed.map((n) => (
              <div className="ns-note" key={n.id}>
                <div className="ns-note-body">
                  {!task && (
                    <input
                      aria-label={n.text}
                      type="checkbox"
                      checked={ids.includes(n.id)}
                      disabled={busy || (!ids.includes(n.id) && ids.length >= 8)}
                      onChange={(e) =>
                        select(e.target.checked ? [...ids, n.id] : ids.filter((id) => id !== n.id))
                      }
                    />
                  )}
                  <span>
                    {n.text}
                    <small>
                      {recall?.matches.some((m) => m.id === n.id) ? (
                        <b className="ns-related">语义相关 · </b>
                      ) : (
                        recommended.includes(n.id) && <b className="ns-related">本机推荐 · </b>
                      )}
                      {n.source} · {new Date(n.at).toLocaleDateString()}
                    </small>
                  </span>
                </div>
                {remove === n.id ? (
                  <div className="ns-tools">
                    <button type="button" disabled={busy} onClick={() => ask('')}>
                      保留
                    </button>
                    <button type="button" disabled={busy} onClick={() => void change('forget', { id: n.id })}>
                      确认移除
                    </button>
                  </div>
                ) : (
                  <div className="ns-tools">
                    <button
                      type="button"
                      aria-label={`编辑约定 ${n.text}`}
                      disabled={busy || !!draft}
                      onClick={() => begin({ text: n.text, id: n.id })}
                    >
                      <Pencil size={14} />
                    </button>
                    <button
                      type="button"
                      aria-label={`移除约定 ${n.text}`}
                      disabled={busy || !!draft}
                      onClick={() => ask(n.id)}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </details>
  )
  return { panel, selection, busy: busy && !!book }
}

export function TaskMemory({ task, online }: { task: Task; online: boolean }) {
  const memory = useProjectMemory({ active: online, workspace: task.workspacePath, task })
  const saved = task.orchestration.memory
  const reminders = task.orchestration.attempts.filter((a) => a.lesson && a.startedAt)
  return (
    <div className="ns-remember">
      {!!reminders.length && (
        <details className="ns-snapshot">
          <summary>本次自查提醒 · {reminders.length} 条</summary>
          <ul>
            {reminders.map((a) => (
              <li key={a.id}>
                {a.displayName || a.agentId} · {a.lesson?.text}
                <small>
                  同项目近 {a.lesson?.tasks} 个同类任务中出现过 {a.lesson?.failures} 次
                </small>
              </li>
            ))}
          </ul>
        </details>
      )}
      {saved && (
        <details className="ns-snapshot" open={task.orchestration.status === 'awaiting_approval'}>
          <summary>本次采用的约定 · {saved.notes.length} 条</summary>
          <ul>
            {saved.notes.map((n) => (
              <li key={n.id}>{n.text}</li>
            ))}
          </ul>
        </details>
      )}
      {online && memory.panel}
    </div>
  )
}
