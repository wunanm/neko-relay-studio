import { useEffect, useMemo, useRef, useState } from 'react'
import { Trash2, X } from 'lucide-react'
import { fetchJson } from '../services/api'

type Item = { id: string; kind: 'task' | 'channel'; label: string; batch: string; at: string }
type Change = { action: 'task' | 'channel' | 'project'; ids: string[]; path?: string }
const url = '/api/orchestration/recycle'
export function useRecycle(online: boolean) {
  const [items, set] = useState<Item[]>([]),
    [pending, ask] = useState<{ change: Change; title: string } | null>()
  const [busy, wait] = useState(false),
    [error, warn] = useState('')
  const version = useRef(0)
  useEffect(() => {
    if (!online) return
    const n = ++version.current
    fetchJson<{ items: Item[] }>(url, { cache: 'no-store' })
      .then((data) => {
        if (n === version.current && Array.isArray(data.items)) {
          set(data.items)
          warn('')
        }
      })
      .catch(() => {
        if (n === version.current) warn('未能同步回收站，请重新连接。')
      })
    return () => {
      version.current++
    }
  }, [online])
  async function apply(change: Change | { action: 'restore'; batch: string }) {
    if (!online || busy) return
    ++version.current
    wait(true)
    warn('')
    try {
      const data = await fetchJson<{ items: Item[] }>(url, { method: 'POST', body: JSON.stringify(change) })
      set(data.items)
      if (change.action !== 'restore' || !data.items.length) ask(undefined)
    } catch (e) {
      warn((e as Error).message)
    } finally {
      wait(false)
    }
  }
  const keys = useMemo(
    () => ({
      removed: new Set(items.filter((i) => i.kind === 'task').map((i) => i.id)),
      channels: new Set(items.filter((i) => i.kind === 'channel').map((i) => i.id)),
    }),
    [items]
  )
  return {
    ...keys,
    items,
    pending,
    error,
    apply,
    busy,
    online,
    open: () => ask(null),
    close: () => {
      if (!busy) {
        ask(undefined)
        warn('')
      }
    },
    remove: (action: Change['action'], ids: string[], title: string, path?: string) => {
      warn('')
      ask({ change: { action, ids, path }, title })
    },
  }
}
export type Bin = ReturnType<typeof useRecycle>
export function Remove({ title, run }: { title: string; run: () => void }) {
  return (
    <button className="bin-trash" type="button" title={title} aria-label={title} onClick={run}>
      <Trash2 size={15} />
    </button>
  )
}
export function RecycleDialog({ bin: b }: { bin: Bin }) {
  const ref = useRef<HTMLDialogElement>(null),
    p = b.pending
  useEffect(() => {
    if (p !== undefined) ref.current?.showModal()
  }, [p])
  if (p === undefined) return null
  const batches = new Map<string, Item[]>()
  for (const item of b.items) {
    if (!batches.has(item.batch)) batches.set(item.batch, [])
    batches.get(item.batch)!.push(item)
  }
  return (
    <dialog
      className="neko-bin"
      ref={ref}
      aria-labelledby="bin-title"
      onCancel={(e) => {
        e.preventDefault()
        b.close()
      }}
    >
      <header>
        <h2 id="bin-title">{p ? '移入回收站？' : '回收站'}</h2>
        <button aria-label="关闭" disabled={b.busy} onClick={b.close}>
          <X size={16} />
        </button>
      </header>
      {p && (
        <>
          <strong>{p.title}</strong>
          <p>
            {p.change.action === 'project'
              ? '移除该目录下全部 ' + p.change.ids.length + ' 条任务，包括搜索范围外的记录。'
              : p.change.action === 'task'
                ? '从任务列表中移除这条任务及其专属会话。'
                : '将此会话从列表中移除。'}
          </p>
        </>
      )}
      <p>随时可恢复。磁盘文件、配置、账本和本机学习数据都会保留。</p>
      {b.error && <p role="alert">{b.error}</p>}
      {p ? (
        <footer>
          <button onClick={b.close} disabled={b.busy}>
            取消
          </button>
          <button className="bin-confirm" onClick={() => b.apply(p.change)} disabled={!b.online || b.busy}>
            移入回收站
          </button>
        </footer>
      ) : !b.items.length ? (
        <p>回收站为空</p>
      ) : (
        [...batches].map(([batch, items]) => (
          <section key={batch}>
            <div>
              {items[0].label}
              <small>
                {new Date(items[0].at).toLocaleString()} ·{' '}
                {items[0].kind === 'channel' ? '会话' : items.length + ' 条任务'}
              </small>
            </div>
            <button disabled={!b.online || b.busy} onClick={() => b.apply({ action: 'restore', batch })}>
              恢复
            </button>
          </section>
        ))
      )}
    </dialog>
  )
}
