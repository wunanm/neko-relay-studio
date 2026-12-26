import { ensureValue, keyedRows } from '../viewValues'
import { useCommittedCallback } from '../services/useCommittedCallback'
import { createContext, useContext, useEffect, useState } from 'react'
import { FileUp, ShieldCheck, PackageCheck, PlugZap, RotateCcw } from 'lucide-react'
import demo from './release.neko.json?raw'
import './PackageShelf.css'

type Kind = 'plugin' | 'acp'
type Info = {
  id: string
  kind: Kind
  name: string
  description?: string
  publisher?: string
  source?: string
  file?: string
  args?: string[]
  hash: string
  fingerprint: string
  version: string
  previous?: string
  permissions: string[]
  checklist?: string[]
  draft?: string
}
type Item = Info & { enabled: boolean; grants: string[]; revision: string; previousHash?: string }
type Preview = Info & { token: string; added: string[] }
type Stats = { total: number; running: number; waiting: number; failed: number }
type Run = { id: string; checklist?: string[]; stats?: Stats; draft?: string }
type Result = { items: Item[]; preview?: Preview; result?: Run; message?: string }
const rights: Record<string, string> = {
  'tasks.count': '读取本机任务数量',
  'tasks.draft': '提供新任务草稿',
  'agent.launch': '启动本机程序',
  'agent.prompt': '接收任务提示与已授权内容',
}
const output = createContext<{ result: Run; draft: (value: string) => void } | null>(null)

function Report() {
  const { result, draft } = ensureValue(useContext(output), 'output')
  return (
    <div className="pkg-output">
      {result.stats && (
        <dl>
          {Object.entries({
            全部: result.stats.total,
            执行中: result.stats.running,
            待处理: result.stats.waiting,
            失败: result.stats.failed,
          }).map(([key, value]) => (
            <div key={key}>
              <dt>{key}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {keyedRows(result.checklist ?? [])?.map(({ item: text, rowKey }) => (
        <label key={rowKey}>
          <input type="checkbox" />
          {text}
        </label>
      ))}
      {result.draft && (
        <>
          <pre>{result.draft}</pre>
          <button
            type="button"
            className="btn-orca btn-orca-primary"
            onClick={() => draft(ensureValue(result.draft, 'result.draft'))}
          >
            填入新任务
          </button>
        </>
      )}
      {!result.checklist && !result.draft && !result.stats && <p>请先授权所需的动作。</p>}
    </div>
  )
}

function Source({ info }: { info: Info }) {
  const acp = info.kind === 'acp'
  return (
    <div className="pkg-source">
      <strong>{acp ? '本机程序' : info.publisher}</strong>
      <code>{acp ? info.file : info.source}</code>
      {acp && <code>参数　{JSON.stringify(info.args)}</code>}
      <small>{acp ? '程序文件 SHA-256' : 'Ed25519 公钥 SHA-256'}</small>
      <code>{info.fingerprint}</code>
      <small>{acp ? '配置' : '插件包'} SHA-256</small>
      <code>{info.hash}</code>
    </div>
  )
}

export function PackageShelf({ kind, draft }: { kind: Kind; draft: (value: string) => void }) {
  const api = window.desktopAPI?.extensions
  const acp = kind === 'acp'
  const [data, setData] = useState<Result>({ items: [] })
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [trust, setTrust] = useState(false)
  const [ask, setAsk] = useState(''),
    [editing, edit] = useState('')
  const [name, rename] = useState(''),
    [version, setVersion] = useState('1.0.0'),
    [args, setArgs] = useState('[]')
  const preview = data.preview
  const items = data.items.filter((item) => item.kind === kind)
  async function run(op: string, extra: Record<string, unknown> = {}, item?: Item) {
    if (!api || busy) return
    setBusy(true)
    setError('')
    try {
      const response = (await api({ op, id: item?.id, revision: item?.revision, ...extra })) as Result
      setData(response)
      setTrust(false)
      setAsk('')
      edit('')
    } catch (e) {
      setError((e as Error).message.replace(/^.*?Error: /, ''))
    } finally {
      setBusy(false)
    }
  }
  const runEvent = useCommittedCallback(run)
  useEffect(() => {
    void runEvent('list')
  }, [runEvent])
  function program(item?: Item) {
    edit(item?.id ?? 'new')
    rename(item?.name ?? '')
    setArgs(JSON.stringify(item?.args ?? []))
    setVersion(item ? '' : '1.0.0')
    setError('')
    setAsk('')
  }
  function pick() {
    try {
      const params = JSON.parse(args)
      void run(
        'program',
        { name, version, args: params },
        items.find((row) => row.id === editing)
      )
    } catch {
      setError('参数请使用 JSON 字符串数组，例如 ["acp"]。')
    }
  }
  if (!api) return <p>请在新版 Neko 桌面端管理外部扩展。</p>
  const renderExtLine = () => {
    if (!preview) return null
    return (
      <article>
        <div className="ext-line">
          <ShieldCheck size={18} />
          <strong>{preview.name}</strong>
          <small>
            {preview.previous && `v${preview.previous} → `}v{preview.version}
          </small>
        </div>
        <p>
          {acp
            ? '已计算程序指纹，安装配置不会启动程序。'
            : preview.fingerprint === '70c6171bd94ec0af2b8a11bc2555128925ae72bd31232f456a2e1aec51bc1165'
              ? '随安装包提供的本地示例，签名和预置公钥指纹均匹配。'
              : '签名有效。请通过发布者的可信渠道核对公钥指纹，来源地址由发布者声明。'}
        </p>
        <Source info={preview} />
        <p>{preview.description}</p>
        {keyedRows(preview.checklist ?? [])?.map(({ item: text, rowKey }) => (
          <div key={rowKey}>· {text}</div>
        ))}
        {preview.draft && <pre>{preview.draft}</pre>}
        <p>
          所需权限　
          {preview.permissions
            .map((key) => rights[key] + (preview.previous && preview.added.includes(key) ? '（新增）' : ''))
            .join('、') || '无需额外权限'}
        </p>
        <label>
          <input type="checkbox" checked={trust} onChange={(e) => setTrust(e.target.checked)} />
          我已核对来源与指纹，信任此{acp ? '程序及参数' : '发布者'}
        </label>
        <footer>
          <button type="button" className="btn-orca" disabled={busy} onClick={() => run('list')}>
            取消
          </button>
          <button
            type="button"
            className="btn-orca btn-orca-primary"
            disabled={!trust || busy}
            onClick={() => run('install', { confirm: trust, token: preview.token })}
          >
            {preview.previous ? '升级并停用' : '安装并保持停用'}
          </button>
        </footer>
      </article>
    )
  }
  return (
    <section className="pkg">
      <div className="ext-line">
        <strong>
          {acp ? 'ACP 成员' : '签名插件'} · {items.length}
        </strong>
        {!preview &&
          !editing &&
          (acp ? (
            <button
              type="button"
              className="btn-orca btn-orca-primary"
              disabled={busy}
              onClick={() => program()}
            >
              <PlugZap size={15} />
              接入程序
            </button>
          ) : (
            <label className="btn-orca btn-orca-primary pkg-file">
              <FileUp size={15} />
              导入或升级
              <input
                type="file"
                accept=".json"
                aria-label="选择签名插件"
                disabled={busy}
                onChange={async (e) => {
                  const file = e.target.files?.[0]
                  e.target.value = ''
                  if (!file) return
                  if (file.size > 65536) return setError('插件包不能超过 64 KiB。')
                  try {
                    await run('preview', { raw: await file.text() })
                  } catch {
                    setError('无法读取插件文件。')
                  }
                }}
              />
            </label>
          ))}
      </div>
      <p>
        {acp
          ? '接入本机 ACP v1 程序。授权后可在「新建任务」选为成员，每个任务需另行确认。'
          : '导入本地签名包。同一插件可用新版本覆盖，升级与回退都会停用插件并撤销授权。'}
      </p>
      {error && <p role="alert">{error}</p>}
      {data.message && (
        <p aria-live="polite" aria-atomic="true">
          {data.message}
        </p>
      )}
      {editing ? (
        <fieldset disabled={busy} className="skills">
          <label>
            成员名称
            <input value={name} maxLength={48} onChange={(e) => rename(e.target.value)} />
          </label>
          <label>
            配置版本
            <input value={version} placeholder="例如 1.1.0" onChange={(e) => setVersion(e.target.value)} />
          </label>
          <label>
            启动参数 · JSON 数组
            <input value={args} onChange={(e) => setArgs(e.target.value)} />
          </label>
          <p>
            选择可信的本机 .exe 文件，参数中不要填写密钥。程序以当前 Windows
            用户身份运行，临时目录无法隔离其系统权限。
          </p>
          <footer>
            <button type="button" className="btn-orca" onClick={() => edit('')}>
              取消
            </button>
            <button
              type="button"
              className="btn-orca btn-orca-primary"
              disabled={!name.trim() || !version}
              onClick={pick}
            >
              选择程序并核对
            </button>
          </footer>
        </fieldset>
      ) : preview ? (
        renderExtLine()
      ) : (
        <>
          {!items.length && !busy && (
            <article className="skill-empty">
              <PackageCheck size={25} />
              <strong>{acp ? '还没有接入 ACP 程序' : '还没有外部插件'}</strong>
              <span>
                {acp
                  ? '支持标准输入输出协议，启动与发送任务分开授权。'
                  : '支持任务统计、复核清单和任务草稿。内置扩展继续独立管理。'}
              </span>
              {!acp && (
                <button
                  type="button"
                  className="btn-orca"
                  onClick={() => run('preview', { raw: demo.trim() })}
                >
                  体验「交付前复核」
                </button>
              )}
            </article>
          )}
          {items.map((item) => {
            const renderExtLine2 = () => {
              const renderExtLine3 = () => {
                const renderAcpItemEnabled = () =>
                  acp &&
                  item.enabled && (
                    <p>
                      {item.grants.length === 2
                        ? '已加入可选成员，使用时可能产生费用。'
                        : '请分别授权启动和发送任务。'}{' '}
                      握手只验证协议，不发送任务。
                    </p>
                  )
                const renderExtLine4 = () => (
                  <div className="ext-line">
                    <strong>{item.name}</strong>
                    <small>
                      v{item.version} · {item.enabled ? '已启用' : '已停用'}
                    </small>
                    <button
                      type="button"
                      className={`btn-orca ${item.enabled ? '' : 'btn-orca-primary'}`}
                      disabled={busy}
                      onClick={() => run(item.enabled ? 'disable' : 'enable', {}, item)}
                    >
                      {item.enabled ? '停用' : '启用'}
                    </button>
                  </div>
                )
                const renderBtnOrca = () => (
                  <footer>
                    <button
                      type="button"
                      className="btn-orca"
                      disabled={busy}
                      onClick={() => setAsk(item.id)}
                    >
                      移除
                    </button>
                    {item.previous && (
                      <button
                        type="button"
                        className="btn-orca"
                        disabled={busy}
                        onClick={() => setAsk(`back:${item.id}`)}
                      >
                        <RotateCcw size={13} />
                        回退 v{item.previous}
                      </button>
                    )}
                    {acp && (
                      <button
                        type="button"
                        className="btn-orca"
                        disabled={busy}
                        onClick={() => program(item)}
                      >
                        升级配置
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn-orca btn-orca-primary"
                      disabled={busy || !item.enabled || (acp && !item.grants.includes('agent.launch'))}
                      onClick={() => run(acp ? 'probe' : 'run', {}, item)}
                    >
                      {acp ? '测试握手' : '运行插件'}
                    </button>
                  </footer>
                )
                return (
                  <article key={item.id}>
                    {renderExtLine4()}
                    <p>{acp ? item.file : item.description}</p>
                    <details>
                      <summary>{acp ? '程序来源和参数' : `签名有效 · ${item.publisher}`}　查看指纹</summary>
                      <Source info={item} />
                    </details>
                    {item.permissions.map((permission) => {
                      const allowed = item.grants.includes(permission)
                      return (
                        <div key={permission} className="ext-line ext-permission">
                          <ShieldCheck size={15} />
                          {rights[permission]}
                          <button
                            type="button"
                            disabled={!item.enabled || busy}
                            className="btn-orca"
                            onClick={() => run(allowed ? 'revoke' : 'grant', { permission }, item)}
                          >
                            {allowed ? '撤销授权' : '授权'}
                          </button>
                        </div>
                      )
                    })}
                    {renderAcpItemEnabled()}
                    {data.result?.id === item.id && (
                      <output.Provider value={{ result: data.result, draft }}>
                        <Report />
                      </output.Provider>
                    )}
                    {ask === item.id ? (
                      <footer>
                        <span>移除本机配置和保留的版本？</span>
                        <button type="button" className="btn-orca" onClick={() => setAsk('')}>
                          取消
                        </button>
                        <button
                          type="button"
                          className="btn-orca"
                          disabled={busy}
                          onClick={() => run('remove', {}, item)}
                        >
                          确认移除
                        </button>
                      </footer>
                    ) : ask === `back:${item.id}` ? (
                      <footer>
                        <span>回到 v{item.previous} 并清空授权？</span>
                        <button type="button" className="btn-orca" onClick={() => setAsk('')}>
                          取消
                        </button>
                        <button
                          type="button"
                          className="btn-orca"
                          disabled={busy}
                          onClick={() => run('rollback', {}, item)}
                        >
                          确认回退
                        </button>
                      </footer>
                    ) : (
                      renderBtnOrca()
                    )}
                  </article>
                )
              }
              return renderExtLine3()
            }
            return renderExtLine2()
          })}
          <footer>
            <button type="button" className="btn-orca" disabled={busy} onClick={() => run('list')}>
              {busy ? '处理中…' : '刷新'}
            </button>
          </footer>
        </>
      )}
    </section>
  )
}
