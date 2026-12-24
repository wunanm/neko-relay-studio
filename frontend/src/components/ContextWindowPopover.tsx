import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { friendlyModelName } from '../services/models';
import { ChevronRight, X } from 'lucide-react';
import type { ModelCatalog, RelayTask, Usage } from '../types/relay';
import {
  estimateHarnessOverhead,
  estimateTokens,
  resolveContextWindow
} from '../services/context';

export interface ContextWindowProps {
  catalog: ModelCatalog;
  model: string;
  directBailian?: boolean;
  task: RelayTask;
  payload: {
    history: Array<{ name: string; text: string }>;
    project: unknown[];
    raw: number;
    total: number;
    historyTokens: number;
    projectTokens: number;
    draftTokens: number;
    saved: number;
  };
  draft: string;
  files: string[];
  imagesCount: number;
  libraryItems: Array<{ name: string; size?: number }>;
  compact: boolean;
  onToggleCompact: () => void;
  contextAttached: boolean;
  onToggleContext: () => void;
  lastModelUsage?: Usage;
}

function fmtTok(n: number): string {
  if (n <= 0) return '0';
  if (n < 1000) return String(Math.round(n));
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  return `${(n / 1000).toFixed(1)}k`;
}

function fmtCap(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  return `${(n / 1000).toFixed(1)}k`;
}

function fmtPct(part: number, total: number): string {
  if (total <= 0 || part <= 0) return '0.0%';
  const p = (part / total) * 100;
  return `${Math.min(100, p).toFixed(1)}%`;
}

export const ContextWindowPopover: React.FC<ContextWindowProps> = ({
  catalog,
  model,
  directBailian = false,
  task,
  payload,
  draft,
  files,
  imagesCount,
  libraryItems,
  compact,
  onToggleCompact,
  contextAttached,
  onToggleContext,
  lastModelUsage
}) => {
  const [open, setOpen] = useState(false);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const windowLimit = useMemo(() => resolveContextWindow(catalog, model), [catalog, model]);
  const overhead = useMemo(
    () => estimateHarnessOverhead(model, directBailian),
    [model, directBailian]
  );

  // 计算引用文件/资料库/图片 & 规则 Token 估算
  const refsTokens = useMemo(() => {
    const fileEst = files.length * 620;
    const imgEst = imagesCount * 765;
    const libEst = libraryItems.reduce(
      (sum, item) => sum + (item.size ? Math.min(4000, Math.ceil(item.size / 3.2)) : 540),
      0
    );
    return fileEst + imgEst + libEst;
  }, [files.length, imagesCount, libraryItems]);

  const rulesTokens = useMemo(() => {
    const ruleText = Object.values(task.team?.rules || {}).join('\n');
    const lessonsText = (task.team?.lessons || []).join('\n');
    return estimateTokens(ruleText) + estimateTokens(lessonsText);
  }, [task.team?.rules, task.team?.lessons]);

  const msgTokens = payload.historyTokens + payload.draftTokens;

  // A usage receipt may aggregate multiple calls, so it cannot calibrate the next prompt.
  const totalUsed = msgTokens + overhead.systemTokens + overhead.toolsTokens +
    payload.projectTokens + refsTokens + rulesTokens;
  const remaining = Math.max(0, windowLimit - totalUsed);
  const usedRatio = windowLimit > 0 ? Math.min(1, totalUsed / windowLimit) : 0;
  const usedPctStr = `${(usedRatio * 100).toFixed(1)}%`;

  const input = lastModelUsage?.input ?? 0;
  const cached = lastModelUsage?.cached;
  const hasMeasuredCache = input > 0 && cached != null && cached >= 0 && cached <= input;
  const cachedTokens = hasMeasuredCache ? cached : 0;
  const newInputTokens = input - cachedTokens;
  const cachePct = input > 0 ? cachedTokens / input * 100 : 0;
  const newPct = 100 - cachePct;
  const members = useMemo(() => {
    const reports = new Map<string, { latest: Usage; total: number; calls: number }>();
    for (const step of [...(task.team?.previous || []), ...(task.team?.events || [])]) {
      if (!step.model || !step.usage) continue;
      const last = reports.get(step.model);
      reports.set(step.model, {
        latest: step.usage, calls: (last?.calls || 0) + 1,
        total: (last?.total || 0) + step.usage.input + step.usage.output
      });
    }
    return [...reports];
  }, [task.team]);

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
            携带历史：<b>{payload.raw}</b> / {payload.total} 条（草稿 {fmtTok(payload.draftTokens)}）
            {compact && payload.saved > 0 && ` · 已省 ${fmtTok(payload.saved)}`}
          </div>
          {payload.history.length > 0 ? (
            payload.history.slice(-4).map((m, idx) => (
              <div key={idx} className="ctx-detail-line">
                <b>{m.name}：</b>
                {m.text.slice(0, 68)}
                {m.text.length > 68 ? '…' : ''}
              </div>
            ))
          ) : (
            <div className="ctx-detail-line">暂无历史对话，发送首条消息后计入。</div>
          )}
          {draft.trim() && (
            <div className="ctx-detail-line" style={{ color: 'var(--gold)' }}>
              <b>草稿：</b>
              {draft.slice(0, 68)}
              {draft.length > 68 ? '…' : ''}
            </div>
          )}
        </div>
      )
    },
    {
      key: 'system',
      label: '系统提示',
      color: '#eba27a',
      tokens: overhead.systemTokens,
      expandable: true,
      detail: <div className="ctx-detail-box">{overhead.systemNote}</div>
    },
    {
      key: 'tools',
      label: '系统工具',
      color: '#7ec4b6',
      tokens: overhead.toolsTokens,
      expandable: true,
      detail: (
        <div className="ctx-detail-box">
          {overhead.toolsNote}
        </div>
      )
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
            <span>{contextAttached ? '已附带任务需求与最近 8 条协作记录' : '当前未附带项目协作记录'}</span>
            <button
              type="button"
              className="ctx-mini-action"
              onClick={onToggleContext}
            >
              {contextAttached ? '取消附带' : '立即附带'}
            </button>
          </div>
        </div>
      )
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
          {imagesCount > 0 && <div className="ctx-detail-line">🖼️ 粘贴截图 × {imagesCount}</div>}
        </div>
      )
    },
    {
      key: 'rules',
      label: '规则与记忆',
      color: '#9aa3b8',
      tokens: rulesTokens,
      expandable: rulesTokens > 0,
      detail: (
        <div className="ctx-detail-box">
          已加载 {Object.keys(task.team?.rules || {}).length} 份 AGENTS 规则与{' '}
          {task.team?.lessons?.length || 0} 条历史复盘经验
        </div>
      )
    }
  ];

  useLayoutEffect(() => {
    if (!open || !panelRef.current || !triggerRef.current) return;
    const panel = panelRef.current;
    const position = () => {
      if (!triggerRef.current) return;
      const rect = triggerRef.current.getBoundingClientRect();
      const width = Math.min(366, window.innerWidth - 16);
      const spaceAbove = rect.top;
      const spaceBelow = window.innerHeight - rect.bottom;
      const above = spaceAbove > 340 || spaceAbove >= spaceBelow;
      panel.style.width = `${width}px`;
      panel.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))}px`;
      panel.style.maxHeight = `${Math.max(0, Math.min(580, (above ? spaceAbove : spaceBelow) - 14))}px`;
      panel.style.top = above ? 'auto' : `${rect.bottom + 8}px`;
      panel.style.bottom = above ? `${window.innerHeight - rect.top + 8}px` : 'auto';
    };
    position();
    const observer = new ResizeObserver(position);
    const composer = triggerRef.current.closest('.composer');
    if (composer) observer.observe(composer);

    const away = (e: Event) => {
      const node = e.target as Node;
      if (!panel.contains(node) && !triggerRef.current?.contains(node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('focusin', away, true);
    document.addEventListener('click', away, true);
    document.addEventListener('pointerdown', away, true);
    panel.focus({ preventScroll: true });
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    return () => {
      observer.disconnect();
      document.removeEventListener('focusin', away, true);
      document.removeEventListener('click', away, true);
      document.removeEventListener('pointerdown', away, true);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
    };
  }, [open]);

  // 环形小进度图标周长
  const r = 5.5;
  const circ = 2 * Math.PI * r;
  const dashOffset = circ * (1 - Math.max(0.04, usedRatio));

  return (
    <div className="ctx-bar-wrap">
      <button
        type="button"
        ref={triggerRef}
        className={`ctx-pill-trigger ${open ? 'is-open' : ''}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((v) => !v)}
        title="点击查看上下文窗口分项占用与缓存复用明细"
      >
        <svg width="14" height="14" viewBox="0 0 14 14" className="ctx-ring-svg">
          <circle
            cx="7"
            cy="7"
            r={r}
            fill="none"
            stroke="rgba(255,236,255,0.14)"
            strokeWidth="2"
          />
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
        <span>上下文窗口</span>
        <b className="ctx-pill-nums">
          ≈{fmtTok(totalUsed)} / {fmtCap(windowLimit)}
        </b>
        <span className="ctx-pill-pct">{usedPctStr}</span>
        {compact && <em className="ctx-pill-tag">已压缩</em>}
        <span style={{ opacity: 0.65, fontSize: 10 }}>▾</span>
      </button>

      <span className="ctx-hist-meta">
        {payload.raw}/{payload.total} 条历史
      </span>

      <button
        type="button"
        className="ctx-compact-btn ml-auto"
        disabled={!compact && payload.raw < 3}
        onClick={onToggleCompact}
        title="保留最近两条原文，将更早对话提炼为关键句摘要以节省上下文"
      >
        {compact ? '还原原文' : '本地压缩'}
      </button>

      {open &&
        createPortal(
          <div
            ref={panelRef} tabIndex={-1}
            role="dialog"
            aria-label="上下文窗口明细"
            className="ctx-popover"
          >
            {/* 顶栏：标题 + 压缩状态胶囊 */}
            <div className="ctx-pop-head">
              <span className="ctx-pop-title">上下文窗口</span>
              {compact ? (
                <button
                  type="button"
                  className="ctx-pop-badge is-active"
                  onClick={onToggleCompact}
                  title="点击还原完整未压缩历史"
                >
                  已压缩{payload.saved > 0 ? ` · 省 ${fmtTok(payload.saved)}` : ''}
                </button>
              ) : payload.raw >= 3 ? (
                <button
                  type="button"
                  className="ctx-pop-badge is-clickable"
                  onClick={onToggleCompact}
                >
                  可本地压缩
                </button>
              ) : (
                <span className="ctx-pop-badge">未压缩</span>
              )}
              <button className="icon-tiny" type="button" aria-label="关闭上下文窗口"
                onClick={() => { setOpen(false); triggerRef.current?.focus(); }}><X size={14}/></button>
            </div>
            <small className="ctx-source">{friendlyModelName(model)} · 预计下次输入</small>

            {/* 总使用率与容量 */}
            <div className="ctx-pop-usage">
              <strong>{totalUsed > windowLimit ? '超出 ' + fmtTok(totalUsed - windowLimit) : '预计使用 ' + usedPctStr}</strong>
              <span>
                ≈{fmtTok(totalUsed)} / {fmtCap(windowLimit)}
              </span>
            </div>

            {/* 多彩分段占比条 */}
            <div className="ctx-seg-bar">
              {rows
                .filter((row) => row.tokens > 0)
                .map((row) => {
                  const w = Math.max(0.8, (row.tokens / windowLimit) * 100);
                  return (
                    <i
                      key={row.key}
                      style={{ width: `${w}%`, background: row.color }}
                      title={`${row.label}: ${fmtTok(row.tokens)}`}
                    />
                  );
                })}
            </div>

            <div className="ctx-rows-list">
              <div className="ctx-cat-row is-static">
                <i className="ctx-swatch" style={{background:'var(--lav)'}}/>
                <span>输入上下文</span><span>{fmtTok(totalUsed)}</span><span className="ctx-cat-pct">{usedPctStr}</span>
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
              <div className="ctx-source">{lastModelUsage ? '上次对话计量 · 输入 ' + fmtTok(input) + ' · 输出 ' + fmtTok(lastModelUsage.output) : '当前模型暂无计量回执'}</div>
              {hasMeasuredCache ? <>
              <div className="ctx-cache-bar">
                <i
                  style={{
                    width: `${cachePct}%`,
                    background: 'linear-gradient(90deg, #6858f2, #8a78ff)'
                  }}
                />
                {newPct > 0 && (
                  <i style={{ width: `${newPct}%`, background: '#f2bf49' }} />
                )}
              </div>

              <div className="ctx-cache-row">
                <i className="ctx-dot" style={{ background: '#6d5ef5' }} />
                <span className="ctx-cat-name">
                  缓存复用上下文{hasMeasuredCache ? ' · 实测' : ''}
                </span>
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
              </> : <small className="ctx-source">缓存复用与新增输入暂不可用</small>}
            </div>
            {task.team && <section className="ctx-agents">
              <strong>协作成员用量 · {members.length} 个模型</strong>
              {!members.length && <small className="ctx-source">等待成员返回用量</small>}
              {members.map(([id, report]) => {
                const { latest, calls, total } = report;
                const limit = resolveContextWindow(catalog,id);
                return <div className="ctx-agent" key={id}>
                  <div><b>{friendlyModelName(id)}</b><span>{calls} 次</span></div>
                  <div>最近输入 {fmtTok(latest.input)} / 参考窗口 {fmtCap(limit)}</div>
                  <progress max={limit} value={latest.input} />
                  <div>累计 {fmtTok(total)} Token · 最近缓存 {latest.cached == null || latest.input <= 0 || latest.cached > latest.input || latest.cached < 0 ? '未返回' : fmtPct(latest.cached,latest.input)}</div>
                </div>;
              })}
            </section>}
            {/* 分类明细列表 */}
            <details className="ctx-rows-list"><summary>输入构成 · 本地估算</summary>
              {rows.map((row) => {
                const isExp = expandedKey === row.key;
                return (
                  <React.Fragment key={row.key}>
                    <button
                      type="button"
                      disabled={!row.expandable}
                      className={`ctx-cat-row ${isExp ? 'is-open' : ''}`}
                      onClick={() =>
                        row.expandable &&
                        setExpandedKey((prev) => (prev === row.key ? null : row.key))
                      }
                    >
                      <i className="ctx-swatch" style={{ background: row.color }} />
                      <span className="ctx-cat-name">
                        {row.label}
                        {row.expandable && (
                          <ChevronRight
                            size={12}
                            className={`ctx-row-chevron ${isExp ? 'is-rot' : ''}`}
                          />
                        )}
                      </span>
                      <span className="ctx-cat-tok">{fmtTok(row.tokens)}</span>
                      <span className="ctx-cat-pct">{fmtPct(row.tokens, windowLimit)}</span>
                    </button>
                    {isExp && row.detail}
                  </React.Fragment>
                );
              })}

            </details>
            <small className="ctx-source">容量来自模型配置或预设。计量可能包含多轮调用，与实时窗口占用有差异。</small>
          </div>,
          document.body
        )}
    </div>
  );
};
