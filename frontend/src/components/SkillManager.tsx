import { useEffect, useState } from 'react'
import { BookOpen, FileUp } from 'lucide-react'
import { fetchJson } from '../services/api'
import type { RelayTask } from '../types/relay'

export type SkillProjects = { tasks: Pick<RelayTask, 'id' | 'workspacePath'>[]; activeId?: string }
type Preview = { sha256: string; name: string; description: string; source: string; warnings: string[] }
type Skill = Preview & {
  id: string
  core: boolean
  version: number
  previous?: { version: number }
  enabled: boolean
  models: string[]
  project: string | null
}
const labels: Record<string, string> = {
  neko: '猫猫',
  claude: '小克',
  gpt: 'GPT',
  dsh: '大肥鱼',
  kimi: 'Kimi',
  acp: 'ACP',
}
const request = <T,>(body: object) =>
  fetchJson<T>('/api/skills', { method: 'POST', body: JSON.stringify(body) })
const failure = (e: unknown) =>
  e instanceof Error && e.message !== 'HTTP 404' ? e.message : '请重启 Neko 后端后再试。'

export function SkillManager({ tasks, activeId }: SkillProjects) {
  const projects = new Map(tasks.map((t) => [t.workspacePath, t.id]))
  const [items, setItems] = useState<Skill[]>([])
  const [upgrade, setUpgrade] = useState(false),
    [core, setCore] = useState(false)
  const [expected, setExpected] = useState('')
  const [editing, setEditing] = useState<Skill>()
  const [preview, setPreview] = useState<Preview>()
  const [source, setSource] = useState('')
  const [project, setProject] = useState('')
  const [models, setModels] = useState<string[]>([])
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [adding, setAdding] = useState(false)
  const [removeId, setRemoveId] = useState('')
  const [notice, setNotice] = useState('')
  useEffect(() => {
    let current = true
    request<Skill[]>({ op: 'list' })
      .then((rows) => {
        if (current) setItems(rows)
      })
      .catch((e) => {
        if (current) setError(failure(e))
      })
      .finally(() => {
        if (current) setBusy(false)
      })
    return () => {
      current = false
    }
  }, [])
  function open(item?: Skill, updating = false) {
    setUpgrade(updating)
    setCore(item?.core ?? false)
    setExpected('')
    setSource(updating ? '' : (item?.source ?? ''))
    setEditing(item)
    setPreview(updating ? undefined : item)
    setModels(item?.models ?? [])
    setProject(item ? (item.project ?? '*') : tasks.find((t) => t.id === activeId)?.workspacePath || '')
    setAdding(true)
    setError('')
    setRemoveId('')
    setNotice('')
  }
  async function perform(op: string, id?: string, file?: File) {
    if (busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      if (op === 'preview') {
        setPreview(undefined)
        if (file && (!/^skill\.md$/i.test(file.name) || file.size > 16384))
          throw Error('请选择不超过 16 KiB 的 SKILL.md。')
        const raw = file ? await file.text() : source
        setSource(raw)
        setPreview(await request<Preview>({ op, source: raw }))
        return
      }
      const body =
        op === 'import' || op === 'configure'
          ? {
              op,
              id,
              source: editing ? undefined : preview?.source,
              expected,
              core,
              scope: project === '*' ? 'global' : 'project',
              taskId: projects.get(project),
              models,
            }
          : {
              op,
              id,
              source: op === 'update' ? preview?.source : undefined,
              expected,
              current: items.find((s) => s.id === id)?.sha256,
            }
      setItems(await request<Skill[]>(body))
      setAdding(false)
      setRemoveId('')
      setNotice(
        (
          {
            update: '已更新正文，请重新启用。',
            rollback: '已恢复上一版正文，请重新启用。',
            import: '已导入，默认停用。',
            configure: '已保存范围，请重新启用。',
            enable: '已启用，下次匹配时生效。',
            disable: '已停用。',
            remove: '已移除本机副本。',
          } as Record<string, string>
        )[op] || ''
      )
    } catch (e) {
      setError(failure(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="skills">
      {!adding && (
        <div className="ext-line skill-actions">
          <strong>本机技能 · {items.length}</strong>
          <button type="button" className="btn-orca btn-orca-primary" disabled={busy} onClick={() => open()}>
            <FileUp size={14} />
            导入技能
          </button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      {notice && (
        <p aria-live="polite" aria-atomic="true">
          {notice}
        </p>
      )}
      {adding ? (
        <fieldset disabled={busy}>
          {upgrade && <p>更新「{editing?.name}」正文，保留现有项目和模型范围，升级后停用。</p>}
          {(!editing || upgrade) && (
            <>
              <label>
                选择本机 SKILL.md（UTF-8，最大 16 KiB）
                <input
                  type="file"
                  accept=".md"
                  onChange={(e) => {
                    const file = e.target.files?.[0]
                    e.target.value = ''
                    if (file) {
                      setSource('')
                      void perform('preview', undefined, file)
                    }
                  }}
                />
              </label>
              {!preview && (
                <>
                  <textarea
                    aria-label="技能原文"
                    rows={6}
                    placeholder="也可以粘贴带 name 或一级标题的 Markdown 正文"
                    value={source}
                    onChange={(e) => setSource(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn-orca"
                    disabled={!source.trim()}
                    onClick={() => perform('preview')}
                  >
                    预览内容
                  </button>
                </>
              )}
            </>
          )}
          {preview && (
            <>
              <h3>{preview.name}</h3>
              <pre>{preview.source}</pre>
              <span className="fingerprint">正文 SHA-256　{preview.sha256}</span>
              {(!editing || upgrade) && (
                <>
                  <label>
                    核对指纹（可选，按预览原文计算）
                    <input
                      value={expected}
                      onChange={(e) => setExpected(e.target.value)}
                      placeholder="粘贴可信来源提供的 SHA-256"
                    />
                  </label>
                  <button type="button" className="btn-orca" onClick={() => setPreview(undefined)}>
                    编辑原文
                  </button>
                </>
              )}
              <p className="skill-warning">
                {preview.warnings.join(' · ') || '纯文本模式'}。仅附加正文，不加载依赖，不运行脚本。
              </p>
              {!upgrade && (
                <>
                  <label>
                    生效范围
                    <select value={project} onChange={(e) => setProject(e.target.value)}>
                      <option value="" disabled>
                        选择一个项目
                      </option>
                      {[...projects.keys()].map((root) => (
                        <option key={root} value={root}>
                          {root}
                        </option>
                      ))}
                      <option value="*">全局 · 包括未来项目</option>
                    </select>
                  </label>
                  <strong>允许接收正文的模型系列</strong>
                  <div className="skill-models">
                    {Object.entries(labels).map(([key, label]) => (
                      <button
                        type="button"
                        key={key}
                        aria-pressed={models.includes(key)}
                        onClick={() =>
                          setModels(models.includes(key) ? models.filter((k) => k !== key) : [...models, key])
                        }
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <label className="check-core">
                    <input type="checkbox" checked={core} onChange={(e) => setCore(e.target.checked)} />
                    同时用于统一工作台任务
                  </label>
                  <p>启用后向所选模型发送正文。仅导入可信内容，保存后默认停用。</p>
                </>
              )}
            </>
          )}
          <footer>
            <button
              type="button"
              className="btn-orca"
              onClick={() => {
                setAdding(false)
                setError('')
              }}
            >
              取消
            </button>
            {preview && (
              <button
                type="button"
                className="btn-orca btn-orca-primary"
                disabled={!upgrade && (!models.length || !(project === '*' || projects.has(project)))}
                onClick={() => perform(upgrade ? 'update' : editing ? 'configure' : 'import', editing?.id)}
              >
                {upgrade ? '升级并停用' : editing ? '保存并停用' : '确认导入'}
              </button>
            )}
          </footer>
        </fieldset>
      ) : (
        <>
          <p>仅向指定项目和模型附加技能正文。修改范围后需重新启用。</p>
          {!items.length && !error && !busy && (
            <article className="skill-empty">
              <BookOpen size={25} />
              <strong>还没有技能</strong>
              <span>选择 SKILL.md 或粘贴文本，先预览再导入。</span>
            </article>
          )}
          {items.map((item) => (
            <article key={item.id}>
              <div className="ext-line">
                <strong>{item.name}</strong>
                <small>
                  v{item.version} · {item.enabled ? '已启用' : '已停用'}
                  {item.core ? ' · 含统一任务' : ''}
                </small>
                <button
                  type="button"
                  className="btn-orca"
                  disabled={busy}
                  onClick={() => perform(item.enabled ? 'disable' : 'enable', item.id)}
                >
                  {item.enabled ? '停用' : '启用'}
                </button>
              </div>
              {item.description && <p>{item.description}</p>}
              <div className="skill-scope">
                {item.project ?? '全局 · 所有项目'}
                <br />
                {item.models.map((key) => labels[key]).join(' · ')}
              </div>
              {!!item.warnings.length && (
                <p className="skill-warning">{item.warnings.join(' · ')}，仅使用文本。</p>
              )}
              <footer>
                {removeId === item.id ? (
                  <>
                    <span>仅移除副本，保留源文件。</span>
                    <button
                      type="button"
                      className="btn-orca"
                      disabled={busy}
                      onClick={() => setRemoveId('')}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className="btn-orca"
                      disabled={busy}
                      onClick={() => perform('remove', item.id)}
                    >
                      确认移除
                    </button>
                  </>
                ) : (
                  <>
                    {item.previous && (
                      <button
                        type="button"
                        className="btn-orca"
                        disabled={busy}
                        onClick={() => perform('rollback', item.id)}
                      >
                        回退 v{item.previous.version} 并停用
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn-orca"
                      disabled={busy}
                      onClick={() => open(item, true)}
                    >
                      更新正文
                    </button>
                    <button type="button" className="btn-orca" disabled={busy} onClick={() => open(item)}>
                      查看与设置
                    </button>
                    <button
                      type="button"
                      className="btn-orca"
                      disabled={busy}
                      onClick={() => setRemoveId(item.id)}
                    >
                      移除
                    </button>
                  </>
                )}
              </footer>
            </article>
          ))}
          <footer>
            <button type="button" className="btn-orca" disabled={busy} onClick={() => perform('list')}>
              {busy ? '同步中…' : '刷新'}
            </button>
          </footer>
        </>
      )}
    </section>
  )
}
