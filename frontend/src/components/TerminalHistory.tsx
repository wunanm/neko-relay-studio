import { useCallback } from 'react'
import { useOnChange } from '../useOnChange'
import { scrollByKey, useScrollRegion } from '../services/scrollRegion'
import { useEffect, useRef, useState } from 'react'
import { History, ChevronLeft, ChevronRight, RefreshCw } from 'lucide-react'
import { core, nameOf, stepTitle, type Task, type TerminalRow } from '../services/core'
import { clock } from '../services/observe'
import './TerminalHistory.css'

type Page = Awaited<ReturnType<typeof core.terminalHistory>>
const labels: Record<TerminalRow['channel'], string> = {
  stream: '接收',
  message: '回复',
  command: '执行',
  stdout: '输出',
  exit: '返回',
  tool: '函数',
  limit: '限流',
}
export function TerminalHistory({
  task,
  live,
  initial,
  select,
}: {
  task: Task
  live: boolean
  initial?: string
  select: (id: string) => void
}) {
  const calls = task.orchestration.invocations
    .filter((c) => c.native?.id || c.terminal?.length)
    .slice()
    .reverse()
  const [picked, pick] = useState(initial)
  const current = calls.find((c) => c.id === picked) ?? calls.find((c) => c.terminal?.length) ?? calls[0]
  const [pages, setPages] = useState<number[]>([])
  const before = pages.at(-1)
  const callId = current?.id
  const [error, setError] = useState(false)
  const [busy, setBusy] = useState(false)
  const [revision, refresh] = useState(0)
  const [loaded, setLoaded] = useState<{ page: Page; before?: number }>()
  const page = loaded?.page.invocationId === callId && loaded?.before === before ? loaded?.page : undefined
  const log = useRef<HTMLElement>(null)
  useScrollRegion(log)
  // Pin the first resolved invocation while browsing. A new parallel call
  // should not reuse the older-page cursor of a different invocation.
  useEffect(() => {
    if (callId && callId !== picked) {
      pick(callId)
      setPages([])
      select(callId)
    }
  }, [callId, picked, select])
  useOnChange(
    [revision, current?.status],
    useCallback(() => {
      if (!callId || !live) {
        setBusy(false)
        return
      }
      let stale = false
      setBusy(true)
      setError(false)
      core
        .terminalHistory(task.id, callId, before)
        .then((result) => {
          if (!stale && result.invocationId === callId) setLoaded({ page: result, before })
        })
        .catch(() => {
          if (!stale) setError(true)
        })
        .finally(() => {
          if (!stale) setBusy(false)
        })
      return () => {
        stale = true
      }
    }, [task.id, callId, before, live])
  )
  useEffect(() => {
    if (log.current) log.current.scrollTop = loaded?.before ? 0 : log.current.scrollHeight
  }, [loaded])
  if (!current) return <div className="th-empty">还没有成员终端记录</div>
  const rows = page?.rows ?? []
  return (
    <section className="th-log" aria-label="成员输出历史" data-invocation={callId}>
      <div className="th-control">
        <History size={16} />
        <select
          aria-label="历史调用"
          value={callId}
          onChange={(e) => {
            setPages([])
            pick(e.target.value)
            select(e.target.value)
          }}
        >
          {calls.map((c) => (
            <option key={c.id} value={c.id}>
              {nameOf(c.agentId)} · {stepTitle(c.nodeId)} · {c.startedAt ? clock(c.startedAt) : '等待'} ·{' '}
              {c.id.slice(-6)}
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={() => {
            setPages([])
            refresh((v) => v + 1)
          }}
          disabled={!live || busy}
          title="读取最新历史"
        >
          <RefreshCw size={13} /> 最新
        </button>
      </div>
      <div className="th-info" aria-live="polite" aria-atomic="true">
        <span>
          {!live
            ? '上次记录'
            : error
              ? '历史读取失败，请重试'
              : busy
                ? '同步中'
                : page?.degraded
                  ? '部分输出未归档'
                  : !page?.archived && rows.length
                    ? '仅有任务快照'
                    : '本地历史'}
        </span>
        <span>{current.startedAt && new Date(current.startedAt).toLocaleDateString('zh-CN')}</span>
        <span>{current.native?.id && `副本 ${current.native.id.slice(-7)}`}</span>
        {!!rows.length && (
          <span>
            第 {rows[0].seq}–{rows.at(-1)?.seq} 条
          </span>
        )}
        {page?.missing && <span className="th-warning">部分记录已超出保留范围或未保存</span>}
      </div>
      <section className="th-rows" ref={log} onKeyDown={scrollByKey} aria-label="历史正文">
        {rows.map((row) => (
          <div data-history-seq={row.seq} key={row.seq} data-channel={row.channel}>
            <time title={new Date(row.at).toLocaleString('zh-CN')}>{clock(row.at)}</time>
            <b>{labels[row.channel]}</b>
            <span>{row.text}</span>
          </div>
        ))}
        {!rows.length && !busy && (
          <p>{!live ? '恢复连接后读取历史' : error ? '请检查连接后重试' : '本页暂无公开输出'}</p>
        )}
      </section>
      <footer>
        <button
          type="button"
          disabled={!page?.older || !live || busy}
          onClick={() => setPages((prev) => [...prev, rows[0].seq])}
        >
          <ChevronLeft size={14} />
          更早
        </button>
        <span>按调用查看 · 每页最多 64 条</span>
        <button
          type="button"
          disabled={!pages.length || !live || busy}
          onClick={() => setPages((prev) => prev.slice(0, -1))}
        >
          较新
          <ChevronRight size={14} />
        </button>
      </footer>
    </section>
  )
}
