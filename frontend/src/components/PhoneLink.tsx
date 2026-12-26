import { ensureValue } from '../viewValues'
import { createContext, useCallback, useContext, useEffect, lazy, Suspense, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Smartphone, X, Wifi } from 'lucide-react'
import type { PhoneDevice, PhoneRequest, PhoneRights, PhoneScope, PhoneStatus } from '../types/phone'
import { nameOf } from '../services/core'
import { PhoneSetup, SharedScope } from './PhoneSetup'
import './PhoneLink.css'

type Panel = { data: PhoneStatus; busy: boolean; send: (request: PhoneRequest) => void }
const context = createContext<Panel | null>(null)
const time = (ms: number) => new Date(ms).toLocaleTimeString('zh-CN', { hour12: false })
const remaining = (until: number) => Math.max(0, Math.ceil((until - Date.now()) / 1000))
const Qr = lazy(() => import('./PairingQr'))

function describeRights(data: PhoneStatus, rights: PhoneRights) {
  return [
    !rights.chat && !rights.approve && !rights.amend && !rights.member && '仅查看',
    !!data.channels?.length && (rights.chat ? '留言与咨询' : '会话消息'),
    data.task && '进度与 Diff',
    rights.approve && '审批',
    rights.write && '确认写入',
    rights.amend && '补充要求',
    rights.member && `新需求给 ${nameOf(rights.member)}`,
  ]
    .filter(Boolean)
    .join(' · ')
}

function Access({ device }: { device: PhoneDevice }) {
  const { data, busy, send } = ensureValue(useContext(context), 'context')
  const [remember, setRemember] = useState(false)
  const [chat, setChat] = useState(false)
  const [approve, setApprove] = useState(false)
  const [write, setWrite] = useState(false)
  const [amend, setAmend] = useState(false)
  const [member, setMember] = useState('')
  const { id, check, rights } = device
  const revoke = () => send({ action: 'revoke', id })
  if (rights)
    return (
      <div className="ph-row ph-device">
        <Smartphone size={20} />
        <div>
          <strong>{device.ip}</strong>
          <small>{describeRights(data, rights)}</small>
        </div>
        <button type="button" disabled={busy} onClick={revoke}>
          撤销
        </button>
      </div>
    )
  if (!check) return null
  const hasChat = !!data.channels?.length
  function connect() {
    if (!check || busy) return
    send({
      action: 'allow',
      ...(remember && { remember }),
      id,
      check,
      chat: hasChat && chat,
      approve: !!data.task && approve,
      write: !!data.task && approve && write,
      amend: !!data.task && amend,
      member: data.task && member ? member : null,
    })
  }
  return (
    <section className="ph-device">
      <div className="ph-row">
        <strong>核对手机上的数字</strong>
        <b>{check}</b>
      </div>
      <small>
        {device.ip}　·　请在 {time(device.until)} 前确认。数字不一致请拒绝。
      </small>
      <p>默认仅查看。咨询工友或批准执行可能消耗额度。</p>
      {device.canRemember && (
        <label>
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          记住这台手机 30 天，下次仅恢复查看权限
        </label>
      )}
      {hasChat && (
        <label>
          <input
            type="checkbox"
            name="chat"
            checked={chat}
            onChange={(event) => setChat(event.target.checked)}
          />
          允许在所选会话留言、咨询工友和答复待决定事项
        </label>
      )}
      {data.task && (
        <>
          <label>
            <input
              type="checkbox"
              name="approve"
              checked={approve}
              onChange={(event) => {
                setApprove(event.target.checked)
                setWrite(false)
              }}
            />
            审批计划与交付，可拒绝
          </label>
          {approve && (
            <label>
              <input
                type="checkbox"
                name="write"
                checked={write}
                onChange={(event) => setWrite(event.target.checked)}
              />
              允许确认写入项目文件
            </label>
          )}
          <label>
            <input
              type="checkbox"
              name="amend"
              checked={amend}
              onChange={(event) => setAmend(event.target.checked)}
            />
            允许补充要求，重新提交计划
          </label>
          <label>
            新需求
            <select
              aria-label="新需求成员"
              value={member}
              onChange={(event) => setMember(event.target.value)}
            >
              <option value="">不允许新建任务</option>
              {data.members?.map((item) => (
                <option value={item.id} key={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          </label>
          {member && (
            <small>同项目单人文字任务，每次配对最多 8 条，每条确认后调用 1 次，会使用成员额度。</small>
          )}
        </>
      )}
      <div className="ph-row">
        <button type="button" disabled={busy} onClick={revoke}>
          拒绝配对
        </button>
        <button type="button" className="ph-action" disabled={busy} onClick={connect}>
          {chat || approve || amend || member ? '按所选权限连接' : '仅查看'}
        </button>
      </div>
    </section>
  )
}

function Devices() {
  const { data, busy, send } = ensureValue(useContext(context), 'context')
  const pending = data.devices?.filter((d) => d.check) ?? [],
    online = data.devices?.filter((d) => d.rights) ?? []
  return (
    <>
      {pending.map((d) => (
        <Access device={d} key={d.id} />
      ))}
      {online.map((d) => (
        <Access device={d} key={d.id} />
      ))}
      {data.code && data.pinUntil ? (
        <div className="ph-code">
          <Suspense
            fallback={
              <span aria-live="polite" aria-atomic="true">
                正在生成二维码…
              </span>
            }
          >
            <Qr value={`${data.url}/#${data.code}`} />
          </Suspense>
          <div>
            <strong>用手机相机扫码</strong>
            <small>也可以打开下方网址，输入一次性配对码</small>
            <b>{data.code}</b>
            <small>剩余 {remaining(data.pinUntil)} 秒</small>
          </div>
        </div>
      ) : (
        !pending.length && (
          <button
            type="button"
            disabled={busy || online.length >= 4 || !!remaining(data.cooldown)}
            onClick={() => send({ action: 'renew' })}
          >
            {remaining(data.cooldown) ? `冷却 ${remaining(data.cooldown)} 秒` : '生成新配对码'}
          </button>
        )
      )}
    </>
  )
}

export function PhoneLink({ scope }: { scope?: PhoneScope }) {
  const api = window.desktopAPI?.phone
  const dialog = useRef<HTMLDialogElement>(null)
  // Freeze the current context on open. A task update must never widen a pending grant.
  const [open, setOpen] = useState<PhoneScope>()
  const [ready, setReady] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [data, setData] = useState<PhoneStatus>({ cooldown: 0 })
  const version = useRef(0)
  const send = useCallback(
    async (request: PhoneRequest) => {
      if (!api) return
      const call = ++version.current
      if (request.action !== 'status') {
        setBusy(true)
        setError('')
      }
      try {
        const next = await api(request)
        if (call === version.current) {
          setData(next)
          setReady(true)
        }
      } catch (err) {
        if (call === version.current) setError((err as Error).message)
      } finally {
        if (request.action !== 'status') setBusy(false)
      }
    },
    [api]
  )
  useEffect(() => {
    if (!api || busy) return
    let disposed = false,
      timer = 0
    async function poll() {
      await send({ action: 'status' })
      if (!disposed && (open || data.url)) timer = window.setTimeout(poll, open ? 1000 : 3000)
    }
    void poll()
    return () => {
      disposed = true
      window.clearTimeout(timer)
    }
  }, [open, busy, send, api, data.url])
  if (!api) return null
  const pending = data.devices?.some((device) => device.check)
  return (
    <>
      <button
        type="button"
        className={`ph-trigger${data.url ? ' on' : ''}`}
        title="手机协作 · 选择会话或任务，在局域网内配对"
        aria-haspopup="dialog"
        disabled={busy}
        onClick={() => {
          ++version.current
          setOpen(scope ?? {})
          setReady(false)
          setError('')
          dialog.current?.showModal()
        }}
      >
        <Smartphone size={14} />
        {pending ? '确认配对' : data.url ? `共享中 · ${data.devices?.length ?? 0}` : '手机协作'}
      </button>
      {createPortal(
        <dialog
          className="ph-link"
          ref={dialog}
          aria-label="手机协作"
          onClose={(event) => {
            // Native close events are queued. Ignore one delivered after a rapid reopen.
            if (!event.currentTarget.open) setOpen(undefined)
          }}
        >
          <div className="ph-row">
            <h2>
              <Smartphone size={19} />
              手机协作
            </h2>
            <button
              type="button"
              aria-label="关闭面板"
              onClick={() => {
                setOpen(undefined)
                dialog.current?.close()
              }}
            >
              <X size={16} />
            </button>
          </div>
          {error && <p role="alert">{error}</p>}
          {!!data.remembered && (
            <button type="button" disabled={busy} onClick={() => send({ action: 'forgetPhones' })}>
              忘记已配对手机（{data.remembered}）
            </button>
          )}
          {open && !ready && !error && <p aria-live="polite">正在读取共享设置…</p>}
          {open &&
            ready &&
            (data.url ? (
              <>
                <div className="ph-row">
                  <strong>{data.task ? `任务 · ${data.title}` : '正在共享会话'}</strong>
                  <button
                    type="button"
                    className="ph-stop"
                    disabled={busy}
                    onClick={() => send({ action: 'stop' })}
                  >
                    全部断开并关闭
                  </button>
                </div>
                <SharedScope data={data} />
                <small>
                  <Wifi size={13} /> {data.url}　·　共享至 {time(ensureValue(data.until, 'data.until'))}
                </small>
                <context.Provider value={{ data, busy, send }}>
                  <Devices />
                </context.Provider>
                <details>
                  <summary>手机若提示证书不受信任，请先核对指纹</summary>
                  {data.caFingerprint && (
                    <>
                      <p>导出的本机根证书 SHA-256</p>
                      <code>{data.caFingerprint}</code>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => send({ action: 'exportCertificate' })}
                      >
                        导出本机根证书
                      </button>
                    </>
                  )}
                  <p>本次连接证书的 SHA-256 如下。若手机提示证书不受信任且无法核对，请勿继续。</p>
                  <code>{data.fingerprint}</code>
                </details>
                <small>关闭面板后继续共享。撤销会停止后续访问，已经批准的任务继续执行。</small>
              </>
            ) : (
              <PhoneSetup
                scope={open}
                data={data}
                busy={busy}
                send={send}
                cooldown={remaining(data.cooldown)}
              />
            ))}
        </dialog>,
        document.body
      )}
    </>
  )
}
