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
  type Option,
  type Person,
  type Seat,
} from './api'

function assignmentNote(route: Option) {
  if (route.requiresSpendCap) return '可用于咨询和接力。桌面端无法核验费用上限，暂不参与任务。'
  if (route.reviewOnly) return '可独立审查，不参与工程写盘或智能编排。'
  return '会话咨询与单人、双人文本任务使用该配置。工程任务按计划分配。'
}

export function ExperimentalBadge() {
  return (
    <span className="n-experimental" title="该接入尚未完成真实账号端到端验证">
      实验性支持
    </span>
  )
}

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
    const el = ref.current
    if (!el) return
    const wide = window.matchMedia('(min-width: 1060px)')
    function position() {
      if (!el) return
      if (el.open) el.close()
      if (drawer && wide.matches) el.show()
      else el.showModal()
    }
    position()
    if (drawer) wide.addEventListener('change', position)
    return () => {
      el.close()
      wide.removeEventListener('change', position)
    }
  }, [drawer])
  return (
    <dialog
      className={drawer ? 'ns5 ns5-sheet n-drawer' : 'ns5 ns5-sheet'}
      ref={ref}
      aria-label={title}
      onCancel={close}
      onKeyDown={(event) => {
        if (
          drawer &&
          event.key === 'Escape' &&
          !event.defaultPrevented &&
          !event.currentTarget.matches(':modal')
        )
          close()
      }}
    >
      <div className="n-row">
        <h2 className="n-fill">{title}</h2>
        <button type="button" aria-label="关闭" onClick={close}>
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
  save: (title: string, members: Seat[], direct?: boolean, groupHistory?: boolean) => Promise<void>
  initial?: string
}
export function Members({ loading, people, channel, close, save, initial }: Props) {
  const [name, title] = useState(channel?.title ?? ''),
    [members, set] = useState<Seat[]>(channel?.members ?? [])
  const [editing, edit] = useState(initial),
    [error, fail] = useState(''),
    [busy, wait] = useState(false)
  const direct = channel?.kind === 'direct'
  const [history, setHistory] = useState<boolean>()
  const historyEnabled = history ?? channel?.preferences?.history ?? !channel?.preferences?.prior
  const list = [
    ...people.map((contact) => contact.id),
    ...members
      .filter((member) => !people.some((contact) => contact.id === member.id))
      .map((member) => member.id),
  ]
  function patch(id: string, data: Partial<Seat>) {
    set((old) => old.map((member) => (member.id === id ? { ...member, ...data } : member)))
  }
  async function apply() {
    if (!members.length || busy) return
    const fallback = members
      .map(
        (member) =>
          people.find((contact) => contact.id === member.id)?.name ||
          memberName(member.id, people) ||
          member.id
      )
      .slice(0, 3)
      .join('、')
    wait(true)
    fail('')
    try {
      await save(
        name.trim() || fallback + (direct ? '' : '的群聊'),
        members,
        false,
        channel ? history : historyEnabled
      )
    } catch (event) {
      fail((event as Error).message)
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
            onChange={(event) => title(event.target.value)}
          />
        </label>
      )}
      {!direct && (
        <label className="n-row n-sub">
          <input
            type="checkbox"
            aria-label="默认带群历史"
            checked={historyEnabled}
            onChange={(event) => setHistory(event.target.checked)}
          />
          <span>
            默认带群历史 ·{' '}
            {historyEnabled
              ? '最近 24 条问答，按上下文预算保留引用和历史，最多 32000 字'
              : '仅发送本条和主动引用的内容'}
          </span>
        </label>
      )}
      <div className="n-row n-sub">
        <strong className="n-fill">{direct ? '私聊对象' : `邀请工友 · ${members.length} / 32`}</strong>
        点击右侧设置型号
      </div>
      {list
        .filter((id) => !direct || members[0]?.id === id)
        .map((id) => {
          const contact = people.find((entry) => entry.id === id),
            member = members.find((entry) => entry.id === id),
            routeChoice = contact ? option(contact, member ?? seat(contact)) : undefined
          const active = editing === id
          const choose = (key: string) => patch(id, { key })
          return (
            <div key={id} className="n-select" data-on={!!member}>
              <div className="n-row">
                <button
                  type="button"
                  className="n-row n-fill"
                  aria-pressed={!!member}
                  disabled={direct || (!member && members.length >= 32)}
                  onClick={() => {
                    if (member) {
                      set(members.filter((entry) => entry.id !== id))
                      edit(undefined)
                    } else if (contact) set([...members, seat(contact)])
                  }}
                >
                  {!direct && <span className="n-check">{member && <Check size={13} />}</span>}
                  <SpeakerAvatar speaker={avatar(id, routeChoice)} size={38} interactive={false} />
                  <span className="n-fill">
                    <b>{contact?.name ?? memberName(id, people) ?? id}</b>
                    <small>
                      {routeChoice?.driver ?? '连接不可用'}
                      {routeChoice?.experimental && <ExperimentalBadge />}
                      {!routeChoice?.ready ? (loading ? ' · 核对连接中' : ' · 暂不可用') : ''}
                    </small>
                  </span>
                </button>
                {contact && (
                  <button
                    type="button"
                    className="n-option"
                    aria-label={`设置${contact.name}`}
                    aria-expanded={active}
                    onClick={() => {
                      if (!member) set([...members, seat(contact)])
                      edit(active ? undefined : id)
                    }}
                    disabled={!member && members.length >= 32}
                  >
                    <span>{detail(routeChoice)}</span>
                    <ChevronRight size={14} />
                  </button>
                )}
              </div>
              {active && contact && member && (
                <div className="n-settings">
                  <label>
                    接入方式
                    <select
                      value={routeChoice?.driver ?? ''}
                      onChange={(event) => {
                        const routes = contact.options.filter((item) => item.driver === event.target.value)
                        choose(
                          (
                            routes.find((item) => item.key === contact.defaultKey) ??
                            routes.find((item) => item.preferred && item.ready) ??
                            routes[0]
                          ).key
                        )
                      }}
                    >
                      {!routeChoice && (
                        <option value="" disabled>
                          重新选择连接
                        </option>
                      )}
                      {[...new Map(contact.options.map((item) => [item.driver, item.experimental]))].map(
                        ([driverName, experimental]) => (
                          <option key={driverName} value={driverName}>
                            {driverName}
                            {experimental ? ' · 实验性支持' : ''}
                          </option>
                        )
                      )}
                    </select>
                  </label>
                  {routeChoice && (
                    <>
                      <label>
                        模型
                        <select
                          value={routeChoice.model}
                          onChange={(event) => {
                            const variants = contact.options.filter(
                              (item) =>
                                item.driver === routeChoice.driver && item.model === event.target.value
                            )
                            choose(
                              (
                                variants.find((item) => item.effort === routeChoice.effort) ??
                                variants.find((item) => item.preferred) ??
                                variants[0]
                              ).key
                            )
                          }}
                        >
                          {[
                            ...new Map(
                              contact.options
                                .filter((item) => item.driver === routeChoice.driver)
                                .map((item) => [item.model, modelName(item)])
                            ),
                          ].map(([key, value]) => (
                            <option key={key} value={key}>
                              {value}
                            </option>
                          ))}
                        </select>
                      </label>
                      {routeChoice.effort && (
                        <fieldset className="n-row n-level" aria-label="推理强度">
                          <small>推理强度</small>
                          {contact.options
                            .filter(
                              (item) => item.driver === routeChoice.driver && item.model === routeChoice.model
                            )
                            .map((item) => (
                              <button
                                type="button"
                                key={item.key}
                                aria-pressed={item.key === member.key}
                                onClick={() => choose(item.key)}
                              >
                                {strength(item.effort)}
                                {item.preferred ? ' · 默认' : ''}
                              </button>
                            ))}
                        </fieldset>
                      )}
                      <small>
                        {!routeChoice.ready
                          ? '连接或额度暂不可用，请到接入中心核对'
                          : routeChoice.remaining != null
                            ? `剩余额度 ${routeChoice.remaining}%`
                            : routeChoice.price === 'metered'
                              ? '按量计费'
                              : '额度未核实'}{' '}
                        · {assignmentNote(routeChoice)}
                      </small>
                    </>
                  )}
                  {!direct && (
                    <label>
                      群内职责
                      <input
                        maxLength={50}
                        placeholder="如前端审查，作为发言提示，不授予权限"
                        value={member.role}
                        onChange={(event) => patch(id, { role: event.target.value })}
                      />
                    </label>
                  )}
                </div>
              )}
            </div>
          )
        })}
      {!list.length && loading && <output>正在读取本机工友…</output>}
      {!list.length && !loading && <p>尚无可用的连接，请先到工作台的「Agent 接入中心」配置成员。</p>}
      {error && <p role="alert">{error}</p>}
      <div className="n-row n-actions">
        <small className="n-fill">{channel ? '更改不会重写历史' : '建群无需目录，不调用模型'}</small>
        <button type="button" className="n-primary" disabled={!members.length || busy} onClick={apply}>
          <UserPlus size={15} />
          {channel ? '保存设置' : '创建群聊'}
        </button>
      </div>
    </Sheet>
  )
}
