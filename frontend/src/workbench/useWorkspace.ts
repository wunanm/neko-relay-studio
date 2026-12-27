import { uiPreferences } from '../services/uiPreferences'
import { useOnChange } from '../useOnChange'
import type { PhoneScope } from '../types/phone'
import { useRecycle } from '../channels/RecycleBin'
import type { Summary } from '../services/core'
import { useSceneSelection } from '../components/SceneGallery'
import { rememberTerminal } from '../services/terminalPosition'
import { useCallback, useEffect, useState } from 'react'
import type { InlineComment } from '../types/relay'
import { rowMeta } from '../components/taskRows'

import React from 'react'
import { useTaskSync } from './useTaskSync'
import { createProjectFilters } from './useProjectIndex'
import { useKeyboardShortcuts } from './useKeyboardShortcuts'
export type PaneTab = 'chat' | 'relay' | 'diff' | 'terminal' | 'files' | 'preview'
export type Workspace = ReturnType<typeof useWorkspace>
export function useWorkspace() {
  const [inbox, setInbox] = useState(
    () => !!window.desktopAPI?.isDesktop || new URLSearchParams(location.search).has('channels')
  )
  const [lastTerminal] = useState(() => uiPreferences.getItem('neko:last-terminal') || '')
  const [selectedId, setSelectedId] = useState<string>(
    () => lastTerminal || uiPreferences.getItem('neko:last-task') || ''
  )
  const [archiveOpened, setArchiveOpened] = useState(
    () => !inbox || (!!selectedId && !selectedId.startsWith('core-'))
  )
  useEffect(() => {
    if (!inbox) setArchiveOpened(true)
  }, [inbox])

  const {
    worker,
    health,
    catalog,
    tasks,
    textTasks,
    checking,
    backendOnline,
    stream,
    seenBackend,
    bridge,
    configured,
    isDesktopApp,
    refreshTextTasks,
    syncTextTask,
    refreshAll,
    registerCreatedTask,
  } = useTaskSync(archiveOpened)
  // A last-open terminal belongs to its task even if a different chat is newest.
  const [linkedTask, linkConversation] = useState<string | undefined>(lastTerminal || undefined)
  const [phoneScope, setPhoneScope] = useState<PhoneScope>()
  // Mount on first use and keep the draft when the dialog closes.
  const [modalOpen, setModalOpen] = useState<boolean>()
  const [startGroup, groupFirst] = useState(false)
  useEffect(() => {
    if (!inbox) groupFirst(false)
  }, [inbox])
  function newTask() {
    if (worker) {
      setModalOpen(true)
      return
    }
    linkConversation(undefined)
    groupFirst(true)
    setInbox(true)
  }
  const [starter, setStarter] = useState<{ id?: string; page?: boolean }>()
  const [pluginDraft, setPluginDraft] = useState('')
  const [filters] = useState(createProjectFilters)
  const [collapsed, collapse] = useState(() => window.matchMedia('(max-width: 1024px)').matches)
  const searchBox = useKeyboardShortcuts(inbox || !!modalOpen, collapse)
  const project = (dir = '') =>
    /[/\\]text-spaces[/\\]/.test(dir)
      ? '独立文本空间'
      : dir.split(/[\\/]/).filter(Boolean).at(-1) || dir || '未分组'
  const bin = useRecycle(!!health?.ok && !worker)
  const rows = React.useMemo(
    () =>
      [...tasks, ...textTasks]
        .filter((t) => !bin.removed.has(t.id))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    [tasks, textTasks, bin.removed]
  )
  useEffect(() => {
    const screen = window.matchMedia('(max-width: 1024px)')
    const resize = () => collapse(screen.matches)
    screen.addEventListener('change', resize)
    return () => screen.removeEventListener('change', resize)
  }, [])
  // Orca 极简分屏状态：单屏或左右双屏，各自独立标签与独立赛道视角
  const [fileTarget, focusFile] = useState<{
    task: string
    lane: string | null
    path: string
    attemptId?: string
  }>()
  const [rail, showRail] = useState(false)
  const [splitOpen, setSplitOpen] = useState<boolean>(false)
  useEffect(() => {
    const narrow = window.matchMedia('(max-width: 760px)')
    const singlePane = () => {
      if (narrow.matches) setSplitOpen(false)
    }
    narrow.addEventListener('change', singlePane)
    return () => narrow.removeEventListener('change', singlePane)
  }, [])
  const [leftTab, setLeftTab] = useState<PaneTab>(lastTerminal ? 'terminal' : 'relay')
  const [rightTab, setRightTab] = useState<PaneTab>('diff')
  const [leftLaneId, setLeftLaneId] = useState<string | null>(null)
  const [rightLaneId, setRightLaneId] = useState<string | null>(null)

  const [commentsByTask, setCommentsByTask] = useState<Record<string, InlineComment[]>>({})
  const scenes = useSceneSelection()
  const selected = rows.find((t) => t.id === selectedId) ?? rows[0]
  const activeTask = selected && 'stage' in selected ? selected : undefined
  const activeText = selected && 'status' in selected ? selected : undefined
  useEffect(() => {
    if (!selected || checking) return
    if (selected.id === selectedId)
      try {
        uiPreferences.setItem('neko:last-task', selected.id)
      } catch {}
    if (worker) rememberTerminal(activeText && leftTab === 'terminal' ? activeText.id : '')
  }, [activeText, selected, selectedId, checking, leftTab, worker])
  useEffect(() => {
    if (!checking && selected && selected.id !== selectedId) setSelectedId(selected.id)
  }, [checking, selected, selectedId])
  useOnChange(
    [activeTask?.id],
    useCallback(() => {
      setLeftLaneId(null)
      setRightLaneId(null)
    }, [])
  )
  const taskComments = selected ? commentsByTask[selected.id] || [] : []
  function openCreatedTask(created: Summary) {
    registerCreatedTask(created)
    setLeftTab('relay')
    setRightTab('diff')
    revealTask()
    setSelectedId(created.id)
    if (!worker) linkConversation(created.id)
  }
  function openCoreDiff(path: string, attemptId?: string, tab: PaneTab = 'diff') {
    if (!activeText) return
    focusFile({ task: activeText.id, lane: null, path, attemptId })
    if (splitOpen && leftTab === 'terminal') setRightTab(tab)
    else setLeftTab(tab)
  }
  const activeChip = selected && rowMeta(selected).chip
  const revealTask = filters.reveal
  return {
    worker,
    health,
    catalog,
    textTasks,
    checking,
    backendOnline,
    stream,
    seenBackend,
    bridge,
    configured,
    isDesktopApp,
    refreshTextTasks,
    syncTextTask,
    refreshAll,
    registerCreatedTask,
    linkedTask,
    linkConversation,
    phoneScope,
    setPhoneScope,
    inbox,
    setInbox,
    setSelectedId,
    modalOpen,
    setModalOpen,
    startGroup,
    newTask,
    starter,
    setStarter,
    pluginDraft,
    setPluginDraft,
    filters,
    collapsed,
    collapse,
    searchBox,
    project,
    bin,
    rows,
    fileTarget,
    focusFile,
    rail,
    showRail,
    splitOpen,
    setSplitOpen,
    leftTab,
    setLeftTab,
    rightTab,
    setRightTab,
    leftLaneId,
    setLeftLaneId,
    rightLaneId,
    setRightLaneId,
    commentsByTask,
    setCommentsByTask,
    scenes,
    selected,
    activeTask,
    activeText,
    taskComments,
    openCreatedTask,
    openCoreDiff,
    activeChip,
    revealTask,
  }
}
