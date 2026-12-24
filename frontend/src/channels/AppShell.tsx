import { Remove, type Bin } from './RecycleBin'
import { Puzzle } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, lazy, Suspense } from 'react'
import {
  AtSign,
  ChevronRight,
  Files,
  FileDiff,
  LayoutPanelLeft,
  MessagesSquare,
  Monitor,
  Plus,
  RefreshCw,
  Search,
  Terminal,
  UserPlus,
  Users,
  X,
} from 'lucide-react'
import { SpeakerAvatar, SceneArt } from '../components/NekoIcons'
import { coreLabel, type Summary } from '../services/core'
import type { ModelCatalog } from '../types/relay'
import {
  channels,
  memberName,
  avatar,
  detail,
  option,
  seat,
  type Channel,
  type Person,
  type Hit,
  type Desk,
  type Seat,
  type Running,
} from './api'
import { Members, Sheet } from './Members'
import { Conversation, type Consultations } from './Conversation'
import './shell.css'

const NewTask = lazy(() =>
  import('../components/NewCommandModal').then((x) => ({ default: x.NewCommandModal }))
)
type Props = {
  progressPanel: (id: string) => React.ReactNode
  library: { id: string; workspacePath: string }[]
  bin: Bin
  extensions: () => void
  startGroup: boolean
  history: Summary[]
  linkedTask?: string
  online: boolean
  catalog: ModelCatalog
  desk: Desk
  created: (task: Summary) => void
  visible: boolean
}
const sort = (rows: Channel[]) => [...rows].sort((a, b) => b.updated.localeCompare(a.updated))
function remember(id: string) {
  try {
    localStorage.setItem('neko:last-channel', id)
  } catch {}
}
function last() {
  try {
    return localStorage.getItem('neko:last-channel') || ''
  } catch {
    return ''
  }
}
function Portrait({ person, member }: { person?: Person; member: Seat }) {
  return <SpeakerAvatar speaker={avatar(member.id, option(person, member))} size={37} interactive={false} />
}
function ChannelArt({ channel: c, people }: { channel: Channel; people: Person[] }) {
  const group = c.members.length > 1
  return (
    <span className={'n-avatars' + (group ? ' n-many' : '')}>
      {c.members.length ? (
        c.members.slice(0, 4).map((m) => (
          <span key={m.id}>
            <SpeakerAvatar
              speaker={avatar(
                m.id,
                option(
                  people.find((p) => p.id === m.id),
                  m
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
  progressPanel,
  bin,
  library,
  extensions,
  startGroup,
  history,
  linkedTask,
  online,
  catalog,
  desk: openDesk,
  created,
  visible,
}: Props) {
  const [stored, list] = useState<Channel[]>([]),
    [people, team] = useState<Person[]>([]),
    [id, select] = useState(last)
  const [summary, report] = useState<Consultations>()
  const [relays, track] = useState<Running[]>([])
  useEffect(() => {
    if (!online || !visible) return
    let done = false,
      serial = 0,
      timer: number
    async function sync() {
      const tick = ++serial
      try {
        const data = await channels.running()
        if (!done && tick === serial && Array.isArray(data.relays)) track(data.relays)
      } catch {
        /* Next activity or reconnect refreshes the list. */
      }
    }
    function schedule() {
      clearTimeout(timer)
      timer = window.setTimeout(sync, 180)
    }
    void sync()
    const fallback = window.setInterval(sync, 30000)
    window.addEventListener('neko:channel-activity', schedule)
    window.addEventListener('focus', schedule)
    return () => {
      done = true
      clearTimeout(timer)
      clearInterval(fallback)
      window.removeEventListener('neko:channel-activity', schedule)
      window.removeEventListener('focus', schedule)
    }
  }, [visible, online])
  const [section, tab] = useState<'chats' | 'people' | 'tasks'>('chats'),
    [query, search] = useState('')
  const [mobile, show] = useState(false),
    [hits, found] = useState<Hit[]>([]),
    [hit, jump] = useState<Hit>()
  const [editor, edit] = useState<{ channel?: Channel; initial?: string } | undefined>(
      startGroup ? {} : undefined
    ),
    [draft, compose] = useState<{
      id: string
      text: string
      source?: string
      related?: string[]
      path?: string
      consume?: () => void
      candidate?: string
    }>()
  const [error, warn] = useState(''),
    [loading, spin] = useState(true)
  const version = useRef(0),
    launchTask = useRef(linkedTask)
  // Task updates already arrive over the workbench event stream.
  const current = new Map(history.map((t) => [t.id, t]))
  const desk: Desk = (taskId, view) => {
    if (taskId && !current.has(taskId)) {
      warn('任务尚未同步或已移除。请刷新任务列表再打开。')
      show(true)
      return
    }
    openDesk(taskId, view)
  }
  const rows = stored
    .filter((c) => !bin.channels.has(c.id))
    .map((c) => ({
      ...c,
      tasks: c.tasks
        .filter((t) => !bin.removed.has(t.id))
        .map((t) => {
          const live = current.get(t.id)
          return live ? { ...t, status: live.status, title: live.title, updatedAt: live.updatedAt } : t
        }),
    }))
    .filter((c) => !bin.removed.has(c.id) || c.tasks.length > 0)
  const channel = rows.find((c) => c.id === id) ?? rows[0]
  const liveUsage = summary?.id === channel?.id ? summary : undefined
  const missing = liveUsage?.missing ?? channel?.usage.missing ?? 0
  const lookup = (id: string) => people.find((p) => p.id === id)
  const refresh = useCallback(async () => {
    const n = ++version.current
    spin(true)
    let complete = false
    let retry: number | undefined
    // Health probes share the server inventory. Read it while slow clients finish
    // so a ready connection doesn't wait for every other driver.
    async function local() {
      try {
        const data = await channels.local()
        if (complete || n !== version.current) return
        if (Array.isArray(data?.channels)) list((old) => (old.length ? old : data.channels))
        if (Array.isArray(data?.people)) team(data.people)
        retry = window.setTimeout(local, 1800)
      } catch {
        /* Full index below reports failures. */
      }
    }
    void local()
    try {
      const index = await channels.index()
      complete = true
      if (n !== version.current) return
      if (!Array.isArray(index?.channels) || !Array.isArray(index.people))
        throw Error('当前后端不支持会话，请检查版本。')
      list((old) =>
        sort(
          index.channels.map(
            (c) => old.find((x) => x.id === c.id && (x.revision > c.revision || x.updated > c.updated)) ?? c
          )
        )
      )
      team(index.people)
      warn('')
      const linked =
        launchTask.current && index.channels.find((c) => c.tasks.some((t) => t.id === launchTask.current))
      if (linked) {
        remember(linked.id)
        select(linked.id)
        launchTask.current = undefined
      } else select((old) => (index.channels.some((c) => c.id === old) ? old : index.channels[0]?.id || ''))
    } catch (e) {
      if (n === version.current) warn((e as Error).message)
    } finally {
      complete = true
      clearTimeout(retry)
      if (n === version.current) spin(false)
    }
  }, [])
  useEffect(() => {
    if (online && visible) void refresh()
    return () => {
      version.current++
    }
  }, [online, visible, refresh])
  useEffect(() => {
    if (!visible) return
    function shortcuts(e: KeyboardEvent) {
      if (e.ctrlKey && e.key.toLowerCase() === 'k' && !document.querySelector('dialog[open],[role=dialog]')) {
        e.preventDefault()
        show(true)
        requestAnimationFrame(() => document.querySelector<HTMLInputElement>('.ns5 .n-search input')?.focus())
      }
      if (e.key === 'Escape') show(false)
    }
    window.addEventListener('keydown', shortcuts)
    return () => window.removeEventListener('keydown', shortcuts)
  }, [visible])
  const term = query.trim().toLowerCase()
  useEffect(() => {
    found([])
    if (!term || section !== 'chats') return
    let stale = false
    const t = setTimeout(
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
      clearTimeout(t)
    }
  }, [term, section])
  function open(c: Channel, h?: Hit) {
    launchTask.current = undefined
    select(c.id)
    remember(c.id)
    show(false)
    jump(h)
    search('')
    tab('chats')
  }
  const update = useCallback(
    (c: Channel) => list((old) => sort([c, ...old.filter((a) => a.id !== c.id)])),
    []
  )
  async function save(title: string, members: Seat[], direct = false) {
    const current = direct ? undefined : editor?.channel
    const { channel: c } = await channels.save({
      title,
      members,
      action: current ? 'edit' : 'create',
      id: current?.id,
      revision: current?.revision,
      kind: direct ? 'direct' : (current?.kind ?? 'group'),
    })
    update(c)
    open(c)
    edit(undefined)
    if (loading) void refresh()
  }
  const privateChat = (p: Person) => {
    const c = rows.find((x) => x.kind === 'direct' && x.members[0]?.id === p.id)
    if (c) open(c)
    else if (stored.some((x) => x.kind === 'direct' && x.members[0]?.id === p.id && bin.channels.has(x.id)))
      bin.open()
    else void save(p.name, [seat(p)], true).catch((e) => warn(e.message))
  }
  const manage = (initial?: string) =>
    people.length ? edit({ channel, initial }) : warn('工友配置尚未就绪，请稍后刷新。')
  const [currentJob, pin] = useState(linkedTask)
  const job = channel?.tasks.find((t) => t.id === currentJob) ?? channel?.tasks[0]
  const [status, filterStatus] = useState('')
  const tasks = rows
    .flatMap((c) => c.tasks.map((t) => ({ c, t })))
    .filter(
      ({ t }) =>
        (!status || t.status === status) && (t.title + ' ' + coreLabel(t.status)).toLowerCase().includes(term)
    )
  const filtered = rows.filter(
    (c) => c.title.toLowerCase().includes(term) || c.tasks.some((t) => t.title.toLowerCase().includes(term))
  )
  const projects = [
    ...new Map(
      history
        .filter((t) => t.workspacePath && !/[/\\]text-spaces[/\\]/i.test(t.workspacePath))
        .map((t) => [t.workspacePath.toLowerCase(), t])
    ).values(),
  ]
  const past = [
    ...new Set(
      channel?.tasks.flatMap((t) => {
        const job = current.get(t.id)
        return [...(job?.teamIds ?? []), job?.author, job?.reviewer].flatMap((id) =>
          id ? [memberName(id) ?? id] : []
        )
      }) ?? []
    ),
  ]
  const contacts = people.filter((p) =>
    (p.name + ' ' + p.options.map((o) => o.model).join(' ')).toLowerCase().includes(term)
  )
  const row = (c: Channel) => (
    <button className="n-row n-entry" key={c.id} aria-current={channel?.id === c.id} onClick={() => open(c)}>
      <ChannelArt channel={c} people={people} />
      <span className="n-fill">
        <b className="n-cut">{c.title}</b>
        <small className="n-cut">
          {relays.some((r) => r.channelId === c.id) && <strong>代批中 · </strong>}
          {c.legacy ? '历史任务 · ' : ''}
          {c.last ||
            (c.tasks[0]
              ? coreLabel(c.tasks[0].status)
              : c.kind === 'group'
                ? c.members.length + ' 位工友'
                : '开始私聊')}
        </small>
      </span>
    </button>
  )
  return (
    <div className="ns5 n-app" data-list={mobile || !channel} hidden={!visible}>
      <nav className="n-rail" aria-label="主导航">
        <img src="/sprites/star-gem.webp" alt="Neko" />
        {(
          [
            ['chats', '消息', MessagesSquare],
            ['people', '工友', Users],
            ['tasks', '任务', Files],
          ] as const
        ).map(([k, title, Icon]) => (
          <button
            key={k}
            aria-pressed={section === k}
            onClick={() => {
              tab(k)
              search('')
              show(true)
            }}
          >
            <Icon size={21} />
            {title}
          </button>
        ))}
        <button aria-label="扩展中心" title="扩展中心" onClick={extensions}>
          <Puzzle size={21} />
          扩展
        </button>
        <button className="n-bottom" onClick={() => desk()} title="全局工作台 · 回到上次访问的任务">
          <LayoutPanelLeft size={21} />
          全部项目
        </button>
      </nav>
      <section className="n-index">
        <div className="n-row">
          <h2 className="n-fill">{{ chats: '消息', people: '我的工友', tasks: '全部任务' }[section]}</h2>
          <button aria-label="刷新会话" disabled={loading || !online} onClick={refresh}>
            <RefreshCw size={15} className={loading ? 'n-spin' : ''} />
          </button>
          <button
            className="n-primary"
            aria-label={section === 'tasks' ? '新建任务' : '发起群聊'}
            title="发起群聊或新建任务"
            disabled={!online || !people.length}
            onClick={() => edit({})}
          >
            <Plus size={17} />
          </button>
          {channel && (
            <button className="n-mobile" aria-label="关闭列表" onClick={() => show(false)}>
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
            onChange={(e) => search(e.target.value)}
          />
          {query && (
            <button aria-label="清空" onClick={() => search('')}>
              <X size={13} />
            </button>
          )}
        </div>
        <div className="n-scroll">
          {error && <p role="alert">{error}</p>}
          {section === 'people' ? (
            <>
              <p className="n-hint">点击头像开始私聊</p>
              {contacts.map((p) => (
                <button className="n-row n-entry" key={p.id} onClick={() => privateChat(p)}>
                  <Portrait member={seat(p)} person={p} />
                  <span className="n-fill">
                    <b>{p.name}</b>
                    <small className="n-cut">
                      {[...new Set(p.options.map((o) => o.driver))].join(' / ')}
                    </small>
                  </span>
                  <ChevronRight size={14} />
                </button>
              ))}
              <button className="n-btn" onClick={() => desk()}>
                工作台 · 管理接入
              </button>
            </>
          ) : section === 'tasks' ? (
            <>
              <div className="n-row">
                <button className="n-btn" onClick={bin.open}>
                  回收站 · {bin.items.length}
                </button>
                <select
                  className="n-status"
                  aria-label="筛选任务状态"
                  value={status}
                  onChange={(e) => filterStatus(e.target.value)}
                >
                  <option value="">全部状态</option>
                  {[...new Set([...rows.flatMap((c) => c.tasks.map((t) => t.status)), 'completed'])].map(
                    (k) => (
                      <option key={k} value={k}>
                        {coreLabel(k)}
                      </option>
                    )
                  )}
                </select>
              </div>
              {!!projects.length && (
                <details className="n-projects">
                  <summary>管理项目 · {projects.length}</summary>
                  {projects.map(({ workspacePath: path }) => (
                    <div className="bin-row" key={path}>
                      <span title={path}>{path}</span>
                      <Remove
                        title={'删除项目 ' + path}
                        run={() =>
                          bin.remove(
                            'project',
                            library.filter((t) => t.workspacePath === path).map((t) => t.id),
                            path,
                            path
                          )
                        }
                      />
                    </div>
                  ))}
                </details>
              )}
              {!tasks.length && (
                <p className="n-hint">{term || status ? '没有匹配的任务' : '尚无任务，可在会话中转任务'}</p>
              )}
              {tasks.map(({ c, t }) => (
                <div className="bin-row" key={t.id} data-task={t.id}>
                  <button className="n-entry" onClick={() => desk(t.id)}>
                    <b className="n-cut">{t.title}</b>
                    <small>
                      {coreLabel(t.status)}
                      {t.title !== c.title ? ' · ' + c.title : ''}
                    </small>
                  </button>
                  <Remove title={'删除任务 ' + t.title} run={() => bin.remove('task', [t.id], t.title)} />
                </div>
              ))}
              <button className="n-btn" onClick={() => desk()}>
                查看工作台与旧版历史
              </button>
            </>
          ) : (
            <>
              {filtered.filter((c) => !c.legacy).map(row)}
              {filtered.some((c) => c.legacy) && (
                <details className="n-archive" open={!!term || !!channel?.legacy || undefined}>
                  <summary>历史任务 · {filtered.filter((c) => c.legacy).length}</summary>
                  {filtered.filter((c) => c.legacy).map(row)}
                </details>
              )}
              {hits.some((h) => rows.some((x) => x.id === h.channelId)) && (
                <div className="n-sub">群消息</div>
              )}
              {hits.map((h) => {
                const c = rows.find((x) => x.id === h.channelId)
                return (
                  c && (
                    <button key={h.id} className="n-entry" onClick={() => open(c, { ...h })}>
                      <b className="n-cut">{c.title}</b>
                      <small>{h.text}</small>
                    </button>
                  )
                )
              })}
              {!loading && !filtered.length && !hits.some((h) => rows.some((x) => x.id === h.channelId)) && (
                <p className="n-hint">{term ? '没有找到匹配项' : '新建群聊，或到工友列表发起私聊'}</p>
              )}
            </>
          )}
        </div>
        <small className="n-footer">
          {online
            ? loading
              ? people.length
                ? '本机已加载 · 正在核对连接…'
                : '正在同步…'
              : people.length + ' 位工友 · 本机历史'
            : '后端连接中…'}
        </small>
      </section>
      {channel ? (
        <>
          <Conversation
            progressPanel={progressPanel}
            report={report}
            remote={relays.find((r) => r.channelId === channel.id)}
            pin={pin}
            initialJob={currentJob}
            key={channel.id}
            channel={channel}
            people={people}
            online={online}
            showList={() => show(true)}
            update={update}
            manage={manage}
            desk={desk}
            projects={projects}
            task={(text, source, related, path, candidate, consume) =>
              compose({ id: channel.id, text, source, related, path, candidate, consume })
            }
            hit={hit?.channelId === channel.id ? hit : undefined}
          />
          <aside className="n-side">
            <div className="n-row">
              <h3 className="n-fill">{channel.kind === 'group' ? '本群工友' : '私聊对象'}</h3>
              <small>
                {channel.members.length}
                {channel.kind === 'group' ? ' / 32' : ''}
              </small>
            </div>
            {channel.legacy && (
              <p className="n-hint">
                {past.length ? '曾参与 · ' + past.join('、') : '历史对话已保留'}
                。仅当前名单中的工友可接收新消息。
              </p>
            )}
            {channel.members.map((m) => (
              <button key={m.id} className="n-row n-entry" onClick={() => manage(m.id)}>
                <Portrait member={m} person={lookup(m.id)} />
                <span className="n-fill">
                  <b className="n-cut">
                    {lookup(m.id)?.name ?? memberName(m.id) ?? m.id} <small>{m.role}</small>
                  </b>
                  <small className="n-cut">{detail(option(lookup(m.id), m))}</small>
                </span>
                <ChevronRight size={13} />
              </button>
            ))}
            {channel.kind === 'group' && (
              <button className="n-add" onClick={() => manage()}>
                <UserPlus size={15} />
                邀请工友
              </button>
            )}
            <hr />
            <h3>工作台</h3>
            {job ? (
              <>
                <button className="n-entry n-current-job" title={job.title} onClick={() => desk(job.id)}>
                  <b>{job.title}</b>
                  <small>{coreLabel(job.status)} ↗</small>
                </button>
                <div className="n-grid">
                  {(
                    [
                      ['diff', 'Diff', FileDiff],
                      ['terminal', '终端', Terminal],
                      ['files', '文件', Files],
                      ['preview', '预览', Monitor],
                    ] as const
                  ).map(([k, label, Icon]) => (
                    <button className="n-btn" key={k} onClick={() => desk(job.id, k)}>
                      <Icon size={15} />
                      {label}
                    </button>
                  ))}
                </div>
              </>
            ) : (
              <p className="n-hint">先讨论，确定方向再创建任务。</p>
            )}
            <hr />
            <h3>本会话咨询</h3>
            <div className="n-total">
              {channel.usage.tokens.toLocaleString()} <small>输入 + 输出 Token</small>
            </div>
            <small>
              {liveUsage?.calls ?? channel.usage.calls} 次
              {liveUsage?.active ? ' · ' + liveUsage.active + ' 进行中' : ''} · 金额未知{' '}
              {channel.usage.unknown} 笔
            </small>
            {!!missing && <p>缺少用量回执 {missing} 笔</p>}
            {!job && !channel.legacy && !stored.find((t) => t.id === channel.id)?.tasks.length && (
              <button className="n-btn" onClick={() => bin.remove('channel', [channel.id], channel.title)}>
                删除会话
              </button>
            )}
          </aside>
        </>
      ) : (
        <div className="n-empty n-welcome">
          <SceneArt scene="welcome" />
          <h2>今天想和谁一起工作？</h2>
          <div className="n-row">
            <button className="n-primary" disabled={!people.length} onClick={() => edit({})}>
              新建群聊
            </button>
            <button className="n-btn" onClick={() => tab('people')}>
              <AtSign size={16} />
              找工友
            </button>
          </div>
          {!loading && !people.length && <button onClick={() => desk()}>到工作台接入成员</button>}
        </div>
      )}
      {editor && (
        <Members {...editor} loading={loading} people={people} close={() => edit(undefined)} save={save} />
      )}
      {draft && channel && channel.id === draft.id && (
        <Suspense
          fallback={
            <Sheet title="加载任务" close={() => compose(undefined)}>
              正在加载…
            </Sheet>
          }
        >
          <NewTask
            open
            initialWorkspace={draft.path}
            channelId={channel.id}
            channelRevision={channel.revision}
            related={draft.related}
            candidate={draft.candidate}
            channelLabels={Object.fromEntries(
              channel.members.flatMap((m) => {
                const p = lookup(m.id),
                  o = option(p, m)
                return o ? [[o.agentId, [p!.name, o.driver, detail(o)].join(' · ')]] : []
              })
            )}
            channelRoster={channel.members
              .map((m) => {
                const p = lookup(m.id),
                  o = option(p, m)
                return (
                  (p?.name ?? memberName(m.id) ?? m.id) + ' · ' + detail(o) + (o?.ready ? '' : '（不可用）')
                )
              })
              .join(' / ')}
            channelAgents={[...channel.members]
              .sort((a, b) => Number(b.id === draft.source) - Number(a.id === draft.source))
              .flatMap((m) => {
                const o = option(lookup(m.id), m)
                return o?.ready ? [o.agentId] : []
              })}
            pluginDraft={draft.text}
            backendOnline={online}
            catalog={catalog}
            onTextCreated={(t) => {
              draft.consume?.()
              created(t)
              void refresh()
            }}
            onClose={() => compose(undefined)}
            onCreate={async () => {
              throw Error('请使用编排任务')
            }}
          />
        </Suspense>
      )}
    </div>
  )
}
