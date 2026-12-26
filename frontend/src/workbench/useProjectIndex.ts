import { useCallback, useState, useSyncExternalStore } from 'react'
import { useOnChange } from '../useOnChange'
import { core, nameOf } from '../services/core'
import type { TaskRow } from '../components/taskRows'
import { uiPreferences } from '../services/uiPreferences'

// A workspace owns its search state. Only the mounted sidebar observes typing
// or runs a body search. Switching to the conversation keeps filters intact.
export function createProjectFilters() {
  let snapshot = { query: '', scope: '全部', folds: [] as string[], bodySearch: false }
  const listeners = new Set<() => void>()
  function change(update: Partial<typeof snapshot>) {
    snapshot = { ...snapshot, ...update }
    for (const notify of listeners) notify()
  }
  return {
    subscribe(notify: () => void) {
      listeners.add(notify)
      return () => {
        listeners.delete(notify)
      }
    },
    read: () => snapshot,
    search: (query: string) => change({ query }),
    filter: (scope: string) => change({ scope }),
    fold: (edit: (previous: string[]) => string[]) => change({ folds: edit(snapshot.folds) }),
    setBodySearch: (bodySearch: boolean) => change({ bodySearch }),
    reveal: () => change({ query: '', scope: '全部', folds: [] }),
  }
}
export function useProjectIndex(filters: ReturnType<typeof createProjectFilters>, rows: TaskRow[]) {
  const state = useSyncExternalStore(filters.subscribe, filters.read)
  const { query, scope, bodySearch } = state
  const [matches, setMatches] = useState<Map<string, { source: string; snippet: string }>>(new Map())
  const [searchStatus, setSearchStatus] = useState('')
  const [saved, markSaved] = useState<string[]>(() => {
    try {
      const ids = JSON.parse(uiPreferences.getItem('neko:archived') || '[]')
      return Array.isArray(ids) ? ids : []
    } catch {
      return []
    }
  })
  const revision = rows[0]?.updatedAt
  useOnChange(
    [revision],
    useCallback(() => {
      setMatches(new Map())
      setSearchStatus('')
      if (!bodySearch || !query.trim()) return
      let stale = false
      setSearchStatus('正在检索…')
      const timer = setTimeout(
        () =>
          core
            .searchText(query.trim())
            .then((r) => {
              if (!stale) {
                setMatches(new Map(r.matches.map((m) => [m.id, m])))
                setSearchStatus('')
              }
            })
            .catch(() => {
              if (!stale) setSearchStatus('正文检索失败，请检查连接或缩短关键词。')
            }),
        220
      )
      return () => {
        stale = true
        clearTimeout(timer)
      }
    }, [query, bodySearch])
  )
  const groups = new Map<string, TaskRow[]>()
  for (const t of rows) {
    const archived =
      'status' in t ? ['completed', 'cancelled', 'rejected'].includes(t.status) : t.stage === 'APPROVED'
    const matchesScopeArchivedSaved = () =>
      (scope === '活动' && (archived || saved.includes(t.id))) ||
      (scope === '已完成' && ('status' in t ? t.status !== 'completed' : t.stage !== 'APPROVED')) ||
      (scope === '我归档的' && !saved.includes(t.id))
    if (matchesScopeArchivedSaved()) continue
    if (query) {
      const resolveMembers = () =>
        'status' in t
          ? (t.teamIds ?? ([t.author, t.reviewer].filter(Boolean) as string[]))
          : (t.team?.members ?? [])
      const members = resolveMembers()
      if (
        !matches.has(t.id) &&
        ![t.title, t.workspacePath, t.id, ...members, ...members.map(nameOf)]
          .join(' ')
          .toLowerCase()
          .includes(query.trim().toLowerCase())
      )
        continue
    }
    const group = /[/\\]text-spaces[/\\]/.test(t.workspacePath) ? '独立文本空间' : t.workspacePath
    const existing = groups.get(group) || []
    existing.push(t)
    groups.set(group, existing)
  }

  return { ...state, matches, searchStatus, setSearchStatus, saved, markSaved, groups }
}
