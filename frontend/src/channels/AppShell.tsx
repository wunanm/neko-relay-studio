import { uiPreferences } from '../services/uiPreferences'
import { ChannelTask, type ChannelTaskDraft } from './ChannelTask'
import type { PhoneScope } from '../types/phone'
import { useRelayState } from '../services/relayState'
import { migratePreferences } from './migratePreferences'
import { ChannelSidebar, Portrait } from './ChannelSidebar'
import { TaskList } from './TaskList'
import type { Bin } from './RecycleBin'
import { Pin, PinOff } from 'lucide-react'
import { lazy, Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { rememberTerminal } from '../services/terminalPosition'
import { useProjectNavigation } from './useProjectNavigation'
import type { Workspace } from '../workbench/useWorkspace'
import { channelSessionStore } from './channelSessionStore'
import { workbenchPaneStore } from './workbenchPaneStore'
import {
  AtSign,
  ChevronRight,
  Files,
  LayoutPanelLeft,
  MessagesSquare,
  Plus,
  RefreshCw,
  Search,
  Users,
  X,
} from 'lucide-react'
import { SpeakerAvatar, SceneArt } from '../components/NekoIcons'
import { coreLabel, taskSummary, type Summary } from '../services/core'
import {
  channels,
  memberName,
  avatar,
  option,
  seat,
  type Channel,
  type Person,
  type Hit,
  type Desk,
  type Seat,
  type Panel,
} from './api'
import { ExperimentalBadge, Members } from './Members'
import { Conversation, type Consultations } from './Conversation'
import './shell.css'

const ProjectIndex = lazy(() => import('../workbench/TaskSidebar').then((m) => ({ default: m.TaskSidebar })))
const ProjectRecord = lazy(() => import('../workbench/TaskPanel').then((m) => ({ default: m.TaskPanel })))

type Props = {
  onPhoneScope?: (scope?: PhoneScope) => void
  progressPanel: Panel
  library: { id: string; workspacePath: string }[]
  bin: Bin
  services: React.ReactNode
  workspace: Workspace
  history: Summary[]
  online: boolean
  created: (task: Summary) => void
}
const sort = (rows: Channel[]) =>
  [...rows].sort((previous, next) => next.updated.localeCompare(previous.updated))
function remember(id: string) {
  uiPreferences.setItem('neko:last-channel', id)
}
function last() {
  return uiPreferences.getItem('neko:last-channel') || ''
}
function ChannelArt({ channel: roomChannel, people }: { channel: Channel; people: Person[] }) {
  const group = roomChannel.members.length > 1
  return (
    <span className={`n-avatars${group ? ' n-many' : ''}`}>
      {roomChannel.members.length ? (
        roomChannel.members.slice(0, 4).map((member) => (
          <span key={member.id}>
            <SpeakerAvatar
              speaker={avatar(
                member.id,
                option(
                  people.find((person) => person.id === member.id),
                  member
                )
              )}
              size={group ? 18 : 38}
              interactive={false}
              ring={false}
            />
          </span>
        ))
      ) : (
        <Files size={19} />
      )}
    </span>
  )
}
export default function AppShell({
  onPhoneScope,
  progressPanel,
  bin,
  library,
  services,
  workspace,
  history,
  online,
  created,
}: Props) {
  const { inbox, startGroup, linkedTask, collapse, setInbox, setSelectedId } = workspace
  const catalog = !inbox
  const [sessions] = useState(() => channelSessionStore(last()))
  const { list, team, select, setGuides } = sessions
  const { stored, people, id, guides } = useSyncExternalStore(sessions.subscribe, sessions.read)
  const [pane] = useState(() =>
    workbenchPaneStore(linkedTask, Number(uiPreferences.getItem('neko:pane-percent')) || 50)
  )
  const { openDrawer } = pane
  const { drawer, currentJob, previewJob } = useSyncExternalStore(pane.subscribe, pane.read)
  const [checks, setChecks] = useState<Record<string, string | null>>({})
  async function inspect(id: string) {
    if (checks[id] === null) return
    setChecks((old) => ({ ...old, [id]: null }))
    const result = await channels
      .detect(id)
      .then((response) => response.result)
      .catch((error: Error) => error.message)
    setChecks((old) => ({ ...old, [id]: result }))
  }
  function connections() {
    if (window.desktopAPI?.members) window.dispatchEvent(new Event('neko:setup-members'))
    else desk()
  }
  const [summary, report] = useState<Consultations>()
  const relays = useRelayState()
  const [section, tab] = useState<'chats' | 'people' | 'tasks'>('chats'),
    [query, search] = useState('')
  const [mobile, show] = useState(false),
    [hits, found] = useState<Hit[]>([]),
    [hit, jump] = useState<Hit>()
  const [editor, edit] = useState<{ channel?: Channel; initial?: string } | undefined>(
      startGroup ? {} : undefined
    ),
    [draft, compose] = useState<ChannelTaskDraft>()
  const [error, warn] = useState(''),
    [loading, spin] = useState(true)
  const version = useRef(0)
  useEffect(() => {
    if (startGroup) {
      edit({})
      show(false)
    }
  }, [startGroup])
  // Task updates already arrive over the workbench event stream.
  const current = new Map(history.map((task) => [task.id, task]))
  const desk: Desk = (taskId, view) => {
    if (taskId && !current.has(taskId)) {
      warn('任务尚未同步或已移除。请刷新任务列表再打开。')
      show(true)
      return
    }
    if (taskId) {
      const owner = rows.find((row) => row.tasks.some((job) => job.id === taskId))
      if (owner) {
        if (owner.id !== channel?.id) open(owner)
        pin(taskId)
        openDrawer(view ?? 'relay')
        show(false)
        return
      }
    }
    workspace.setLeftTab(view ?? 'relay')
    if (taskId) {
      setSelectedId(taskId)
      workspace.linkConversation(taskId)
    } else if (job) setSelectedId(job.id)
    setInbox(false)
    collapse(false)
    search('')
    show(!job || window.matchMedia('(max-width:750px)').matches)
  }
  const rows = stored
    .filter((roomChannel) => !bin.channels.has(roomChannel.id))
    .map((roomChannel) => ({
      ...roomChannel,
      tasks: roomChannel.tasks
        .filter((task) => !bin.removed.has(task.id))
        .map((task) => {
          const live = current.get(task.id)
          if (!live || (task.updatedAt && task.updatedAt > live.updatedAt)) return task
          return {
            ...task,
            status: live.status,
            title: live.title,
            updatedAt: live.updatedAt,
            version:
              live.planVersion ?? (task.updatedAt && task.updatedAt !== live.updatedAt ? 0 : task.version),
          }
        }),
    }))
    .filter((roomChannel) => !bin.removed.has(roomChannel.id) || roomChannel.tasks.length > 0)
  const channel = rows.find((roomChannel) => roomChannel.id === id) ?? rows[0]
  const liveUsage = summary?.id === channel?.id ? summary : undefined
  const missing = liveUsage?.missing ?? channel?.usage.missing ?? 0
  const lookup = (id: string) => people.find((person) => person.id === id)
  const refresh = useCallback(async () => {
    const requestVersion = ++version.current
    spin(true)
    let complete = false
    let retry: number | undefined
    // Health probes share the server inventory. Read it while slow clients finish
    // so a ready connection doesn't wait for every other driver.
    async function local() {
      try {
        const data = await channels.local()
        if (complete || requestVersion !== version.current) return
        if (Array.isArray(data?.channels)) list((old) => (old.length ? old : data.channels))
        if (Array.isArray(data?.people)) team(data.people)
        retry = window.setTimeout(local, 1800)
      } catch {
        /* Full index below reports failures. */
      }
    }
    if (
      !window.desktopAPI?.isDesktop ||
      !Object.keys(localStorage).some((key) =>
        /^neko:(?:channel-draft:|history:|relay-default:|pinned-groups)/.test(key)
      )
    )
      void local()
    try {
      const index = await channels.index()
      let migrationError = ''
      if (window.desktopAPI?.isDesktop)
        await migratePreferences(index.channels).catch(() => {
          migrationError = '部分旧偏好尚未迁移，请刷新重试'
        })
      complete = true
      if (requestVersion !== version.current) return
      if (!Array.isArray(index?.channels) || !Array.isArray(index.people))
        throw Error('当前后端不支持会话，请检查版本。')
      list((old) =>
        sort(
          index.channels.map(
            (roomChannel) =>
              old.find(
                (item) =>
                  item.id === roomChannel.id &&
                  (item.revision > roomChannel.revision || item.updated > roomChannel.updated)
              ) ?? roomChannel
          )
        )
      )
      team(index.people)
      setGuides(index.guides ?? [])
      warn(migrationError)
      select((old) =>
        index.channels.some((roomChannel) => roomChannel.id === old) ? old : index.channels[0]?.id || ''
      )
    } catch (event) {
      if (requestVersion === version.current) warn((event as Error).message)
    } finally {
      complete = true
      clearTimeout(retry)
      if (requestVersion === version.current) spin(false)
    }
  }, [list, select, setGuides, team])
  useEffect(() => {
    function refreshMembers() {
      if (online) void refresh()
    }
    refreshMembers()
    window.addEventListener('neko:members-changed', refreshMembers)
    return () => {
      window.removeEventListener('neko:members-changed', refreshMembers)
      version.current++
    }
  }, [online, refresh])
  const navigation = useProjectNavigation({ workspace, pane, rows, loading, refresh, select, remember, show })
  function pin(jobId?: string) {
    pane.pin(jobId)
    if (jobId && catalog) {
      navigation.applied.current = jobId
      setSelectedId(jobId)
    }
  }
  function pickProject(id: string) {
    setSelectedId(id)
    show(false)
    workspace.setLeftTab('relay')
    if (!current.has(id)) {
      openDrawer()
      return
    }
    desk(id)
  }
  useEffect(() => {
    function shortcuts(event: KeyboardEvent) {
      if (
        event.ctrlKey &&
        event.key.toLowerCase() === 'k' &&
        !document.querySelector('dialog[open],[role=dialog]')
      ) {
        event.preventDefault()
        show(true)
        if (inbox)
          requestAnimationFrame(() =>
            document.querySelector<HTMLInputElement>('.ns5 .n-search input')?.focus()
          )
      }
      if (event.key === 'Escape') show(false)
    }
    window.addEventListener('keydown', shortcuts)
    return () => window.removeEventListener('keydown', shortcuts)
  }, [inbox])
  const term = query.trim().toLowerCase()
  useEffect(() => {
    found([])
    if (!term || section !== 'chats') return
    let stale = false
    const searchTimer = setTimeout(
      () =>
        channels
          .search(term)
          .then((data) => {
            if (!stale) found(data.hits)
          })
          .catch(() => {
            if (!stale) warn('暂时无法搜索群消息')
          }),
      260
    )
    return () => {
      stale = true
      clearTimeout(searchTimer)
    }
  }, [term, section])
  function open(roomChannel: Channel, searchHit?: Hit) {
    workspace.linkConversation(undefined)
    openDrawer(undefined)
    if (roomChannel.id !== id) pin(undefined)
    select(roomChannel.id)
    remember(roomChannel.id)
    show(false)
    jump(searchHit)
    search('')
    tab('chats')
  }
  const update = useCallback(
    (roomChannel: Channel) =>
      list((old) => sort([roomChannel, ...old.filter((previous) => previous.id !== roomChannel.id)])),
    [list]
  )
  async function save(title: string, members: Seat[], direct = false, groupHistory?: boolean) {
    const current = direct ? undefined : editor?.channel
    const { channel: roomChannel } = await channels.save({
      title,
      members,
      groupHistory,
      action: current ? 'edit' : 'create',
      id: current?.id,
      revision: current?.revision,
      kind: direct ? 'direct' : (current?.kind ?? 'group'),
    })
    update(roomChannel)
    open(roomChannel)
    edit(undefined)
    if (loading) void refresh()
  }
  const privateChat = (person: Person) => {
    const roomChannel = rows.find((item) => item.kind === 'direct' && item.members[0]?.id === person.id)
    if (roomChannel) open(roomChannel)
    else if (
      stored.some(
        (item) => item.kind === 'direct' && item.members[0]?.id === person.id && bin.channels.has(item.id)
      )
    )
      bin.open()
    else void save(person.name, [seat(person)], true).catch((event) => warn(event.message))
  }
  const manage = (initial?: string) =>
    people.length ? edit({ channel, initial }) : warn('工友配置尚未就绪，请稍后刷新。')
  const job = channel?.tasks.find((task) => task.id === currentJob) ?? channel?.tasks[0]
  const channelId = channel?.id,
    jobId = job?.id,
    jobTitle = job?.title
  // Only the open pane knows which card is being inspected. During restore,
  // wait for the owning channel before writing anything back to the desktop.
  useEffect(() => {
    if (loading || !online || linkedTask || navigation.missing) return
    const terminal = drawer === 'terminal' ? (previewJob ?? jobId) : undefined
    rememberTerminal(terminal && channel?.tasks.some((entry) => entry.id === terminal) ? terminal : '')
  }, [loading, online, linkedTask, navigation.missing, drawer, previewJob, jobId, channel])
  useEffect(() => {
    if (!onPhoneScope) return
    onPhoneScope({ channel: channelId, task: jobId ? { id: jobId, title: jobTitle ?? '' } : undefined })
    return () => onPhoneScope(undefined)
  }, [onPhoneScope, channelId, jobId, jobTitle])
  async function togglePin(channel: Channel) {
    try {
      update(
        (await channels.preferences(channel.id, { action: 'pin', value: !channel.preferences?.pin })).channel
      )
    } catch (error) {
      warn((error as Error).message)
    }
  }
  const filtered = rows
    .filter(
      (roomChannel) =>
        roomChannel.title.toLowerCase().includes(term) ||
        roomChannel.tasks.some((task) => task.title.toLowerCase().includes(term))
    )
    .sort((left, right) => (right.preferences?.pin ?? 0) - (left.preferences?.pin ?? 0))
  const projects = [
    ...new Map(
      history
        .filter((task) => task.workspacePath && !/[/\\]text-spaces[/\\]/i.test(task.workspacePath))
        .map((task) => [task.workspacePath.toLowerCase(), task])
    ).values(),
  ]
  const past = [
    ...new Set(
      channel?.tasks.flatMap((task) => {
        const job = current.get(task.id)
        return [...(job?.teamIds ?? []), job?.author, job?.reviewer].flatMap((id) =>
          id ? [memberName(id, people) ?? id] : []
        )
      }) ?? []
    ),
  ]
  const contacts = people.filter((person) =>
    `${person.name} ${person.options.map((routeChoice) => routeChoice.model).join(' ')}`
      .toLowerCase()
      .includes(term)
  )
  const row = (roomChannel: Channel) => (
    <div key={roomChannel.id} className="n-index-row">
      <button
        type="button"
        className="n-row n-entry"
        key={roomChannel.id}
        aria-current={channel?.id === roomChannel.id}
        onClick={() => open(roomChannel)}
      >
        <ChannelArt channel={roomChannel} people={people} />
        <span className="n-fill">
          <b className="n-cut">{roomChannel.title}</b>
          <small className="n-cut">
            {relays.some(
              (relay) => relay.channelId === roomChannel.id && relay.relay.mode === 'roundtable'
            ) ? (
              <strong>圆桌中 · </strong>
            ) : (
              relays.some((relay) => relay.channelId === roomChannel.id) && <strong>代批中 · </strong>
            )}
            {roomChannel.legacy ? '历史任务 · ' : ''}
            {roomChannel.last ||
              (roomChannel.tasks[0]
                ? coreLabel(roomChannel.tasks[0].status)
                : roomChannel.kind === 'group'
                  ? `${roomChannel.members.length} 位工友`
                  : '开始私聊')}
          </small>
        </span>
      </button>
      {roomChannel.kind === 'group' && !roomChannel.legacy && (
        <button
          type="button"
          className="n-pin"
          aria-label={roomChannel.preferences?.pin ? '取消群置顶' : '群置顶'}
          aria-pressed={!!roomChannel.preferences?.pin}
          onClick={() => togglePin(roomChannel)}
        >
          {roomChannel.preferences?.pin ? <PinOff size={15} /> : <Pin size={15} />}
        </button>
      )}
    </div>
  )
  const record = catalog && (!!workspace.activeTask || (!workspace.activeText && !channel))
  const collapsed = catalog && workspace.collapsed && !!workspace.selected
  function renderIndex() {
    return (
      <section className="n-index">
        <div className="n-row">
          <h2 className="n-fill">{{ chats: '消息', people: '我的工友', tasks: '全部任务' }[section]}</h2>
          <button type="button" aria-label="刷新会话" disabled={loading || !online} onClick={refresh}>
            <RefreshCw size={15} className={loading ? 'n-spin' : ''} />
          </button>
          <button
            type="button"
            className="n-primary"
            aria-label={section === 'tasks' ? '新建任务' : '发起群聊'}
            title="发起群聊或新建任务"
            disabled={!online || !people.length}
            onClick={() => edit({})}
          >
            <Plus size={17} />
          </button>
          {channel && (
            <button type="button" className="n-mobile" aria-label="关闭列表" onClick={() => show(false)}>
              <X size={16} />
            </button>
          )}
        </div>
        <div className="n-search n-row">
          <Search size={14} />
          <input
            maxLength={128}
            aria-label="搜索会话"
            placeholder={section === 'chats' ? '搜索会话、任务和群消息' : '搜索'}
            value={query}
            onChange={(event) => search(event.target.value)}
          />
          {query && (
            <button type="button" aria-label="清空" onClick={() => search('')}>
              <X size={13} />
            </button>
          )}
        </div>
        <div className="n-scroll">
          {error && <p role="alert">{error}</p>}
          {section === 'people' ? (
            <>
              <p className="n-hint">点击头像开始私聊</p>
              {contacts.map((person) => (
                <button
                  type="button"
                  className="n-row n-entry"
                  key={person.id}
                  onClick={() => privateChat(person)}
                >
                  <Portrait member={seat(person)} person={person} />
                  <span className="n-fill">
                    <b>{person.name}</b>
                    {[...new Map(person.options.map((route) => [route.driver, route.experimental]))].map(
                      ([driver, experimental]) => (
                        <small className="n-driver" key={driver}>
                          {driver}
                          {experimental && <ExperimentalBadge />}
                        </small>
                      )
                    )}
                  </span>
                  <ChevronRight size={14} />
                </button>
              ))}
              {guides
                .filter((guide) => (guide.name + guide.guide).toLowerCase().includes(term))
                .map((guide) => (
                  <details className={guide.experimental ? 'n-entry n-guide' : 'n-entry'} key={guide.id}>
                    <summary>
                      {guide.name} · 未接入{guide.experimental && <ExperimentalBadge />}
                    </summary>
                    <small>{guide.guide}</small>
                    {guide.experimental && (
                      <small id={`n-detect-${guide.id}`}>
                        只检查本机配置或客户端路径，不验证账号，也不调用模型。
                      </small>
                    )}
                    <button
                      type="button"
                      className="n-btn"
                      aria-label={`检测本机接入（${guide.name}）`}
                      aria-describedby={guide.experimental ? `n-detect-${guide.id}` : undefined}
                      aria-disabled={checks[guide.id] === null}
                      onClick={() => inspect(guide.id)}
                    >
                      检测本机接入
                    </button>
                    <output aria-label={`${guide.name} 本机检测结果`} aria-live="polite" aria-atomic="true">
                      {checks[guide.id] === null ? '正在检测…' : checks[guide.id]}
                    </output>
                  </details>
                ))}
              <button type="button" className="n-btn" onClick={connections}>
                管理接入
              </button>
            </>
          ) : section === 'tasks' ? (
            <TaskList {...{ term, rows, projects, bin, library, desk }} />
          ) : (
            <>
              {filtered.filter((roomChannel) => !roomChannel.legacy).map(row)}
              {filtered.some((roomChannel) => roomChannel.legacy) && (
                <details className="n-archive" open={!!term || !!channel?.legacy || undefined}>
                  <summary>历史任务 · {filtered.filter((roomChannel) => roomChannel.legacy).length}</summary>
                  {filtered.filter((roomChannel) => roomChannel.legacy).map(row)}
                </details>
              )}
              {hits.some((searchHit) => rows.some((item) => item.id === searchHit.channelId)) && (
                <div className="n-sub">群消息</div>
              )}
              {hits.map((searchHit) => {
                const roomChannel = rows.find((item) => item.id === searchHit.channelId)
                return (
                  roomChannel && (
                    <button
                      type="button"
                      key={searchHit.id}
                      className="n-entry"
                      onClick={() => open(roomChannel, { ...searchHit })}
                    >
                      <b className="n-cut">{roomChannel.title}</b>
                      <small>{searchHit.text}</small>
                    </button>
                  )
                )
              })}
              {!loading &&
                !filtered.length &&
                !hits.some((searchHit) => rows.some((item) => item.id === searchHit.channelId)) && (
                  <p className="n-hint">{term ? '没有找到匹配项' : '新建群聊，或到工友列表发起私聊'}</p>
                )}
            </>
          )}
        </div>
        <small className="n-footer">{connectionStatus(online, loading, people.length)}</small>
      </section>
    )
  }
  function renderConversation() {
    return (
      <>
        <Conversation
          progressPanel={progressPanel}
          project={catalog && workspace.activeText?.id === job?.id ? workspace : undefined}
          report={report}
          executed={(task, thread) => {
            const summary = taskSummary(task)
            created(summary)
            const entry = {
              id: task.id,
              createdAt: task.createdAt,
              updatedAt: task.updatedAt,
              title: task.title,
              status: summary.status,
              version: task.orchestration.planVersion,
              executionThread: thread,
            }
            list((rows) =>
              sort(
                rows.map((row) =>
                  row.id === channel.id
                    ? {
                        ...row,
                        updated: row.updated > task.updatedAt ? row.updated : task.updatedAt,
                        tasks: [entry, ...row.tasks.filter((job) => job.id !== task.id)],
                      }
                    : row
                )
              )
            )
            if (sessions.read().id === channel.id) pin(task.id)
          }}
          remote={relays.find((relay) => relay.channelId === channel.id)}
          pin={pin}
          initialJob={job?.id}
          previewJob={previewJob}
          key={channel.id}
          channel={channel}
          people={people}
          online={online}
          showList={() => {
            if (catalog) collapse(false)
            show(true)
          }}
          update={update}
          manage={manage}
          pane={pane}
          drawer={drawer}
          openDrawer={openDrawer}
          projects={projects}
          task={(text, source, related, path, candidate, consume, image) =>
            compose({ id: channel.id, text, source, related, path, candidate, consume, image })
          }
          hit={hit?.channelId === channel.id ? hit : undefined}
        />
        <ChannelSidebar
          openFiles={() => openDrawer('files')}
          {...{ channel, people, past, manage, lookup, job, desk, liveUsage, missing, bin, stored }}
        />
      </>
    )
  }
  function renderMain() {
    return navigation.missing ? (
      <div className="n-empty n-welcome">
        <p role="status">
          {loading ? '正在查找任务所属会话…' : '没有找到这项任务的会话，请刷新列表或检查回收站。'}
        </p>
        <button type="button" className="n-btn" disabled={loading || !online} onClick={refresh}>
          刷新会话
        </button>
        <button
          type="button"
          className="n-btn"
          onClick={() => {
            workspace.linkConversation(undefined)
            setInbox(true)
          }}
        >
          返回消息
        </button>
      </div>
    ) : record ? (
      <div className="n-archive-view n-native-pane">
        <Suspense fallback={<p>正在打开项目记录…</p>}>
          <ProjectRecord workspace={workspace} />
        </Suspense>
      </div>
    ) : channel ? (
      renderConversation()
    ) : (
      <div className="n-empty n-welcome">
        <SceneArt scene="welcome" />
        <h2>今天想和谁一起工作？</h2>
        <div className="n-row">
          <button type="button" className="n-primary" disabled={!people.length} onClick={() => edit({})}>
            新建群聊
          </button>
          <button type="button" className="n-btn" onClick={() => tab('people')}>
            <AtSign size={16} />
            找工友
          </button>
        </div>
        {!loading && !people.length && (
          <button type="button" onClick={connections}>
            接入工友
          </button>
        )}
      </div>
    )
  }
  return (
    <div
      className="ns5 n-app"
      data-projects={catalog}
      data-collapsed={collapsed}
      data-list={mobile || (!channel && !workspace.selected)}
    >
      <nav className="n-rail" aria-label="主导航">
        <img src="/sprites/star-gem.webp" alt="Neko" />
        {(
          [
            ['chats', '消息', MessagesSquare],
            ['people', '工友', Users],
            ['tasks', '任务', Files],
          ] as const
        ).map(([key, title, Icon]) => (
          <button
            type="button"
            key={key}
            aria-pressed={inbox && section === key}
            onClick={() => {
              setInbox(true)
              tab(key)
              search('')
              show(true)
            }}
          >
            <Icon size={21} />
            {title}
          </button>
        ))}
        {services}
        <button
          type="button"
          className="n-bottom"
          aria-pressed={catalog}
          onClick={() => {
            if (!catalog) desk()
            else {
              collapse(false)
              show(true)
            }
          }}
          title="打开项目列表 · Ctrl+K 搜索"
        >
          <LayoutPanelLeft size={21} />
          全部项目
        </button>
      </nav>
      {catalog ? (
        <Suspense
          fallback={
            <div className="n-project-index" role="status">
              正在打开项目…
            </div>
          }
        >
          <ProjectIndex workspace={workspace} pick={pickProject} refreshIndex={refresh} />
        </Suspense>
      ) : (
        renderIndex()
      )}
      {renderMain()}
      {editor && (
        <Members {...editor} loading={loading} people={people} close={() => edit(undefined)} save={save} />
      )}
      {draft && channel && channel.id === draft.id && (
        <ChannelTask
          channel={channel}
          people={people}
          online={online}
          draft={draft}
          close={() => compose(undefined)}
          created={(task) => {
            created(task)
            pin(task.id)
            openDrawer('relay')
            show(false)
            void refresh()
          }}
        />
      )}
    </div>
  )
}

function connectionStatus(online: boolean, loading: boolean, count: number) {
  if (!online) return '后端连接中…'
  if (loading) return count ? '本机已加载 · 正在核对连接…' : '正在同步…'
  return `${count} 位工友 · 本机历史`
}
