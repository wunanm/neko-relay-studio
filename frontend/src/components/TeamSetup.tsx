import { useCallback } from 'react'
import { useOnChange } from '../useOnChange'
import { createContext, useContext, useEffect, useRef, useState } from 'react'
import { ChevronDown, Search, Users, FileCode2, Link2 } from 'lucide-react'
import { core, nameOf, type Agent, type Snippet, type Scan } from '../services/core'
import { SpeakerAvatar } from './NekoIcons'
import './TeamSetup.css'

const modes = { auto: '自动安排', count: '指定人数', fixed: '指定成员' }
const duties: Record<string, string> = {
  auto: '自动分配',
  frontend: '前端',
  backend: '后端',
  developer: '开发',
  architect: '架构设计',
  researcher: '调研',
  tester: '测试分析',
  integrator: '集成',
  reviewer: '独立审查',
}
export const dutyLabel = (role?: string) => (role ? (duties[role] ?? role) : '')
type Mode = keyof typeof modes

export function useTeamSettings(
  active: boolean,
  eligible: Agent[],
  excluded: string[],
  setExcluded: (ids: string[]) => void,
  engineering = false,
  visual = false,
  textOnly = false
) {
  const [mode, change] = useState<Mode>('auto')
  const [count, number] = useState<number>()
  const [parallel, setParallel] = useState<number>()
  const [limit, setLimit] = useState<number>()
  const [roles, setRoles] = useState<Record<string, string>>({})
  const [reserves, setReserves] = useState<string[]>([])
  const [editing, setEditing] = useState('')
  useEffect(() => {
    if (!active) {
      change('auto')
      number(undefined)
      setParallel(undefined)
      setLimit(undefined)
      setRoles({})
      setReserves([])
      setEditing('')
    }
  }, [active])
  const ids = eligible.map((a) => a.agentId)
  const members = ids.filter((id) => !excluded.includes(id))
  const alternates = reserves.filter((id) => ids.includes(id) && !members.includes(id))
  const size =
    mode === 'fixed'
      ? members.length
      : (count ?? Math.min(32, mode === 'count' ? Math.min(2, members.length) : members.length))
  const parallelism = parallel ?? Math.min(size, 2)
  const maxCalls =
    limit ?? Math.max(4, 2 + (engineering ? 6 : 3) * size + alternates.length + (visual ? 3 : 0))
  const fixed = Object.fromEntries(
    Object.entries(roles).filter(([id, r]) => mode === 'fixed' && members.includes(id) && r !== 'auto')
  )
  const reviewers = Object.values(fixed).filter((r) => r === 'reviewer').length
  const canPlan = eligible.some((a) => members.includes(a.agentId) && a.canPlan !== false)
  const resolveProblem = () => {
    return !Number.isInteger(parallelism) || parallelism < 1 || parallelism > size
      ? '并发人数不能超出团队规模。'
      : !Number.isInteger(maxCalls) || maxCalls < (mode === 'auto' ? 2 : size + 1) + Number(visual)
        ? '请为规划、执行和已选的验收步骤留足调用次数。'
        : ''
  }
  const problem =
    !size || !Number.isInteger(size) || size > 32 || size > members.length || size < 1
      ? '请增加可用成员或降低人数。每份计划最多 32 人。'
      : textOnly && mode !== 'auto' && size < 2
        ? '智能文本指定团队至少需要两位成员。'
        : !canPlan
          ? '需要一位支持规划的正式成员。'
          : reviewers > 1 || (reviewers && size < 2)
            ? '独立审查需要其他人交付，每组可选一位审查人。'
            : resolveProblem()
  function choose(id: string, backup = false) {
    const current = members.includes(id)
    setReserves(backup && !alternates.includes(id) ? [...reserves, id] : reserves.filter((x) => x !== id))
    setExcluded(backup || current ? [...new Set([...excluded, id])] : excluded.filter((x) => x !== id))
    setEditing('')
  }
  const amount = (title: string, value: number, max: number, set: (n: number | undefined) => void) => (
    <label>
      {title}
      <input
        className="orca-input"
        type="number"
        aria-label={title}
        min={1}
        max={max}
        value={value || ''}
        onChange={(e) => set(e.target.value ? Number(e.target.value) : 0)}
        onBlur={() => {
          if (!value) set(undefined)
        }}
      />
    </label>
  )
  const panel = (
    <section className="nt-team" aria-label="团队安排">
      <header>
        <Users size={15} />
        <strong>团队安排</strong>
        <small>
          {members.length} 位{mode === 'fixed' ? '正式成员' : '可选'}
          {alternates.length ? ` · ${alternates.length} 位候补` : ''}
        </small>
      </header>
      <fieldset className="nt-modes" aria-label="团队选择">
        {(Object.keys(modes) as Mode[]).map((key) => (
          <button
            type="button"
            key={key}
            aria-pressed={mode === key}
            onClick={() => {
              change(key)
              number(undefined)
              setEditing('')
            }}
          >
            {modes[key]}
          </button>
        ))}
      </fieldset>
      <div className="nt-people">
        {eligible.map((a) => {
          const id = a.agentId,
            selected = members.includes(id),
            backup = alternates.includes(id)
          return (
            <div key={id} className="nt-person">
              <button type="button" className="nt-name" aria-pressed={selected} onClick={() => choose(id)}>
                <SpeakerAvatar speaker={id} size={25} interactive={false} />
                {a.displayName ?? nameOf(id)}
                {!id.startsWith('neko:gemini-') && a.health?.remaining != null && (
                  <small>{a.health.remaining}%</small>
                )}
              </button>
              {mode === 'fixed' && selected && (
                <button
                  type="button"
                  aria-label={`设置${nameOf(id)}职责`}
                  className="nt-duty"
                  aria-expanded={editing === id}
                  onClick={() => setEditing(editing === id ? '' : id)}
                >
                  {duties[roles[id] || 'auto']} <ChevronDown size={12} />
                </button>
              )}
              {!a.explicit && a.canPlan !== false && (
                <button
                  type="button"
                  className="nt-reserve"
                  aria-label={`${nameOf(id)}候补`}
                  aria-pressed={backup}
                  onClick={() => choose(id, true)}
                >
                  候补
                </button>
              )}
              {editing === id && (
                <div className="ct-filters nt-roles">
                  {Object.entries(duties).map(([r, label]) => (
                    <button
                      type="button"
                      key={r}
                      aria-pressed={(roles[id] ?? 'auto') === r}
                      onClick={() => {
                        setRoles({ ...roles, [id]: r })
                        setEditing('')
                      }}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )
        })}
      </div>
      <div className="nt-limits">
        {mode !== 'fixed' &&
          amount(mode === 'count' ? '正式人数' : '人数上限', size, Math.min(32, members.length), number)}
        {amount('同时执行', parallelism, size, setParallel)}
        {amount('调用上限', maxCalls, 10000, setLimit)}
      </div>
      <small>
        {mode === 'auto'
          ? '实际人数由规划决定，简单任务可单人完成。'
          : mode === 'count'
            ? `从勾选范围中选出恰好 ${size} 人。`
            : '每位勾选成员都将承担一个分工。'}
        {alternates.length ? '仅已选候补可在成员不可用时接手。' : '候补可在额度不足时接手，不占正式名额。'}
        规划和返工均计入调用。
      </small>
      {problem && <p role="alert">{problem}</p>}
    </section>
  )
  function replace(before: string, next: string) {
    const swap = (id: string) => (id === before ? next : id)
    setExcluded(excluded.map(swap))
    setReserves(reserves.map(swap))
    setEditing('')
    setRoles(Object.fromEntries(Object.entries(roles).map(([id, role]) => [swap(id), role])))
  }
  return {
    replace,
    panel,
    problem,
    maxCalls,
    settings: { mode, size, parallelism, roles: fixed, alternates },
    pool: [...members, ...alternates],
  }
}

type Selection = { scan: Scan; ids: string[]; toggle: (file: string) => void }
const Matches = createContext<Selection | null>(null)
function CodeMatches() {
  const v = useContext(Matches)
  if (!v) return null
  const { scan, ids, toggle } = v
  return (
    <div className="nt-results">
      <small>
        已检索 {scan.visited} / {scan.total} 个源文件 · 选中 {ids.length} 个片段
      </small>
      {!scan.items.length && <p>没有找到匹配内容。可以更换关键词或用 @ 直接引用文件。</p>}
      {scan.items.map((row) => (
        <div key={row.file} className="nt-result">
          <input
            type="checkbox"
            aria-label={`引用 ${row.file}`}
            checked={ids.includes(row.file)}
            onChange={() => toggle(row.file)}
          />
          <details>
            <summary>
              {row.file}{' '}
              <small>
                L{row.line} · {row.reason}
              </small>
            </summary>
            {!!row.dependencies.length && (
              <small>
                <Link2 size={12} /> 依赖 {row.dependencies.join('、')}
              </small>
            )}
            <pre>{row.text}</pre>
          </details>
        </div>
      ))}
    </div>
  )
}
export function useProjectContext(active: boolean, workspace: string, command: string) {
  const [keywords, setKeywords] = useState('')
  const [scan, update] = useState<Scan>()
  const [ids, select] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, fail] = useState('')
  const rev = useRef(0)
  useOnChange(
    [workspace, active],
    useCallback(() => {
      rev.current++
      update(undefined)
      select([])
      setBusy(false)
      fail('')
      setKeywords('')
    }, [])
  )
  async function search() {
    const key = ++rev.current
    setBusy(true)
    fail('')
    update(undefined)
    select([])
    try {
      const result = await core.explore(workspace, keywords.trim() || command)
      if (key !== rev.current) return
      update(result)
      select(result.items.map((item) => item.file))
    } catch (e) {
      if (key === rev.current) fail((e as Error).message)
    } finally {
      if (key === rev.current) setBusy(false)
    }
  }
  const toggle = (file: string) =>
    select((prev) => (prev.includes(file) ? prev.filter((p) => p !== file) : [...prev, file]))
  const snippets =
    scan?.items
      .filter((row) => ids.includes(row.file))
      .map(({ file, start, hash }: Snippet) => ({ file, start, hash })) ?? []
  const panel = (
    <details className="nt-project">
      <summary>
        <FileCode2 size={15} />
        项目理解
        <small>{snippets.length ? `已选 ${snippets.length} 个片段` : '按需检索代码和依赖'}</small>
      </summary>
      <div className="nt-query">
        <input
          type="search"
          className="orca-input"
          placeholder="默认按需求检索，也可输入函数名或路径"
          value={keywords}
          onChange={(e) => setKeywords(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              void search()
            }
          }}
        />
        <button
          type="button"
          className="btn-orca"
          disabled={busy || !workspace || !(keywords.trim() || command.trim())}
          onClick={search}
        >
          <Search size={13} />
          {busy ? '检索中…' : '本地检索'}
        </button>
      </div>
      <small>检索在本机完成。生成计划时发送勾选片段、@ 文件、所选资料及图片，引用不授予写入权限。</small>
      {error && <p role="alert">{error}</p>}
      {scan && (
        <Matches.Provider value={{ scan, ids, toggle }}>
          <CodeMatches />
        </Matches.Provider>
      )}
    </details>
  )
  return { panel, busy, snippets }
}
