import { ensureValue } from '../viewValues'
import { useCommittedCallback } from '../services/useCommittedCallback'
import { createContext, useContext, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowDownToLine, Archive, FolderOpen, RefreshCw, ShieldCheck, X } from 'lucide-react'
import './MaintenancePanel.css'

type Backup = {
  id: string
  version: string
  tasks: number
  memory: number
  busy: number
  bytes: number
  reason: string
  createdAt: string
}
type Status = {
  localMemory?: boolean
  mode: 'test' | 'release' | 'unsigned'
  version: string
  auto: boolean
  source: string
  previous?: string
  progress: string
  checkedAt?: number
  message?: string
  candidate?: string
  selected?: Backup
  canRestore?: boolean
  backups: Backup[]
}
const labels: Record<string, string> = {
  manual: '手动备份',
  import: '导入副本',
  'before-restore': '恢复前',
  'before-install': '安装前',
  'before-upgrade': '首次升级前',
}
const date = (value: string | number) => new Date(value).toLocaleString('zh-CN', { hour12: false })
const Selected = createContext<Backup | null>(null)
function BackupView() {
  const row = ensureValue(useContext(Selected), 'Selected')
  return (
    <div className="mt-preview">
      <strong>{labels[row.reason] || row.reason}</strong>
      <small>{date(row.createdAt)}</small>
      <dl>
        {Object.entries({
          任务: row.tasks,
          项目记忆: row.memory,
          占用空间:
            row.bytes < 1024 * 1024
              ? `${Math.ceil(row.bytes / 1024)} KB`
              : `${(row.bytes / 1048576).toFixed(1)} MB`,
        }).map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
    </div>
  )
}
export function MaintenancePanel() {
  const api = window.desktopAPI?.maintenance
  const dialog = useRef<HTMLDialogElement>(null)
  const [data, update] = useState<Status>(),
    [busy, lock] = useState(''),
    [error, fail] = useState('')
  const [backup, select] = useState<Backup>(),
    [tab, page] = useState<'version' | 'data'>('version'),
    [url, setUrl] = useState('')
  const active = useRef(false)
  async function run(action: string, extra: Record<string, unknown> = {}) {
    if (!api || active.current) return
    active.current = true
    lock(action)
    fail('')
    try {
      const next = (await api({ action, ...extra })) as Status
      update(next)
      if (action === 'import') select(next.selected)
      if (action === 'backup') select(undefined)
      if (action === 'feed') setUrl('')
    } catch (e) {
      fail((e as Error).message.replace(/^.*?Error: /, ''))
    } finally {
      lock('')
      active.current = false
    }
  }
  function open(section: 'version' | 'data') {
    page(section)
    select(undefined)
    dialog.current?.showModal()
    void run('status')
  }
  const openEvent = useCommittedCallback(open)
  useEffect(() => {
    if (!api) return
    let alive = true
    const refresh = () => {
      if (!active.current)
        void api({ action: 'status' })
          .then((next) => {
            if (alive && !active.current) update(next as Status)
          })
          .catch(() => {})
    }
    const migrate = () => openEvent('data')
    window.addEventListener('neko:migrate', migrate)
    refresh()
    const timer = setInterval(refresh, 30000)
    return () => {
      alive = false
      clearInterval(timer)
      window.removeEventListener('neko:migrate', migrate)
    }
  }, [openEvent, api])
  if (!api) return null
  const enabled = data?.mode !== 'unsigned'
  return (
    <>
      <button
        type="button"
        title="版本与数据"
        aria-label="版本与数据"
        className={`mt-launch${data?.candidate ? ' ready' : ''}`}
        onClick={() => open('version')}
      >
        <ArrowDownToLine size={14} />
        {data?.candidate ? `可安装 v${data.candidate}` : data ? `v${data.version}` : '版本与数据'}
      </button>
      {createPortal(
        <dialog className="ext-dialog mt" ref={dialog} aria-label="版本与数据">
          <header>
            <h2>
              <Archive size={19} />
              版本与数据
            </h2>
            <button
              type="button"
              className="icon-tiny"
              aria-label="关闭版本面板"
              onClick={() => dialog.current?.close()}
            >
              <X size={17} />
            </button>
          </header>
          <nav className="ext-tabs">
            <button type="button" aria-pressed={tab === 'version'} onClick={() => page('version')}>
              版本更新
            </button>
            <button type="button" aria-pressed={tab === 'data'} onClick={() => page('data')}>
              备份与迁移
            </button>
          </nav>
          {error && <p role="alert">{error}</p>}
          {data && (
            <fieldset disabled={!!busy || !!data.progress} className="mt-body">
              {tab === 'version' ? (
                <>
                  <details>
                    <summary>本机语义检索 · {data.localMemory ? '已安装' : '可选'}</summary>
                    <p>
                      中文 BGE 模型在本机运行。下载约 35 MB，来源为 Hugging Face 和 jsDelivr。检索不上传笔记。
                    </p>
                    <div className="mt-buttons">
                      <button className="btn-orca" type="button" onClick={() => run('localMemory')}>
                        {data.localMemory ? '重新安装' : '下载并校验'}
                      </button>
                      <button
                        className="btn-orca"
                        type="button"
                        onClick={() => run('localMemory', { local: true })}
                      >
                        从本机导入
                      </button>
                    </div>
                  </details>
                  <div className="mt-tag">
                    <ShieldCheck size={20} />
                    <div>
                      <b>Neko Relay Studio　v{data.version}</b>
                      <small>
                        {
                          {
                            test: '本地预览 · 测试签名',
                            release: '正式签名通道',
                            unsigned: '开发构建 · 安装更新未启用',
                          }[data.mode]
                        }
                      </small>
                    </div>
                  </div>
                  {enabled && (
                    <>
                      <h3>更新源</h3>
                      <code>{data.source || '尚未设置'}</code>
                      <div className="mt-buttons">
                        <button type="button" className="btn-orca" onClick={() => run('folder')}>
                          <FolderOpen size={14} />
                          选择发布目录
                        </button>
                        <button type="button" className="btn-orca" onClick={() => run('package')}>
                          选择本地更新清单
                        </button>
                      </div>
                      <details>
                        <summary>使用 HTTPS 地址</summary>
                        <input
                          type="url"
                          aria-label="更新清单地址"
                          value={url}
                          placeholder="https://…/latest.json"
                          onChange={(e) => setUrl(e.target.value)}
                        />
                        <button
                          type="button"
                          className="btn-orca"
                          disabled={!url.trim()}
                          onClick={() => run('feed', { url })}
                        >
                          核验并保存
                        </button>
                      </details>
                      <label>
                        <input
                          type="checkbox"
                          checked={data.auto}
                          disabled={!data.source}
                          onChange={(e) => run('auto', { enabled: e.target.checked })}
                        />
                        自动检查并下载已验证的新版本
                      </label>
                      <p>
                        每 6
                        小时检查一次。安装前确认并备份任务，正在执行的任务会阻止重启。首次升级前可选择当前版本的本地清单，核验并缓存回退包。
                      </p>
                      {!!data.checkedAt && <small>上次检查　{date(data.checkedAt)}</small>}
                      <div className="mt-buttons">
                        <button
                          type="button"
                          className="btn-orca btn-orca-primary"
                          disabled={!data.source}
                          onClick={() => run('check')}
                        >
                          <RefreshCw size={14} />
                          检查更新
                        </button>
                        {data.previous && (
                          <button type="button" className="btn-orca" onClick={() => run('previous')}>
                            准备回退至 v{data.previous}
                          </button>
                        )}
                      </div>
                      {data.candidate && (
                        <article>
                          <strong>v{data.candidate} · 安装包已核验</strong>
                          <p>
                            {data.canRestore
                              ? '回退时一并恢复当时的任务库，现有任务会另行备份。'
                              : '请先保存未发送的草稿并关闭终端操作。'}
                          </p>
                          <div className="mt-buttons">
                            <button type="button" className="btn-orca" onClick={() => run('dismiss')}>
                              取消
                            </button>
                            <button
                              type="button"
                              className="btn-orca btn-orca-primary"
                              onClick={() => run('install', { version: data.candidate })}
                            >
                              备份并重启安装
                            </button>
                          </div>
                        </article>
                      )}
                    </>
                  )}
                </>
              ) : (
                <>
                  <p>
                    备份任务、项目记忆、用量、截图和附件。恢复时保留本机账号、密钥、扩展授权和原生工作区。项目源文件、成员副本和检查点不随任务备份迁移。
                  </p>
                  <div className="mt-buttons">
                    <button type="button" className="btn-orca btn-orca-primary" onClick={() => run('backup')}>
                      创建备份
                    </button>
                    <button type="button" className="btn-orca" onClick={() => run('import')}>
                      导入旧版数据
                    </button>
                    <button type="button" className="btn-orca" onClick={() => run('open')}>
                      打开备份目录
                    </button>
                  </div>
                  {backup && (
                    <article>
                      <Selected.Provider value={backup}>
                        <BackupView />
                      </Selected.Provider>
                      <p>
                        {backup.busy
                          ? '这份备份包含未结束的任务。请在原版本中暂停或结束后重新备份。'
                          : '恢复会替换当前任务与项目记忆，重启前会另存当前数据。'}
                      </p>
                      <div className="mt-buttons">
                        <button type="button" className="btn-orca" onClick={() => select(undefined)}>
                          取消
                        </button>
                        <button
                          type="button"
                          className="btn-orca btn-orca-primary"
                          disabled={!!backup.busy}
                          onClick={() => run('restore', { id: backup.id })}
                        >
                          恢复并重启
                        </button>
                      </div>
                    </article>
                  )}
                  <h3>本机备份 · {data.backups.length}</h3>
                  {!data.backups.length && <small>选择旧版配置目录或 data 文件夹，即可预览导入副本。</small>}
                  {data.backups.map((row) => (
                    <div key={row.id} className="mt-row">
                      <div>
                        <b>
                          {labels[row.reason] || row.reason}　·　{row.tasks} 个任务
                        </b>
                        <small>
                          {date(row.createdAt)}　·　{row.memory} 条记忆
                        </small>
                      </div>
                      <button type="button" className="btn-orca" onClick={() => select(row)}>
                        预览
                      </button>
                    </div>
                  ))}
                </>
              )}
              <p aria-live="polite" aria-atomic="true">
                {data.progress || (busy ? '处理中…' : data.message)}
              </p>
            </fieldset>
          )}
        </dialog>,
        document.body
      )}
    </>
  )
}
