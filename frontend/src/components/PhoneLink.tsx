import { Smartphone, X } from 'lucide-react'
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { PhoneRequest, PhoneScope, PhoneStatus } from '../types/phone'
import { ErrorBoundary } from './ErrorBoundary'
import './PhoneLink.css'

// Keep live status and disconnect available even if the pairing UI fails to load.
const PhoneSharing = lazy(() => import('./PhoneSharing'))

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
  const online = data.devices?.some((device) => device.rights)
  const statusLabel = pending ? '确认配对' : data.url ? `共享中 · ${data.devices?.length ?? 0}` : '手机协作'
  return (
    <>
      <button
        type="button"
        className={`ph-trigger${data.url ? ' on' : ''}`}
        title="手机协作 · 选择会话或任务，在局域网内配对"
        aria-label={statusLabel}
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
        <span>{statusLabel}</span>
      </button>
      {online && (
        <button
          type="button"
          className="ph-disconnect"
          aria-label="手机已连接 · 一键断连"
          title="断开全部手机并关闭本次共享。保留已记住的授权。"
          disabled={busy}
          onClick={() => send({ action: 'stop' })}
        >
          <span>手机已连接 · </span>一键断连
        </button>
      )}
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
          {data.trustError && (
            <>
              <p role="alert">
                无法确认手机授权已保存或撤销，自动重连已暂停。请先清除所有手机授权再重新配对。
              </p>
              <button type="button" disabled={busy} onClick={() => send({ action: 'forgetPhones' })}>
                清除授权记录
              </button>
            </>
          )}
          {!!data.remembered && (
            <button type="button" disabled={busy} onClick={() => send({ action: 'forgetPhones' })}>
              忘记已配对手机（{data.remembered}）
            </button>
          )}
          {open && !ready && !error && <p aria-live="polite">正在读取共享设置…</p>}

          {open && ready && (
            <>
              {data.url && (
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
              )}
              <ErrorBoundary>
                <Suspense fallback={<p role="status">正在打开手机协作…</p>}>
                  <PhoneSharing data={data} busy={busy} send={send} scope={open} />
                </Suspense>
              </ErrorBoundary>
            </>
          )}
        </dialog>,
        document.body
      )}
    </>
  )
}
