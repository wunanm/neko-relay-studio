import { ChevronDown, ChevronRight, X } from 'lucide-react'
import React, { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { estimateHarnessOverhead, resolveContextWindow } from '../services/context'
import { friendlyModelName } from '../services/models'
import type { ModelCatalog, Usage } from '../types/relay'
import { keyedRows } from '../viewValues'
import { popoverHost } from './interaction'

export interface ContextWindowProps {
  catalog: ModelCatalog
  model: string
  worker: string
  agent: string
  limited: boolean
  members: [string, { agent: string; latest: Usage; total: number; calls: number }][]
  payload: {
    history: Array<{ name: string; text: string }>
    project: unknown[]
    historyTokens: number
    projectTokens: number
    draftTokens: number
    fileTokens: number
  }
  draft: string
  files: string[]
  imagesCount: number
  libraryItems: Array<{ name: string; size?: number }>
  lastModelUsage?: Usage
}

function fmtTok(n: number): string {
  if (n <= 0) return '0'
  if (n < 1000) return String(Math.round(n))
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  return `${(n / 1000).toFixed(1)}k`
}

function fmtCap(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  return `${(n / 1000).toFixed(1)}k`
}

function fmtPct(part: number, total: number): string {
  if (total <= 0 || part <= 0) return '0.0%'
  const p = (part / total) * 100
  return `${Math.min(100, p).toFixed(1)}%`
}

export const ContextWindowPopover: React.FC<ContextWindowProps> = ({
  catalog,
  model,
  worker,
  agent,
  limited,
  members,
  payload,
  draft,
  files,
  imagesCount,
  libraryItems,
  lastModelUsage,
}) => {
  const [open, setOpen] = useState(false)
  const [expandedKey, setExpandedKey] = useState<string | null>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)

  const windowLimit = useMemo(() => resolveContextWindow(catalog, model, agent), [catalog, model, agent])
  const overhead = useMemo(() => estimateHarnessOverhead(agent), [agent])

  // File text is local. Library snippets are selected by the server only at send time.
  const refsTokens = useMemo(() => {
    const fileEst = payload.fileTokens
    const imgEst = imagesCount * 765
    const libEst = libraryItems.reduce(
      (sum, item) => sum + (item.size ? Math.min(4000, Math.ceil(item.size / 3.2)) : 540),
      0
    )
    return fileEst + imgEst + libEst
  }, [payload.fileTokens, imagesCount, libraryItems])

  const msgTokens = payload.historyTokens + payload.draftTokens

  // A usage receipt may aggregate multiple calls, so it cannot calibrate the next prompt.
  const totalUsed =
    msgTokens + overhead.systemTokens + overhead.toolsTokens + payload.projectTokens + refsTokens
  const remaining = Math.max(0, windowLimit - totalUsed)
  const usedRatio = windowLimit > 0 ? Math.min(1, totalUsed / windowLimit) : 0
  const usedPctStr = `${(usedRatio * 100).toFixed(1)}%`

  const input = lastModelUsage?.input ?? 0
  const cached = lastModelUsage?.cached
  const hasMeasuredCache = input > 0 && cached != null && cached >= 0 && cached <= input
  const cachedTokens = hasMeasuredCache ? cached : 0
  const newInputTokens = input - cachedTokens
  const cachePct = input > 0 ? (cachedTokens / input) * 100 : 0
  const newPct = 100 - cachePct
  const rows = [
    {
      key: 'messages',
      label: '消息',
      color: '#8fa8ff',
      tokens: msgTokens,
      expandable: true,
      detail: (
        <div className="ctx-detail-box">
          <div>
            携带历史 <b>{payload.history.length}</b> 条（草稿 {fmtTok(payload.draftTokens)}）
          </div>
          {payload.history.length > 0 ? (
            keyedRows(payload.history).map(({ item: m, rowKey }) => (
              <div key={rowKey} className="ctx-detail-line">
                <b>{m.name}：</b>
                {m.text.slice(0, 68)}
                {m.text.length > 68 ? '…' : ''}
              </div>
            ))
          ) : (
            <div className="ctx-detail-line">本次不携带历史消息。</div>
          )}
          {draft.trim() && (
            <div className="ctx-detail-line" style={{ color: 'var(--gold)' }}>
              <b>草稿：</b>
              {draft.slice(0, 68)}
              {draft.length > 68 ? '…' : ''}
            </div>
          )}
        </div>
      ),
    },
    {
      key: 'system',
      label: '系统提示',
      color: '#eba27a',
      tokens: overhead.systemTokens,
      expandable: true,
      detail: <div className="ctx-detail-box">{overhead.systemNote}</div>,
    },
    {
      key: 'tools',
      label: '系统工具',
      color: '#7ec4b6',
      tokens: overhead.toolsTokens,
      expandable: true,
      detail: <div className="ctx-detail-box">{overhead.toolsNote}</div>,
    },
    {
      key: 'project',
      label: '项目与协作',
      color: '#8273f7',
      tokens: payload.projectTokens,
      expandable: true,
      detail: (
        <div className="ctx-detail-box">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span>
              {payload.project.length
                ? `已附带任务需求与 ${payload.project.length - 1} 条协作记录`
                : '本次不附带任务记录'}
            </span>
          </div>
        </div>
      ),
    },
    {
      key: 'refs',
      label: '引用与资料',
      color: '#c3a6ff',
      tokens: refsTokens,
      expandable: files.length + libraryItems.length + imagesCount > 0,
      detail: (
        <div className="ctx-detail-box">
          {files.map((f) => (
            <div key={f} className="ctx-detail-line">
              @{f}
            </div>
          ))}
          {libraryItems.map((l) => (
            <div key={l.name} className="ctx-detail-line">
              📎 {l.name}
            </div>
          ))}
          {imagesCount > 0 && <div className="ctx-detail-line">🖼️ 附图 × {imagesCount}</div>}
        </div>
      ),
    },
  ]

  useLayoutEffect(() => {
    if (!open || !panelRef.current || !triggerRef.current) return
    const panel = panelRef.current
    const trigger = triggerRef.current
    const viewport = window.visualViewport
    const position = () => {
      const rect = trigger.getBoundingClientRect()
      if (!rect.width || !rect.height) {
        // A narrow workbench can replace the entire conversation with its task pane.
        setOpen(false)
        return
      }
      const left = viewport?.offsetLeft ?? 0
      const top = viewport?.offsetTop ?? 0
      const right = left + (viewport?.width ?? window.innerWidth)
      const width = Math.min(366, right - left - 16)
      const spaceAbove = rect.top - top
      const spaceBelow = top + (viewport?.height ?? window.innerHeight) - rect.bottom
      const above = spaceAbove > 340 || spaceAbove >= spaceBelow
      panel.style.width = `${width}px`
      panel.style.left = `${Math.max(left + 8, Math.min(rect.left, right - width - 8))}px`
      panel.style.maxHeight = `${Math.max(0, Math.min(580, (above ? spaceAbove : spaceBelow) - 16))}px`
      panel.style.top = above ? 'auto' : `${rect.bottom + 8}px`
      panel.style.bottom = above ? `${window.innerHeight - rect.top + 8}px` : 'auto'
    }
    position()
    const observer = new ResizeObserver(position)
    observer.observe(trigger)
    const composer = trigger.closest('.n-compose')
    if (composer) observer.observe(composer)
    const toolbar = trigger.closest('.n-tools')
    if (toolbar) for (const child of toolbar.children) observer.observe(child)

    const away = (e: Event) => {
      const node = e.target as Node
      if (!panel.contains(node) && !triggerRef.current?.contains(node)) {
        setOpen(false)
      }
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing) {
        e.preventDefault()
        e.stopPropagation()
        setOpen(false)
        triggerRef.current?.focus()
      }
    }
    document.addEventListener('focusin', away, true)
    document.addEventListener('click', away, true)
    document.addEventListener('pointerdown', away, true)
    panel.focus({ preventScroll: true })
    document.addEventListener('keydown', onKey, true)
    window.addEventListener('resize', position)
    window.addEventListener('scroll', position, true)
    viewport?.addEventListener('resize', position)
    viewport?.addEventListener('scroll', position)
    return () => {
      observer.disconnect()
      document.removeEventListener('focusin', away, true)
      document.removeEventListener('click', away, true)
      document.removeEventListener('pointerdown', away, true)
      document.removeEventListener('keydown', onKey, true)
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position, true)
      viewport?.removeEventListener('resize', position)
      viewport?.removeEventListener('scroll', position)
    }
  }, [open])

  // 环形小进度图标周长
  const r = 5.5
  const circ = 2 * Math.PI * r
  const dashOffset = circ * (1 - Math.max(0.04, usedRatio))

  const usage = `≈${fmtTok(totalUsed)} / ${fmtCap(windowLimit)}`
  const summary = `上下文窗口 · ${usage} · ${usedPctStr}`
  return (
    <>
      <button
        type="button"
        ref={triggerRef}
        className={`ctx-pill-trigger ${open ? 'is-open' : ''}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={summary}
        onClick={() => setOpen((v) => !v)}
        title={`${summary}，查看分项占用与缓存复用明细`}
      >
        <svg aria-hidden="true" width="14" height="14" viewBox="0 0 14 14" className="ctx-ring-svg">
          <circle cx="7" cy="7" r={r} fill="none" stroke="currentColor" strokeOpacity="0.5" strokeWidth="2" />
          <circle
            cx="7"
            cy="7"
            r={r}
            fill="none"
            stroke={usedRatio > 0.85 ? 'var(--bad)' : 'var(--lav)'}
            strokeWidth="2"
            strokeDasharray={circ}
            strokeDashoffset={dashOffset}
            strokeLinecap="round"
            transform="rotate(-90 7 7)"
          />
        </svg>
        <span className="ctx-pill-label">
          上下文<span>窗口</span>
        </span>
        <b className="ctx-pill-nums">{usage}</b>
        <span className="ctx-pill-pct">{usedPctStr}</span>
        <ChevronDown size={13} aria-hidden="true" className="ctx-arrow" />
      </button>

      {open &&
        createPortal(
          <div ref={panelRef} tabIndex={-1} role="dialog" aria-label="上下文窗口明细" className="ctx-popover">
            {/* 窗口标题 */}
            <div className="ctx-pop-head">
              <span className="ctx-pop-title">上下文窗口</span>
              <span className="ctx-pop-badge">本地估算</span>
              <button
                className="icon-tiny"
                type="button"
                aria-label="关闭上下文窗口"
                onClick={() => {
                  setOpen(false)
                  triggerRef.current?.focus()
                }}
              >
                <X size={14} />
              </button>
            </div>
            <small className="ctx-source">
              {worker} · {limited ? '仅估算这位工友的初始输入' : '预计下次输入'}
            </small>

            {/* 总使用率与容量 */}
            <div className="ctx-pop-usage">
              <strong>
                {totalUsed > windowLimit
                  ? `超出 ${fmtTok(totalUsed - windowLimit)}`
                  : `预计使用 ${usedPctStr}`}
              </strong>
              <span>{usage}</span>
            </div>

            {/* 多彩分段占比条 */}
            <div className="ctx-seg-bar">
              {rows
                .filter((row) => row.tokens > 0)
                .map((row) => {
                  const w = Math.max(0.8, (row.tokens / windowLimit) * 100)
                  return (
                    <i
                      key={row.key}
                      style={{ width: `${w}%`, background: row.color }}
                      title={`${row.label}: ${fmtTok(row.tokens)}`}
                    />
                  )
                })}
            </div>

            <div className="ctx-rows-list">
              <div className="ctx-cat-row is-static">
                <i className="ctx-swatch" style={{ background: 'var(--lav)' }} />
                <span>输入上下文</span>
                <span>{fmtTok(totalUsed)}</span>
                <span className="ctx-cat-pct">{usedPctStr}</span>
              </div>
              {/* 剩余空间行 */}
              <div className="ctx-cat-row is-static">
                <i className="ctx-swatch is-hollow" />
                <span className="ctx-cat-name" style={{ color: 'var(--fg-2)' }}>
                  剩余空间
                </span>
                <span className="ctx-cat-tok">{fmtTok(remaining)}</span>
                <span className="ctx-cat-pct">{fmtPct(remaining, windowLimit)}</span>
              </div>
            </div>

            {/* 底部分割线 + 缓存复用 vs 本次新增输入 */}
            <div className="ctx-cache-foot">
              <div className="ctx-source">
                {lastModelUsage
                  ? `本会话最近同档计量 · 输入 ${fmtTok(input)} · 输出 ${fmtTok(lastModelUsage.output)}`
                  : '当前工友和档位暂无计量回执'}
              </div>
              {hasMeasuredCache ? (
                <>
                  <div className="ctx-cache-bar">
                    <i
                      style={{
                        width: `${cachePct}%`,
                        background: 'linear-gradient(90deg, #6858f2, #8a78ff)',
                      }}
                    />
                    {newPct > 0 && <i style={{ width: `${newPct}%`, background: '#f2bf49' }} />}
                  </div>

                  <div className="ctx-cache-row">
                    <i className="ctx-dot" style={{ background: '#6d5ef5' }} />
                    <span className="ctx-cat-name">缓存复用上下文{hasMeasuredCache ? ' · 实测' : ''}</span>
                    <span className="ctx-cat-tok">{fmtTok(cachedTokens)}</span>
                    <span className="ctx-cat-pct" style={{ color: 'var(--fg-0)' }}>
                      {cachePct.toFixed(1)}%
                    </span>
                  </div>

                  <div className="ctx-cache-row">
                    <i className="ctx-dot" style={{ background: '#f2bf49' }} />
                    <span className="ctx-cat-name">本次新增输入</span>
                    <span className="ctx-cat-tok">{fmtTok(newInputTokens)}</span>
                    <span className="ctx-cat-pct" style={{ color: 'var(--fg-0)' }}>
                      {newPct.toFixed(1)}%
                    </span>
                  </div>
                </>
              ) : (
                <small className="ctx-source">缓存复用与新增输入暂不可用</small>
              )}
            </div>
            {members.length > 0 && (
              <section className="ctx-agents">
                <strong>本会话近期用量 · {members.length} 个模型</strong>
                {members.map(([id, report]) => {
                  const { latest, calls, total } = report
                  const limit = resolveContextWindow(catalog, id, report.agent)
                  return (
                    <div className="ctx-agent" key={id}>
                      <div>
                        <b>{friendlyModelName(id)}</b>
                        <span>{calls} 次</span>
                      </div>
                      <div>
                        最近输入 {fmtTok(latest.input)} / 参考窗口 {fmtCap(limit)}
                      </div>
                      <progress max={limit} value={latest.input} />
                      <div>
                        累计 {fmtTok(total)} Token · 最近缓存{' '}
                        {latest.cached == null ||
                        latest.input <= 0 ||
                        latest.cached > latest.input ||
                        latest.cached < 0
                          ? '未返回'
                          : fmtPct(latest.cached, latest.input)}
                      </div>
                    </div>
                  )
                })}
              </section>
            )}
            {/* 分类明细列表 */}
            <details className="ctx-rows-list">
              <summary>输入构成 · 本地估算</summary>
              {rows.map((row) => {
                const isExp = expandedKey === row.key
                return (
                  <React.Fragment key={row.key}>
                    <button
                      type="button"
                      disabled={!row.expandable}
                      className={`ctx-cat-row ${isExp ? 'is-open' : ''}`}
                      onClick={() =>
                        row.expandable && setExpandedKey((prev) => (prev === row.key ? null : row.key))
                      }
                    >
                      <i className="ctx-swatch" style={{ background: row.color }} />
                      <span className="ctx-cat-name">
                        {row.label}
                        {row.expandable && (
                          <ChevronRight size={12} className={`ctx-row-chevron ${isExp ? 'is-rot' : ''}`} />
                        )}
                      </span>
                      <span className="ctx-cat-tok">{fmtTok(row.tokens)}</span>
                      <span className="ctx-cat-pct">{fmtPct(row.tokens, windowLimit)}</span>
                    </button>
                    {isExp && row.detail}
                  </React.Fragment>
                )
              })}
            </details>
            <small className="ctx-source">
              容量来自模型配置或预设。系统开销、资料摘录和图片按本地信息估算。回执可能包含多轮调用。
            </small>
          </div>,
          popoverHost(triggerRef.current)
        )}
    </>
  )
}
