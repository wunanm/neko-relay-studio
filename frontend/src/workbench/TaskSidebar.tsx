import '../styles/dialogs.css'
import { Archive, ArchiveRestore, FolderOpen, Plus, RefreshCw, Search, Users } from 'lucide-react'
import { Remove } from '../channels/RecycleBin'
import { SpeakerAvatar } from '../components/NekoIcons'
import { SceneGallery, sceneFor } from '../components/SceneGallery'
import { rowMeta } from '../components/taskRows'
import { appEvents } from '../services/appEvents'
import { uiPreferences } from '../services/uiPreferences'
import { AdvancedTaskButton } from './TaskViews'
import { useProjectIndex } from './useProjectIndex'

import type { Workspace } from './useWorkspace'
import { WorkspaceServices } from './WorkspaceServices'

type Props = { workspace: Workspace; pick?: (id: string) => void; refreshIndex?: () => void }
export function TaskSidebar({ workspace, pick, refreshIndex }: Props) {
  const {
    worker,
    catalog,
    scenes,
    checking,
    backendOnline,
    seenBackend,
    bridge,
    configured,
    isDesktopApp,
    refreshAll,
    linkConversation,
    setInbox,
    setSelectedId,
    newTask,
    filters,
    searchBox,
    project,
    bin,
    rows,
    selected,
    activeTask,
  } = workspace
  const { fold, filter, search, setBodySearch } = filters
  const {
    query,
    scope,
    folds,
    bodySearch,
    matches,
    searchStatus,
    setSearchStatus,
    saved,
    markSaved,
    groups,
  } = useProjectIndex(filters, rows)
  const renderNavEmpty = () => (
    <div className="nav-empty">
      {scope === '我归档的' && !saved.length
        ? '还没有手动归档的任务。选中任务后可在列表中归档。'
        : rows.length
          ? '没有匹配的任务'
          : '还没有任务'}
    </div>
  )
  const renderSidebarStatusCard = () => (
    <div className="sidebar-status-card">
      <div className="sidebar-status-row">
        <i className="neko-dot" style={{ color: backendOnline ? 'var(--ok)' : 'var(--bad)' }} />
        <span>
          {backendOnline
            ? worker
              ? '远程工作机在线'
              : '本地后端在线'
            : isDesktopApp || seenBackend.current
              ? '正在重连后端'
              : '离线预览沙盒'}
        </span>
        <button
          type="button"
          className="icon-tiny ml-auto"
          onClick={() => {
            void refreshAll()
            refreshIndex?.()
          }}
          title="重连后端并刷新任务"
        >
          <RefreshCw size={12} className={checking ? 'spin' : ''} />
        </button>
      </div>
      {backendOnline && (
        <div
          className="sidebar-status-row"
          title={configured ? '桌面 RPC 已配置' : '对话与团队协作使用独立 agy CLI；接力支持文件派单协作'}
        >
          <i
            className="neko-dot"
            style={{
              color: bridge?.lastRpc?.success ? 'var(--ok)' : 'var(--gold)',
            }}
          />
          <span>
            {!configured
              ? catalog.agents?.neko
                ? '已检测到 agy 客户端'
                : '猫猫文件协作模式'
              : !bridge?.lastRpc
                ? '已配置 RPC · 尚未派单'
                : bridge.lastRpc.success
                  ? '猫猫上次派单已接收'
                  : '猫猫上次派单失败'}
          </span>
        </div>
      )}
    </div>
  )
  return (
    <aside className={pick ? 'orca-sidebar n-project-index' : 'orca-sidebar'} aria-label="全部项目">
      <div className="sidebar-brand">
        {pick ? (
          <strong>项目</strong>
        ) : (
          <div className="brand-left">
            <img src="/sprites/star-gem.webp" alt="Logo" className="tiny-gem" />
            <span>neko</span>
          </div>
        )}
        <button type="button" className="btn-orca btn-orca-primary" onClick={newTask}>
          <Plus size={13} /> 新建
        </button>
        <AdvancedTaskButton workspace={workspace} />
      </div>

      {!worker && !isDesktopApp && (
        <button type="button" className="btn-orca" onClick={() => setInbox(true)}>
          消息与工友
        </button>
      )}
      <label className="nav-search">
        <Search size={14} />
        <input
          placeholder="搜索项目或任务"
          ref={searchBox}
          value={query}
          onChange={(e) => search(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') search('')
            if (e.key === 'Enter') {
              const first = [...groups.values()][0]?.[0]
              if (first) (pick ?? setSelectedId)(first.id)
            }
          }}
        />
        <kbd>Ctrl K</kbd>
      </label>
      <div className="nav-scope">
        {['全部', '活动', '已完成', '我归档的'].map((name) => (
          <button type="button" key={name} aria-pressed={name === scope} onClick={() => filter(name)}>
            {name}
          </button>
        ))}
      </div>
      <label className="body-search">
        <input type="checkbox" checked={bodySearch} onChange={(e) => setBodySearch(e.target.checked)} />
        含需求、交付与群消息
      </label>
      {searchStatus && (
        <small aria-live="polite" aria-atomic="true">
          {searchStatus}
        </small>
      )}
      {!worker && (
        <button type="button" className="bin-open" onClick={bin.open}>
          回收站 · {bin.items.length}
        </button>
      )}
      <div className="sidebar-tasks">
        {!groups.size && !searchStatus && renderNavEmpty()}
        {[...groups].map(([dir, items]) => (
          <div className="nav-group" key={dir}>
            <div className="bin-row">
              <button
                type="button"
                className="project-switch"
                title={dir}
                aria-expanded={!folds.includes(dir) || !!query}
                onClick={() => fold((f) => (f.includes(dir) ? f.filter((x) => x !== dir) : [...f, dir]))}
              >
                <FolderOpen size={14} />
                <span>{project(dir)}</span>
                <small>{items.length}</small>
              </button>
              {!worker && dir && dir !== '独立文本空间' && (
                <Remove
                  title={`删除项目 ${dir}`}
                  run={() =>
                    bin.remove(
                      'project',
                      rows.filter((t) => t.workspacePath === dir).map((t) => t.id),
                      dir,
                      dir
                    )
                  }
                />
              )}
            </div>
            {(!folds.includes(dir) || query) &&
              items.map((t) => {
                const { chip, members, summary, laneCount } = rowMeta(t)
                const isSelected = t.id === selected?.id
                const archived = saved.includes(t.id)
                const archiveLabel = `${archived ? '取消归档' : '归档'} · ${t.title}`
                const match = bodySearch && query.trim() ? matches.get(t.id) : undefined
                return (
                  <div key={t.id} className="nav-task">
                    <button
                      type="button"
                      className={`orca-task-row ${isSelected ? 'is-selected' : ''}`}
                      title={t.title}
                      aria-current={isSelected || undefined}
                      onClick={() => {
                        if (pick) return pick(t.id)
                        setSelectedId(t.id)
                        if (match?.source === '工友群') {
                          linkConversation(t.id)
                          setInbox(true)
                        }
                      }}
                    >
                      <div className="row-line-1">
                        <span className="row-title">{t.title}</span>
                      </div>
                      <div className="row-line-2" style={{ alignItems: 'center', gap: 7 }}>
                        <span className="avatar-stack" title={members.join(' · ')}>
                          {members.slice(0, 3).map((member) => (
                            <SpeakerAvatar
                              key={member}
                              speaker={member}
                              fallbackVariant={'stage' in t ? t.nekoModel : undefined}
                              ring={isSelected}
                              interactive={false}
                              size={20}
                            />
                          ))}
                        </span>
                        <span className="task-models" title={summary}>
                          {summary}
                          {laneCount > 1 ? ` · ${laneCount}道` : ''}
                        </span>
                        <span
                          className={`neko-chip ${chip.cls}`}
                          style={{ height: 20, padding: '0 7px', fontSize: 12 }}
                        >
                          {chip.pulse && <i className="neko-dot neko-pulse" />}
                          {chip.text}
                        </span>
                      </div>
                      {match && (
                        <small className="nav-snippet">
                          {match.source} · {match.snippet}
                        </small>
                      )}
                    </button>
                    {isSelected && (
                      <div className="bin-row">
                        <button
                          type="button"
                          className="archive-action"
                          title={archiveLabel}
                          aria-label={archiveLabel}
                          onClick={() => {
                            const ids = archived ? saved.filter((id) => id !== t.id) : [...saved, t.id]
                            try {
                              uiPreferences.setItem('neko:archived', JSON.stringify(ids))
                              markSaved(ids)
                            } catch {
                              setSearchStatus('保存归档失败')
                            }
                          }}
                        >
                          {archived ? <ArchiveRestore size={15} /> : <Archive size={15} />}
                        </button>
                        {!worker && (
                          <Remove
                            title={`删除任务 ${t.title}`}
                            run={() => bin.remove('task', [t.id], t.title)}
                          />
                        )}
                      </div>
                    )}
                  </div>
                )
              })}
          </div>
        ))}
      </div>

      {pick ? (
        <button type="button" className="ext-launch" onClick={() => appEvents.setup.emit()}>
          <Users size={16} />
          Agent 接入中心
        </button>
      ) : (
        <WorkspaceServices workspace={workspace} />
      )}
      <SceneGallery {...scenes} current={sceneFor('auto', activeTask)} />
      {renderSidebarStatusCard()}
    </aside>
  )
}
