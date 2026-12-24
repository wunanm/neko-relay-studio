import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Check, ChevronRight, X, UserPlus } from 'lucide-react'
import { SpeakerAvatar } from '../components/NekoIcons'
import {
  memberName,
  avatar,
  detail,
  modelName,
  option,
  seat,
  strength,
  type Channel,
  type Person,
  type Seat,
} from './api'

export function Sheet({
  drawer,
  title,
  close,
  children,
}: {
  drawer?: boolean
  title: string
  close: () => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const el = ref.current!
    el.showModal()
    return () => el.close()
  }, [])
  return (
    <dialog
      className={drawer ? 'ns5 ns5-sheet n-drawer' : 'ns5 ns5-sheet'}
      ref={ref}
      aria-label={title}
      onCancel={close}
    >
      <div className="n-row">
        <h2 className="n-fill">{title}</h2>
        <button aria-label="关闭" onClick={close}>
          <X size={17} />
        </button>
      </div>
      {children}
    </dialog>
  )
}
type Props = {
  loading: boolean
  people: Person[]
  channel?: Channel
  close: () => void
  save: (title: string, members: Seat[]) => Promise<void>
  initial?: string
}
export function Members({ loading, people, channel, close, save, initial }: Props) {
  const [name, title] = useState(channel?.title ?? ''),
    [members, set] = useState<Seat[]>(channel?.members ?? [])
  const [editing, edit] = useState(initial),
    [error, fail] = useState(''),
    [busy, wait] = useState(false)
  const direct = channel?.kind === 'direct'
  const list = [
    ...people.map((p) => p.id),
    ...members.filter((m) => !people.some((p) => p.id === m.id)).map((m) => m.id),
  ]
  function patch(id: string, data: Partial<Seat>) {
    set((old) => old.map((m) => (m.id === id ? { ...m, ...data } : m)))
  }
  async function apply() {
    if (!members.length || busy) return
    const fallback = members
      .map((m) => people.find((p) => p.id === m.id)?.name || memberName(m.id) || m.id)
      .slice(0, 3)
      .join('、')
    wait(true)
    fail('')
    try {
      await save(name.trim() || fallback + (direct ? '' : '的群聊'), members)
    } catch (e) {
      fail((e as Error).message)
      wait(false)
    }
  }
  return (
    <Sheet title={direct ? '私聊设置' : channel ? '管理群聊' : '发起群聊'} close={close}>
      {!direct && (
        <label className="n-field">
          群名称
          <input
            maxLength={80}
            placeholder="留空时用工友名字命名"
            value={name}
            onChange={(e) => title(e.target.value)}
          />
        </label>
      )}
      <div className="n-row n-sub">
        <strong className="n-fill">{direct ? '私聊对象' : '邀请工友 · ' + members.length + ' / 32'}</strong>
        点击右侧设置型号
      </div>
      {list
        .filter((id) => !direct || members[0]?.id === id)
        .map((id) => {
          const p = people.find((a) => a.id === id),
            m = members.find((a) => a.id === id),
            o = option(p, m ?? seat(p!))
          const active = editing === id
          const choose = (key: string) => patch(id, { key })
          return (
            <div key={id} className="n-select" data-on={!!m}>
              <div className="n-row">
                <button
                  className="n-row n-fill"
                  aria-pressed={!!m}
                  disabled={direct || (!m && members.length >= 32)}
                  onClick={() => {
                    if (m) {
                      set(members.filter((a) => a.id !== id))
                      edit(undefined)
                    } else if (p) set([...members, seat(p)])
                  }}
                >
                  {!direct && <span className="n-check">{m && <Check size={13} />}</span>}
                  <SpeakerAvatar speaker={avatar(id, o)} size={38} interactive={false} />
                  <span className="n-fill">
                    <b>{p?.name ?? memberName(id) ?? id}</b>
                    <small>
                      {o?.driver ?? '连接不可用'}
                      {!o?.ready ? (loading ? ' · 核对连接中' : ' · 暂不可用') : ''}
                    </small>
                  </span>
                </button>
                {p && (
                  <button
                    className="n-option"
                    aria-label={'设置' + p.name}
                    aria-expanded={active}
                    onClick={() => {
                      if (!m) set([...members, seat(p)])
                      edit(active ? undefined : id)
                    }}
                    disabled={!m && members.length >= 32}
                  >
                    <span>{detail(o)}</span>
                    <ChevronRight size={14} />
                  </button>
                )}
              </div>
              {active && p && m && (
                <div className="n-settings">
                  <label>
                    接入方式
                    <select
                      value={o?.driver ?? ''}
                      onChange={(e) => {
                        const routes = p.options.filter((x) => x.driver === e.target.value)
                        choose(
                          (
                            routes.find((x) => x.key === p.defaultKey) ??
                            routes.find((x) => x.preferred && x.ready) ??
                            routes[0]
                          ).key
                        )
                      }}
                    >
                      {!o && (
                        <option value="" disabled>
                          重新选择连接
                        </option>
                      )}
                      {[...new Set(p.options.map((x) => x.driver))].map((d) => (
                        <option key={d}>{d}</option>
                      ))}
                      {id === 'claude' && !p.options.some((x) => x.driver === 'Claude Code') && (
                        <option disabled>Claude Code · 未启用</option>
                      )}
                    </select>
                  </label>
                  {o && (
                    <>
                      <label>
                        模型
                        <select
                          value={o.model}
                          onChange={(e) => {
                            const variants = p.options.filter(
                              (x) => x.driver === o.driver && x.model === e.target.value
                            )
                            choose(
                              (
                                variants.find((x) => x.effort === o.effort) ??
                                variants.find((x) => x.preferred) ??
                                variants[0]
                              ).key
                            )
                          }}
                        >
                          {[
                            ...new Map(
                              p.options
                                .filter((x) => x.driver === o.driver)
                                .map((x) => [x.model, modelName(x)])
                            ),
                          ].map(([k, v]) => (
                            <option key={k} value={k}>
                              {v}
                            </option>
                          ))}
                        </select>
                      </label>
                      {o.effort && (
                        <div className="n-row n-level" aria-label="推理强度">
                          <small>推理强度</small>
                          {p.options
                            .filter((x) => x.driver === o.driver && x.model === o.model)
                            .map((x) => (
                              <button
                                key={x.key}
                                aria-pressed={x.key === m.key}
                                onClick={() => choose(x.key)}
                              >
                                {strength(x.effort)}
                                {x.preferred ? ' · 默认' : ''}
                              </button>
                            ))}
                        </div>
                      )}
                      <small>
                        {!o.ready
                          ? '连接或额度暂不可用，请到接入中心核对'
                          : o.remaining != null
                            ? '剩余额度 ' + o.remaining + '%'
                            : o.price === 'metered'
                              ? '按量计费'
                              : '额度未核实'}{' '}
                        · 会话咨询与单人、双人文本任务使用该配置。
                        {o.agentId.startsWith('neko:claude-')
                          ? '可独立审查，不参与工程写盘或智能编排。'
                          : '工程任务按计划分配。'}
                      </small>
                    </>
                  )}
                  {!direct && (
                    <label>
                      群内职责
                      <input
                        maxLength={50}
                        placeholder="如前端审查，作为发言提示，不授予权限"
                        value={m.role}
                        onChange={(e) => patch(id, { role: e.target.value })}
                      />
                    </label>
                  )}
                </div>
              )}
            </div>
          )
        })}
      {!list.length && loading && <p role="status">正在读取本机工友…</p>}
      {!list.length && !loading && <p>尚无可用的连接，请先到工作台的「Agent 接入中心」配置成员。</p>}
      {error && <p role="alert">{error}</p>}
      <div className="n-row n-actions">
        <small className="n-fill">{channel ? '更改不会重写历史' : '建群无需目录，不调用模型'}</small>
        <button className="n-primary" disabled={!members.length || busy} onClick={apply}>
          <UserPlus size={15} />
          {channel ? '保存设置' : '创建群聊'}
        </button>
      </div>
    </Sheet>
  )
}
