import { useCommittedCallback } from '../services/useCommittedCallback'
import { createContext, useContext, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  UsersRound,
  ChevronRight,
  X,
  Plus,
  PlugZap,
  Check,
  Settings2,
  ArrowRight,
  RefreshCw,
} from 'lucide-react'
import { catSeat } from '../services/models'
import { DEFAULT_MODEL_CATALOG } from '../types/relay'
import { reasons, registerNames } from '../services/core'
import { SpeakerAvatar } from './NekoIcons'
import { DriverSetup, type DriverChoice, type DriverDiscovery, type DriverBinding } from './DriverSetup'
import './MemberCenter.css'

type Member = {
  cli?: { stream: boolean; resume: boolean; workspace: boolean; tools: boolean; receipt: string }
  id: string
  provider: string
  model: string
  name: string
  enabled: boolean
  remaining?: number
  custom?: boolean
  effort?: string
  base?: string
  hasKey?: boolean
  reason?: string
  status: string
  checkedAt?: string
}
type Info = {
  drivers?: DriverBinding[]
  choice?: DriverChoice
  discovery?: DriverDiscovery
  members: Member[]
  done: boolean
  encryption: boolean
  unreadable: boolean
}
type Environment = { node: string; git?: string; codex: boolean; agy: boolean; shell: string }
const profiles: Record<string, [string, string, string]> = {
  compatible: ['', '', ''],
  local: ['本机模型', 'http://127.0.0.1:11434/v1', ''],
  moonshot: ['Kimi', 'https://api.moonshot.cn/v1', ''],
  bailian: ['百炼', 'https://dashscope.aliyuncs.com/compatible-mode/v1', ''],
}
const isCat = (m: Member) => m.provider === 'antigravity'
// Each Gemini tier has a dispatch ID, but the CLI session is shared.
function connections(members: Member[]) {
  const firstCat = members.find(isCat)
  return members.filter((m) => !isCat(m) || m === firstCat)
}
const labels: Record<string, string> = {
  available: '已连接',
  unavailable: '不可用',
  configured: '已配置',
  unknown: '待验证',
  checking: '检查中',
}
const levels: Record<string, string> = { low: '低', medium: '中', high: '高', xhigh: '超高' }
const catAvatars = DEFAULT_MODEL_CATALOG.nekoModels.map((m) => `neko:${m.id}`)
const defaultForm = { id: '', name: '', base: '', model: '', effort: '', key: '' }
const Env = createContext<Environment | undefined>(undefined)
function EnvironmentCheck() {
  const env = useContext(Env)
  if (!env) return <p>正在检测本机环境…</p>
  return (
    <div className="mc-checks">
      {[
        ['Node.js', env.node],
        ['终端', env.shell],
        ['Git', env.git || '未检测到，可选'],
        ['Codex CLI', env.codex ? '已安装' : '未检测到'],
        ['Antigravity CLI', env.agy ? '已安装' : '未检测到'],
      ].map(([key, value]) => (
        <div key={key}>
          <span>{key}</span>
          <b>{value}</b>
        </div>
      ))}
    </div>
  )
}

function AntigravityMember({
  cats,
  avatar,
  busy,
  run,
}: {
  cats: Member[]
  avatar: string
  busy: string
  run: (action: string, data: Record<string, unknown>) => Promise<unknown>
}) {
  const [expanded, expand] = useState(false)
  const enabled = cats.filter((m) => m.enabled)
  const active = enabled[0] ?? cats[0]
  const available = enabled.filter((m) => m.status === 'available')
  const remaining = cats.find((m) => m.remaining != null)?.remaining
  const failed = enabled.length > 0 && enabled.every((m) => m.status === 'unavailable')
  const status = !enabled.length
    ? 'disabled'
    : available.length
      ? 'available'
      : failed
        ? 'unavailable'
        : 'unknown'
  const reason = failed && enabled[0]?.reason
  const families = [...new Set(cats.map((m) => catSeat(m.id)))]
  const enabledFamilies = new Set(enabled.map((m) => catSeat(m.id))).size
  const statusText =
    status === 'disabled'
      ? '已停用'
      : available.length && available.length < enabled.length
        ? '部分可用'
        : labels[status]
  return (
    <section className="mc-member mc-antigravity" data-enabled={!!enabled.length}>
      <SpeakerAvatar speaker={avatar} size={36} interactive={false} />
      <div>
        <strong>哈基米 · Antigravity</strong>{' '}
        <small data-status={status} aria-live="polite">
          {cats.some((m) => m.id === busy) ? '检测中…' : statusText}
        </small>
        <p>
          Gemini 共享额度 {remaining == null ? '未知' : `${remaining}%`} · {enabledFamilies}/{families.length}{' '}
          个型号已启用
        </p>
        {reason && <p>{reasons[reason] ?? reason}</p>}
      </div>
      <div className="mc-actions">
        <button
          type="button"
          className="btn-orca"
          disabled={!!busy}
          onClick={() => run('test', { id: active.id })}
        >
          <PlugZap size={13} />
          测试连接
        </button>
        <button
          type="button"
          className="btn-orca mc-disclose"
          aria-expanded={expanded}
          aria-controls="mc-models"
          onClick={() => expand(!expanded)}
        >
          型号设置
          <ChevronRight size={13} />
        </button>
      </div>
      <div id="mc-models" hidden={!expanded}>
        <div className="mc-tier-heading">
          <span>启用的思考档位</span>
          <button
            type="button"
            disabled={!!busy || enabled.length === cats.length}
            onClick={() => run('toggle', { id: active.id, allTiers: true, enabled: true })}
          >
            全部启用
          </button>
          <button
            type="button"
            disabled={!!busy || !enabled.length}
            onClick={() => run('toggle', { id: active.id, allTiers: true, enabled: false })}
          >
            全部停用
          </button>
        </div>
        {families.map((seat) => {
          const variants = cats.filter((m) => catSeat(m.id) === seat)
          const name = variants[0].name.split(' · ')[0]
          return (
            <fieldset key={seat} className="mc-tiers" aria-label={name}>
              <span>{name}</span>
              {Object.entries(levels).map(([tier, label]) => {
                const m = variants.find((v) => v.id === `${seat}-${tier}`)
                if (!m) return null
                const unavailable = m.status === 'unavailable'
                const detail = m.reason ? (reasons[m.reason] ?? m.reason) : labels[m.status]
                return (
                  <button
                    type="button"
                    key={tier}
                    disabled={!!busy}
                    aria-pressed={m.enabled}
                    title={`${m.model} · ${detail}`}
                    aria-label={`${name} · ${label}${unavailable ? ` · ${detail}` : ''}`}
                    onClick={() => run('toggle', { id: m.id, enabled: !m.enabled })}
                  >
                    {m.enabled && <Check size={12} />}
                    {label}
                    {unavailable && <span aria-hidden="true">!</span>}
                  </button>
                )
              })}
            </fieldset>
          )
        })}
        {cats.some((m) => m.status === 'unavailable') && <p>标有 ! 的档位当前不可用。</p>}
      </div>
    </section>
  )
}

export function MemberCenter({
  compact,
  empty,
  ready,
  start,
}: {
  compact?: boolean
  empty: boolean
  ready: boolean
  start: (id?: string, page?: boolean) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const api = window.desktopAPI?.members
  const [info, update] = useState<Info>()
  const [env, describe] = useState<Environment>()
  const [step, goto] = useState(0)
  const [busy, lock] = useState('')
  const [error, fail] = useState('')
  const [form, edit] = useState<typeof defaultForm>()
  const [deleting, remove] = useState('')
  const [active, show] = useState(false)
  const [avatar, setAvatar] = useState('')
  const remainingAvatars = useRef<string[]>([])
  const first = useRef(false)
  const members = info?.members ?? []
  const current = members.find((m) => m.id === form?.id)
  const codex = current?.id === 'codex'
  const [starter, pickStarter] = useState('')
  const wizard = step > 0
  const selected = members.filter((m) => m.enabled)
  const verified = selected.filter((m) => m.status === 'available')
  const chosen = verified.find((m) => m.id === starter) ?? verified[0]
  function apply(next: Info) {
    update(next)
    registerNames(next.members.map((m) => ({ agentId: m.id, displayName: m.name })))
  }
  async function run(action: string, data: Record<string, unknown> = {}) {
    if (!api) return
    lock(action === 'test' ? String(data.id) : action)
    fail('')
    try {
      const next = (await api({ action, ...data })) as Info
      if (next) apply(next)
      if (['toggle', 'configure', 'save', 'remove', 'test'].includes(action))
        window.dispatchEvent(new Event('neko:members-changed'))
      if (action === 'save' || action === 'configure' || action === 'remove') {
        edit(undefined)
        remove('')
      }
      return true
    } catch (e) {
      fail((e as Error).message.replace(/^.*?Error: /, ''))
      return false
    } finally {
      lock('')
    }
  }
  function scan() {
    api?.({ action: 'environment' })
      .then((data) => describe(data as Environment))
      .catch(() => fail('本机检测失败，请重试。'))
  }
  function open(firstRun = false) {
    // Draw once per opening, without replacement or repeats across rounds.
    const pool = remainingAvatars.current.length ? remainingAvatars.current : catAvatars
    const choices = pool.length > 1 ? pool.filter((id) => id !== avatar) : pool
    const next = choices[Math.floor(Math.random() * choices.length)]
    remainingAvatars.current = pool.filter((id) => id !== next)
    setAvatar(next)
    show(true)
    goto(firstRun ? 1 : 0)
    edit(undefined)
    remove('')
    fail('')
    scan()
    if (!firstRun) void run('list')
  }
  const openEvent = useCommittedCallback(open)
  const applyEvent = useCommittedCallback(apply)
  useEffect(() => {
    if (!api || !ready || first.current) return
    first.current = true
    api({ action: 'list' })
      .then((result) => {
        const data = result as Info
        applyEvent(data)
        if (empty && !data.done && !data.unreadable) openEvent(true)
      })
      .catch(() => {
        first.current = false
      })
  }, [openEvent, applyEvent, api, ready, empty])
  useEffect(() => {
    const launch = () => open()
    window.addEventListener('neko:setup-members', launch)
    return () => window.removeEventListener('neko:setup-members', launch)
  })
  useEffect(() => {
    if (active) dialog.current?.showModal()
  }, [active])
  if (!api) return null
  async function close(create = false, demo = false, page = false) {
    if (wizard && !(await run('finish'))) return
    edit(undefined)
    dialog.current?.close()
    show(false)
    if (create) start(demo ? chosen?.id : undefined, page)
  }
  async function verify() {
    goto(3)
    for (const m of connections(selected)) await run('test', { id: m.id })
  }
  const set = (k: keyof typeof defaultForm, v: string) => edit((f) => f && { ...f, [k]: v })
  const renderBtnOrca = () => {
    return (
      <footer>
        {wizard && (
          <button type="button" className="btn-orca" disabled={!!busy} onClick={() => void close()}>
            稍后设置
          </button>
        )}
        {step > 1 && (
          <button type="button" className="btn-orca" disabled={!!busy} onClick={() => goto(step - 1)}>
            上一步
          </button>
        )}
        {step === 1 ? (
          <button type="button" className="btn-orca btn-neko" onClick={() => goto(2)}>
            组建团队
            <ArrowRight size={13} />
          </button>
        ) : step === 2 ? (
          <button
            type="button"
            disabled={!selected.length || !!busy}
            className="btn-orca btn-neko"
            onClick={() => void verify()}
          >
            验证连接
          </button>
        ) : (
          <button
            type="button"
            disabled={!!busy || !selected.length}
            className="btn-orca btn-neko"
            onClick={() => void close(true)}
          >
            创建任务
            <ArrowRight size={14} />
          </button>
        )}
      </footer>
    )
  }
  return (
    <>
      {!compact && (
        <button type="button" className="ext-launch" onClick={() => open()}>
          <UsersRound size={16} />
          Agent 接入中心
          <ChevronRight size={14} />
        </button>
      )}
      {active &&
        createPortal(
          <dialog
            className="ext-dialog mc"
            ref={dialog}
            aria-labelledby="mc-title"
            onCancel={(e) => {
              e.preventDefault()
              if (!busy) form ? edit(undefined) : void close()
            }}
          >
            <header>
              <h2 id="mc-title">
                <UsersRound size={19} />
                {wizard ? '欢迎使用 Neko' : 'Agent 接入中心'}
              </h2>
              <button
                type="button"
                className="icon-tiny"
                aria-label="关闭接入中心"
                disabled={!!busy}
                onClick={() => void close()}
              >
                <X size={17} />
              </button>
            </header>
            {wizard && (
              <div className="mc-steps">
                {['检查环境', '组建团队', '验证连接'].map((s, i) => (
                  <span key={s} aria-current={i + 1 === step ? 'step' : undefined}>
                    {i + 1}　{s}
                  </span>
                ))}
              </div>
            )}
            {info?.unreadable && <p role="alert">成员配置读取失败，原文件已保留。</p>}
            {(step === 1 || (!wizard && !form)) && (
              <details className="mc-env" open={step === 1 || undefined}>
                <summary>本机环境 · 检测已安装的客户端</summary>
                <Env.Provider value={env}>
                  <EnvironmentCheck />
                </Env.Provider>
                <p>
                  已登录的官方客户端可直接复用。未登录时，请在对应的官方客户端完成登录，再回来测试。只接入一名成员也可以开始。
                </p>
                <div className="mt-buttons">
                  <button type="button" className="btn-orca" onClick={scan}>
                    <RefreshCw size={12} />
                    重新检测
                  </button>
                  {window.desktopAPI?.maintenance && (
                    <button
                      type="button"
                      className="btn-orca"
                      onClick={() => {
                        dialog.current?.close()
                        show(false)
                        window.dispatchEvent(new Event('neko:migrate'))
                      }}
                    >
                      迁移旧版任务
                    </button>
                  )}
                </div>
              </details>
            )}
            {step !== 1 && !form && (
              <>
                <div className="mc-title">
                  <b>我的团队</b>
                  <small>
                    已启用 {connections(selected).length} 个连接 · 已验证 {connections(verified).length} 个
                  </small>
                  {step !== 3 && (
                    <button
                      type="button"
                      className="btn-orca"
                      disabled={!!busy}
                      onClick={() => {
                        edit(defaultForm)
                        fail('')
                      }}
                    >
                      <Plus size={14} />
                      添加 API
                    </button>
                  )}
                </div>
                <small>
                  启用后可参与选人。已验证按连接检查结果统计，实际执行还受登录、额度和任务权限限制。若调用失败，请先测试连接。
                </small>
                {step !== 3 && !!info?.drivers?.length && (
                  <DriverSetup
                    rows={info.drivers}
                    members={members}
                    busy={!!busy}
                    encryption={info.encryption}
                    lock={lock}
                    invoke={async (body) => {
                      const result = (await api(body)) as Info
                      apply(result)
                      return result
                    }}
                  />
                )}
                <div className="mc-roster">
                  {connections(members).map((m) => {
                    const renderMcMember = () => {
                      return (
                        <section className="mc-member" key={m.id} data-enabled={m.enabled}>
                          <SpeakerAvatar speaker={m.id} size={36} interactive={false} />
                          <div>
                            <strong>{m.name}</strong>{' '}
                            <small data-status={m.status}>
                              {busy === m.id
                                ? '检测中…'
                                : m.enabled
                                  ? (labels[m.status] ?? m.status)
                                  : '已停用'}
                            </small>
                            <p>
                              {m.model}
                              {m.effort ? ` · 思考${levels[m.effort]}` : ''} ·{' '}
                              {m.remaining == null ? '额度未知' : `额度 ${m.remaining}%`}
                            </p>
                            <p>
                              {m.checkedAt
                                ? `最近检查 · ${new Date(m.checkedAt).toLocaleString()}`
                                : '暂无连接检查时间'}
                            </p>
                            {m.cli && (
                              <p>
                                {m.cli.stream ? '流式事件' : '完整回复'} ·{' '}
                                {m.cli.workspace ? '可授权工作区' : '仅文本'} ·{' '}
                                {m.cli.resume ? '原生续接' : '无续接'} ·{' '}
                                {m.cli.receipt === 'read_only' ? '只读回执核对' : '仅确认退出'} · 用量依回执
                              </p>
                            )}
                            {m.reason && <p>{reasons[m.reason] ?? m.reason}</p>}
                          </div>
                          <div className="mc-actions">
                            <button
                              type="button"
                              className="btn-orca"
                              disabled={!!busy}
                              onClick={() => run('test', { id: m.id })}
                            >
                              <PlugZap size={13} />
                              测试连接
                            </button>
                            {(m.custom || m.id === 'codex') && (
                              <button
                                type="button"
                                className="btn-orca"
                                aria-label={`配置${m.name}`}
                                disabled={!!busy}
                                onClick={() => {
                                  edit({
                                    id: m.id,
                                    name: m.name,
                                    base: m.base ?? '',
                                    model: m.model,
                                    key: '',
                                    effort: m.effort ?? '',
                                  })
                                  remove('')
                                  fail('')
                                }}
                              >
                                <Settings2 size={14} />
                              </button>
                            )}
                            <button
                              type="button"
                              role="switch"
                              aria-label={`启用${m.name}`}
                              aria-checked={m.enabled}
                              className="mc-toggle"
                              disabled={!!busy}
                              onClick={() => run('toggle', { id: m.id, enabled: !m.enabled })}
                            >
                              <i />
                            </button>
                          </div>
                        </section>
                      )
                    }
                    return isCat(m) ? (
                      <AntigravityMember
                        key="antigravity"
                        cats={members.filter(isCat)}
                        avatar={avatar}
                        busy={busy}
                        run={run}
                      />
                    ) : (
                      renderMcMember()
                    )
                  })}
                  {!members.length && <p>可以添加兼容 Chat Completions 的模型，或者安装并登录官方 CLI。</p>}
                </div>
                <p>
                  普通检测只查询客户端或模型目录。真实自检会消耗额度。停用只影响后续调度。自定义 API
                  需要在每个任务中单独确认。
                </p>
              </>
            )}
            {step === 3 && !busy && !form && (
              <div className="mc-start">
                {chosen ? (
                  <>
                    <strong>试做第一个任务</strong>
                    <p>
                      选好成员后，试做一个能打勾的待办网页，或先写三条验收标准。示例只填入草稿，确认计划后才调用成员。
                    </p>
                    <label>
                      执行成员
                      <select value={chosen.id} onChange={(e) => pickStarter(e.target.value)}>
                        {verified.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <div className="mc-examples">
                      <button
                        type="button"
                        className="btn-orca btn-neko"
                        onClick={() => void close(true, true, true)}
                      >
                        试做待办网页
                        <ArrowRight size={14} />
                      </button>
                      <button type="button" className="btn-orca" onClick={() => void close(true, true)}>
                        试写验收标准
                      </button>
                    </div>
                  </>
                ) : (
                  <p>尚未验证可用成员。可以返回上一步添加 API、检查登录或重试连接，也能先起草自己的需求。</p>
                )}
              </div>
            )}
            {form && (
              <form
                className="mc-form"
                onSubmit={(e) => {
                  e.preventDefault()
                  void run(codex ? 'configure' : 'save', form)
                }}
              >
                <h3>{codex ? 'Codex 订阅设置' : form.id ? '编辑 API 成员' : '添加 API 成员'}</h3>
                {!form.id && (
                  <div className="ct-filters">
                    {Object.entries(profiles).map(([k, [name, base, model]]) => (
                      <button
                        type="button"
                        key={k}
                        onClick={() => edit({ ...defaultForm, name, base, model })}
                      >
                        {name || '自定义'}
                      </button>
                    ))}
                  </div>
                )}
                {!codex && (
                  <>
                    <label>
                      成员名称
                      <input
                        className="orca-input"
                        required
                        maxLength={40}
                        value={form.name}
                        onChange={(e) => set('name', e.target.value)}
                      />
                    </label>
                    <label>
                      API 地址
                      <input
                        className="orca-input"
                        required
                        type="url"
                        value={form.base}
                        placeholder="https://…/v1"
                        onChange={(e) => set('base', e.target.value)}
                      />
                    </label>
                    <label>
                      API Key
                      <input
                        className="orca-input"
                        type="password"
                        autoComplete="off"
                        disabled={!info?.encryption}
                        value={form.key}
                        placeholder={current?.hasKey ? '已加密，留空沿用原密钥' : '本机无鉴权服务可留空'}
                        onChange={(e) => set('key', e.target.value)}
                      />
                    </label>
                    <small>
                      {info?.encryption
                        ? '密钥由当前系统账号加密保存。更换地址需要重新填写。'
                        : '系统加密不可用，只能配置免密服务。'}
                    </small>
                  </>
                )}
                <label>
                  模型 ID
                  <input
                    className="orca-input"
                    required
                    maxLength={160}
                    value={form.model}
                    onChange={(e) => set('model', e.target.value)}
                  />
                </label>
                <fieldset className="ct-filters" aria-label="思考档位">
                  {['', 'low', 'medium', 'high', ...(codex ? ['xhigh'] : [])].map((v) => (
                    <button
                      key={v}
                      type="button"
                      aria-pressed={form.effort === v}
                      onClick={() => set('effort', v)}
                    >
                      {levels[v] ?? '默认'}
                    </button>
                  ))}
                </fieldset>
                <p>
                  {codex
                    ? '默认会按规划、开发及审查步骤选择思考档位。'
                    : '仅对支持 reasoning_effort 的模型指定档位。保存变更后，新任务需重新选择此连接。'}
                </p>
                <footer>
                  {current?.custom && (
                    <button
                      type="button"
                      className="btn-orca"
                      onClick={() => (deleting ? void run('remove', { id: form.id }) : remove(form.id))}
                    >
                      {deleting ? '确认移除连接' : '移除'}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn-orca"
                    onClick={() => {
                      edit(undefined)
                      fail('')
                    }}
                  >
                    取消
                  </button>
                  <button type="submit" className="btn-orca btn-neko" disabled={!!busy}>
                    <Check size={14} />
                    保存
                  </button>
                </footer>
              </form>
            )}
            {error && <p role="alert">{error}</p>}
            {!form && renderBtnOrca()}
          </dialog>,
          document.body
        )}
    </>
  )
}
