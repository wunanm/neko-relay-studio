import '../styles/inspection.css'
import '../styles/relay.css'
import { GitBranch, MessageSquarePlus, RefreshCw, Trash2 } from 'lucide-react'
import React, { useCallback, useEffect, useState } from 'react'
import { relayApi } from '../services/api'
import type { Task } from '../services/core'
import { nameOf, stepTitle } from '../services/core'
import { latestSubmission } from '../services/observe'
import { attemptSnapshot, taskDiff } from '../services/taskDiff'
import { useCommittedCallback } from '../services/useCommittedCallback'
import type { DiffFile, DiffReport, InlineComment, RelayLane } from '../types/relay'
import { useOnChange } from '../useOnChange'
import { ensureValue, focusOnOpen, keyedRows } from '../viewValues'
import { agentNames } from './CoreWorkbench'
import { deliveryView, mergeNotice, type WritebackPreview } from './desk/useWriteback'
import { useAction } from './interaction'
import { NekoEmpty } from './NekoIcons'
import { PairDiff } from './PairDiff'

interface DiffPaneProps {
  coreTask?: Task
  writeback?: WritebackPreview
  mergeActions?: React.ReactElement
  review?: () => void
  coreMember?: string
  onDiscuss?: (text: string) => void
  updatedAt: string
  target?: { path: string; attemptId?: string }
  stage: string
  taskId: string
  backendOnline: boolean
  lanes: RelayLane[]
  selectedLaneId: string | null
  onSelectLane: (laneId: string | null) => void
  comments: InlineComment[]
  onAddComment: (c: InlineComment) => void
  onRemoveComment: (id: string) => void
}

export const DiffPane: React.FC<DiffPaneProps> = ({
  taskId,
  coreTask,
  writeback,
  review,
  mergeActions,
  coreMember = '',
  onDiscuss,
  updatedAt,
  target,
  stage,
  backendOnline,
  lanes,
  selectedLaneId,
  onSelectLane,
  comments,
  onAddComment,
  onRemoveComment,
}) => {
  const [sideBySide, compare] = useState(!!coreTask)
  const pane = React.useRef<HTMLDivElement>(null)
  // The available space is the pane after sidebars and split views, not the outer window.
  const [narrow, setNarrow] = useState(true)
  // Start compact panes in unified mode. Once a paired view was opened,
  // keep the page and active editor visible down to the actual two-column limit.
  const [openedPair, allowPair] = useState(false)
  React.useLayoutEffect(() => {
    const el = ensureValue(pane.current, 'pane.current')
    const update = () => {
      const width = el.clientWidth
      setNarrow(width < 560)
      if (width >= 740) allowPair(true)
    }
    const observer = new ResizeObserver(update)
    update()
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  const paired = !narrow && sideBySide && openedPair
  const [worktree, setWorktree] = useState(false)
  const state = coreTask?.orchestration
  const [attemptId, chooseAttempt] = useState(target?.attemptId ?? '')
  const [follow, followLatest] = useState(false)
  const [member, filterMember] = useState(coreMember)
  const versions = state?.attempts.filter((a) => a.files && (!member || a.agentId === member)) ?? []
  const attempt = follow
    ? latestSubmission(versions.filter((a) => a.planVersion === state?.planVersion))
    : versions.find((a) => a.id === attemptId)
  const pin = () => {
    if (follow) {
      chooseAttempt(attempt?.id ?? '')
      followLatest(false)
    }
  }
  const label = (a: (typeof versions)[number]) =>
    'v' +
    a.planVersion +
    ' · ' +
    (a.displayName || nameOf(a.agentId)) +
    (a.repairRound ? ` · 返工 ${a.repairRound}` : ` · ${stepTitle(a.nodeId)}`)
  const finalDiff =
    !worktree && !attempt && !member && !!(writeback?.review || state?.project?.writebackSource)
  const snapshot = React.useMemo(
    () =>
      !worktree && state && !state.project
        ? { project: { source: state.replans?.at(-1)?.previous ?? {} }, documents: state.documents ?? {} }
        : !worktree && state
          ? finalDiff
            ? deliveryView(state, writeback)
            : attemptSnapshot(state, attempt?.id ?? '', member)
          : undefined,
    [state, worktree, attempt?.id, member, finalDiff, writeback]
  )
  // An activity-only refresh must not cancel and restart the same comparison.
  const previous = React.useRef<Parameters<typeof taskDiff>[0]>()
  const comparison = React.useMemo(() => {
    if (!snapshot) return
    const same = (a?: Record<string, string | null>, b?: Record<string, string | null>) =>
      a === b ||
      !!(
        a &&
        b &&
        Object.keys(a).length === Object.keys(b).length &&
        Object.keys(a).every((k) => a[k] === b[k])
      )
    const last = previous.current
    if (
      last &&
      same(last.project?.source, snapshot.project?.source) &&
      same(last.documents, snapshot.documents)
    )
      return last
    return { project: { source: snapshot.project?.source }, documents: snapshot.documents }
  }, [snapshot])
  const workerRef = React.useRef<Worker>()
  useEffect(() => {
    previous.current = comparison
  }, [comparison])
  useEffect(
    () => () => {
      workerRef.current?.terminate()
      workerRef.current = undefined
    },
    []
  )
  const work = React.useRef<AbortController>()
  const diffVersion = snapshot ? '' : updatedAt
  const source = snapshot ? 'snapshot' : 'worktree'
  const marked = coreTask
    ? comments.filter((c) => c.source === source && c.attemptId === (snapshot ? attempt?.id : undefined))
    : comments
  const [loadedComparison, setLoadedComparison] = useState<typeof comparison>()
  const [report, setReport] = useState<DiffReport | null>(null)
  const [activeFile, setActiveFile] = useState<string>('')
  const [loading, setLoading] = useState(false)
  const [draftTarget, setDraftTarget] = useState<{
    side: 'old' | 'new'
    path: string
    line: number
    content: string
  } | null>(null)
  const [draftText, setDraftText] = useState('')

  useOnChange(
    [member, attempt?.id],
    useCallback(() => {
      setDraftTarget(null)
      setDraftText('')
      setReport(null)
    }, [])
  )
  const hasProject = !!state?.project
  const targetMember = target?.attemptId
    ? (state?.attempts.find((a) => a.id === target.attemptId)?.agentId ?? '')
    : coreMember
  useEffect(() => {
    if (!target || !hasProject) return
    followLatest(false)
    filterMember(targetMember)
    chooseAttempt(target.attemptId ?? '')
    setWorktree(false)
  }, [target, hasProject, targetMember])
  const serial = React.useRef(0)
  const action = useAction()
  const [problem, fail] = useState('')
  const [limit, more] = useState(600)
  const [, stamp] = useState('')
  const loadDiff = useCallback(async () => {
    const seq = ++serial.current
    work.current?.abort()
    work.current = new AbortController()
    const controller = work.current
    setLoading(true)
    fail('')
    try {
      let data: DiffReport
      if (!comparison) data = await relayApi.getDiff(backendOnline, taskId, selectedLaneId, controller.signal)
      else {
        const size = (files?: Record<string, string | null>) =>
          Object.values(files ?? {}).reduce((n, v) => n + (v?.length ?? 0), 0)
        if (size(comparison.project?.source) + size(comparison.documents) <= 12000)
          data = taskDiff(comparison)
        else {
          workerRef.current ??= new Worker(new URL('../services/diffWorker.ts', import.meta.url), {
            type: 'module',
          })
          const worker = workerRef.current
          data = await new Promise<DiffReport>((resolve, reject) => {
            const stop = () => {
              worker.onmessage = worker.onerror = null
              controller.signal.removeEventListener('abort', abort)
            }
            const abort = () => {
              stop()
              reject(Error('已切换版本'))
            }
            worker.onmessage = ({ data }) => {
              if (data.seq === seq) {
                stop()
                resolve(data.report)
              }
            }
            worker.onerror = () => {
              stop()
              worker.terminate()
              workerRef.current = undefined
              reject(Error('差异计算失败，请刷新重试'))
            }
            controller.signal.addEventListener('abort', abort, { once: true })
            worker.postMessage({ seq, comparison })
          })
        }
      }
      if (serial.current !== seq) return
      setLoadedComparison(comparison)
      setReport(data)
      stamp(diffVersion)
      setActiveFile((prev) => (data.files.some((f) => f.path === prev) ? prev : data.files[0]?.path || ''))
    } catch (e) {
      if (serial.current === seq) {
        setReport(null)
        fail(String(e))
      }
    } finally {
      if (serial.current === seq) setLoading(false)
    }
  }, [backendOnline, taskId, selectedLaneId, diffVersion, comparison])
  const delayForChange = useCommittedCallback(() => (report && !snapshot ? 500 : 0))
  useOnChange(
    [member, attempt?.id],
    useCallback(() => {
      const timer = window.setTimeout(() => void loadDiff(), delayForChange())
      return () => {
        clearTimeout(timer)
        serial.current++
        work.current?.abort()
      }
    }, [loadDiff, delayForChange])
  )
  useOnChange(
    [activeFile],
    useCallback(() => more(600), [])
  )
  const appliedTarget = React.useRef<typeof target>()
  useEffect(() => {
    if (target && appliedTarget.current !== target && report?.files.some((f) => f.path === target.path)) {
      setActiveFile(target.path)
      appliedTarget.current = target
    }
  }, [target, report])

  const currentFile = report?.files.find((f) => f.path === activeFile) || report?.files[0]
  const displayPath = (path: string) =>
    snapshot && !state?.project && path === 'result.md' ? '交付正文' : path
  const visible = React.useMemo(() => {
    let count = 0
    const hunks = (currentFile?.hunks || [])
      .map((h) => {
        const lines = h.lines.slice(0, Math.max(0, limit - count))
        count += h.lines.length
        return { ...h, lines }
      })
      .filter((h) => h.lines.length)
    return { hunks, count }
  }, [currentFile, limit])

  const unifiedOrigin = React.useRef<HTMLButtonElement>(null)
  const closeLineComment = () => {
    unifiedOrigin.current?.focus()
    setDraftTarget(null)
    setDraftText('')
  }
  const submitLineComment = () => {
    if (!draftTarget || !draftText.trim()) return
    onAddComment({
      id: `cmt-${Date.now().toString(36)}`,
      ...(coreTask && { source, attemptId: snapshot ? attempt?.id : undefined, side: draftTarget.side }),
      path: draftTarget.path,
      line: draftTarget.line,
      content: draftTarget.content,
      comment: draftText.trim(),
    })
    closeLineComment()
  }

  const renderSubToolbar = () => {
    return (
      <div className="sub-toolbar">
        <div className="sub-toolbar-left">
          <GitBranch size={13} className="muted-icon" />
          {coreTask ? (
            <fieldset className="ct-filters" aria-label="差异来源">
              {[false, true].map((live) => (
                <button
                  key={String(live)}
                  type="button"
                  aria-pressed={worktree === live}
                  onClick={() => {
                    if (worktree === live) return
                    followLatest(false)
                    setWorktree(live)
                    setReport(null)
                    setDraftTarget(null)
                    setDraftText('')
                  }}
                >
                  {live
                    ? '整个工作区'
                    : !state?.project
                      ? '本任务文本'
                      : stage === 'APPROVED'
                        ? '交付快照'
                        : '候选改动'}
                </button>
              ))}
            </fieldset>
          ) : (
            <select
              className="slim-select"
              value={selectedLaneId || ''}
              onChange={(e) => onSelectLane(e.target.value || null)}
            >
              <option value="">主工作区 (Main)</option>
              {lanes.map((l) => (
                <option key={l.id} value={l.id}>
                  赛道 {l.label} ({l.status})
                </option>
              ))}
            </select>
          )}

          {report && (
            <span className="diff-stat-summary">
              {report.branch && <code className="branch-tag">{report.branch}</code>}
              <span>{report.summary.filesChanged} 文件</span>
              <span className="stat-add">+{report.summary.additions}</span>
              <span className="stat-del">-{report.summary.deletions}</span>
            </span>
          )}
        </div>

        <div className="sub-toolbar-right">
          {coreTask && (
            <fieldset className="ct-filters" aria-label="对比布局">
              <button
                type="button"
                disabled={narrow}
                title={narrow ? '窄窗口使用统一视图' : '并排查看'}
                aria-pressed={paired}
                onClick={() => {
                  allowPair(true)
                  compare(true)
                }}
              >
                并排
              </button>
              <button type="button" aria-pressed={!paired} onClick={() => compare(false)}>
                统一
              </button>
            </fieldset>
          )}
          <button
            type="button"
            className="btn-orca"
            onClick={loadDiff}
            title={snapshot ? '刷新对比' : '刷新 Git Diff'}
          >
            <RefreshCw size={12} className={loading ? 'spin' : ''} /> 刷新
          </button>
        </div>
      </div>
    )
  }
  const renderEmptyCenter = () => {
    return (
      <div className="empty-center">
        {problem ? (
          <NekoEmpty scene="error" title="读取差异失败" description={problem}>
            <button type="button" className="btn-orca" onClick={() => void loadDiff()}>
              重试
            </button>
          </NekoEmpty>
        ) : loading ? (
          <NekoEmpty scene="loading" title="正在读取差异…" />
        ) : backendOnline ? (
          <NekoEmpty
            scene="diff"
            title="还没有改动"
            description={
              snapshot
                ? '这里显示任务与原始快照的差异。查看当前文件请切到工作区。'
                : '工作区内的代码差异会显示在这里。'
            }
          >
            <button type="button" className="btn-orca" disabled={loading} onClick={() => void loadDiff()}>
              <RefreshCw size={12} /> 刷新
            </button>
          </NekoEmpty>
        ) : (
          <NekoEmpty scene="offline" title="工作区未连接" description="连接本地服务后即可查看 Git 差异。" />
        )}
      </div>
    )
  }
  const renderUnifiedDiff = (file: DiffFile) => (
    <div className="diff-table-wrap">
      <div className="diff-file-banner">
        <code>{displayPath(file.path)}</code>
        <span className="hint-text">点击任意代码行可添加精确行号批注</span>
      </div>

      {keyedRows(visible.hunks, (item) => item.header).map(({ item: hunk, rowKey }) => (
        <div key={rowKey} className="diff-hunk">
          <div className="diff-hunk-header">{hunk.header}</div>
          {keyedRows(hunk.lines, (item) => [item.oldLine, item.newLine, item.type]).map(
            ({ item: ln, rowKey }, lIdx) => {
              const lineNo = ln.newLine ?? ln.oldLine ?? lIdx + 1
              const side = ln.type === 'del' ? 'old' : 'new'
              const lineComments = marked.filter(
                (c) => c.path === file.path && c.line === lineNo && (!c.side || c.side === side)
              )
              const isDrafting =
                draftTarget?.path === file.path && draftTarget.line === lineNo && draftTarget.side === side

              return (
                <React.Fragment key={rowKey}>
                  <button
                    ref={isDrafting ? unifiedOrigin : undefined}
                    className={`diff-row row-${ln.type}`}
                    type="button"
                    tabIndex={lIdx === 0 ? 0 : -1}
                    aria-label={`批注第 ${lineNo} 行`}
                    onKeyDown={(e) => {
                      if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) {
                        const rows = e.currentTarget.parentElement?.querySelectorAll<HTMLElement>('.diff-row')
                        if (!rows) return
                        const resolveIndex = (count: number) => {
                          return e.key === 'Home'
                            ? 0
                            : e.key === 'End'
                              ? count - 1
                              : lIdx + (e.key === 'ArrowUp' ? -1 : 1)
                        }
                        const index = resolveIndex(rows.length)
                        if (rows[index]) {
                          e.preventDefault()
                          rows[index].focus()
                        }
                      }
                      if (!e.nativeEvent.isComposing && ['Enter', ' '].includes(e.key)) {
                        e.preventDefault()
                        e.currentTarget.click()
                      }
                    }}
                    onClick={() => {
                      pin()
                      if (!isDrafting) setDraftText('')
                      setDraftTarget({
                        side,
                        path: file.path,
                        line: lineNo,
                        content: ln.content,
                      })
                    }}
                  >
                    <span className="ln-col">{ln.oldLine ?? ''}</span>
                    <span className="ln-col">{ln.newLine ?? ''}</span>
                    <span className="ln-sign">{ln.type === 'add' ? '+' : ln.type === 'del' ? '-' : ' '}</span>
                    <span className="ln-code">{ln.content}</span>
                    <span className="ln-comment-trigger">
                      <MessageSquarePlus size={12} />
                    </span>
                  </button>

                  {lineComments.map((c) => (
                    <div key={c.id} className="inline-comment-chip">
                      <span>
                        <strong>L{c.line} 批注：</strong>
                        {c.comment}
                      </span>
                      <button
                        type="button"
                        className="icon-tiny"
                        aria-label="移除批注"
                        onClick={() => onRemoveComment(c.id)}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  ))}

                  {isDrafting && (
                    <div className="inline-comment-editor">
                      <input
                        type="text"
                        ref={focusOnOpen}
                        aria-label={`第 ${lineNo} 行返工批注内容`}
                        placeholder={`对 ${displayPath(file.path)}:L${lineNo} 添加返工批注...`}
                        value={draftText}
                        onChange={(e) => setDraftText(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing || e.keyCode === 229) return
                          if (e.key === 'Enter') submitLineComment()
                          if (e.key === 'Escape') closeLineComment()
                        }}
                      />
                      <button type="button" className="btn-orca btn-orca-primary" onClick={submitLineComment}>
                        保存
                      </button>
                      <button type="button" className="btn-orca" onClick={closeLineComment}>
                        取消
                      </button>
                    </div>
                  )}
                </React.Fragment>
              )
            }
          )}
        </div>
      ))}
      {visible.count > limit && (
        <button type="button" className="btn-orca" onClick={() => more((n) => n + 600)}>
          继续显示 · 余 {visible.count - limit} 行
        </button>
      )}
    </div>
  )
  const renderSelectedDiff = () => {
    if (!currentFile) return renderEmptyCenter()
    if (!coreTask) return renderUnifiedDiff(currentFile)
    return (
      <PairDiff
        unified={paired ? null : renderUnifiedDiff(currentFile)}
        displayPath={displayPath(currentFile.path)}
        key={JSON.stringify([
          taskId,
          selectedLaneId,
          source,
          attempt?.id,
          member,
          currentFile.path,
          writeback?.review?.digest,
        ])}
        file={currentFile}
        comments={marked}
        onInspect={pin}
        oldTitle={
          finalDiff
            ? '写入前磁盘'
            : snapshot
              ? attempt &&
                state?.attempts
                  .slice(0, state.attempts.indexOf(attempt))
                  .some(
                    (a) => a.files && a.nodeId === attempt.nodeId && a.planVersion === attempt.planVersion
                  )
                ? '上轮快照'
                : !state?.project
                  ? '上版文本'
                  : '任务基线'
              : 'Git 基线'
        }
        newTitle={
          finalDiff
            ? '最终版本'
            : snapshot
              ? attempt
                ? label(attempt)
                : stage === 'APPROVED'
                  ? '交付快照'
                  : '候选改动'
              : '工作区'
        }
        remove={onRemoveComment}
        save={(mark, comment) =>
          onAddComment({
            ...mark,
            comment,
            id: crypto.randomUUID(),
            source,
            attemptId: snapshot ? attempt?.id : undefined,
          })
        }
      />
    )
  }
  const inline =
    review &&
    mergeActions &&
    !loading &&
    !problem &&
    report?.files.length &&
    comparison &&
    comparison === loadedComparison &&
    !worktree &&
    !member &&
    !attemptId &&
    !follow &&
    !writeback?.review &&
    !writeback?.pending?.length
      ? mergeActions
      : undefined
  return (
    <div ref={pane} className="pane-fill diff-pane">
      {/* 极简工具头 */}
      {renderSubToolbar()}
      {target && report && !loading && !report.files.some((file) => file.path === target.path) && (
        <div className="merge-notice" role="status">
          当前版本没有 {target.path} 的差异。
        </div>
      )}
      {!inline && (review || writeback?.review || writeback?.pending) && (
        <div className="merge-notice" role="status">
          {writeback?.review || writeback?.pending ? mergeNotice(writeback) : '尚未写入，核对后请前往审批。'}
          {review && (!writeback?.review || finalDiff) && (
            <button type="button" className="btn-orca" onClick={review}>
              {writeback?.pending?.length ? '前往处理冲突' : '前往合并审批'}
            </button>
          )}
          {writeback?.review && !finalDiff && (
            <button
              type="button"
              className="btn-orca"
              onClick={() => {
                setWorktree(false)
                filterMember('')
                chooseAttempt('')
                followLatest(false)
              }}
            >
              查看最终差异
            </button>
          )}
        </div>
      )}

      {snapshot && state?.project && (
        <div className="ct-history" data-attempt={attempt?.id} data-author={attempt?.agentId}>
          <fieldset className="ct-filters" aria-label="按成员查看改动">
            <button
              type="button"
              aria-pressed={follow}
              title="跟随当前成员范围内最新的已保存改动"
              onClick={() => {
                if (follow) pin()
                else followLatest(true)
              }}
            >
              跟随最新提交
            </button>
            {['', ...agentNames(state)].map((id) => (
              <button
                type="button"
                key={id}
                aria-pressed={member === id}
                onClick={() => {
                  filterMember(id)
                  chooseAttempt('')
                }}
              >
                {id ? nameOf(id) : '全部成员'}
              </button>
            ))}
          </fieldset>
          {!!versions.length && (
            <fieldset className="ct-filters" aria-label="按执行轮次查看">
              <button
                type="button"
                aria-pressed={!attempt && !follow}
                onClick={() => {
                  followLatest(false)
                  chooseAttempt('')
                }}
              >
                任务基线对比
              </button>
              {versions.map((a) => (
                <button
                  type="button"
                  key={a.id}
                  aria-pressed={attempt === a}
                  onClick={() => {
                    followLatest(false)
                    chooseAttempt(a.id)
                  }}
                >
                  {label(a)}
                </button>
              ))}
            </fieldset>
          )}
        </div>
      )}
      {/* 主体：左侧变更文件树 + 右侧行级 Diff 与批注 */}
      {(problem || action.error) && (
        <div role="alert" className="orca-alert">
          {problem || action.error}
        </div>
      )}
      <div className="diff-split">
        <aside className="diff-file-list">
          {!report || report.files.length === 0 ? (
            <div className="empty-hint">暂无相对基线的代码变更</div>
          ) : (
            report.files.map((f) => (
              <button
                key={f.path}
                type="button"
                aria-current={f.path === currentFile?.path ? 'true' : undefined}
                className={`diff-file-item ${f.path === currentFile?.path ? 'is-active' : ''}`}
                onClick={() => {
                  pin()
                  setActiveFile(f.path)
                }}
              >
                <span className={`status-char status-${f.status.toLowerCase()}`}>{f.status}</span>
                <span className="diff-file-name" title={displayPath(f.path)}>
                  <b>{displayPath(f.path).split('/').at(-1)}</b>
                  <small>{f.path.split('/').slice(0, -1).join('/')}</small>
                </span>
                <span className="diff-file-nums">
                  {f.additions > 0 && <b className="stat-add">+{f.additions}</b>}
                  {f.deletions > 0 && <b className="stat-del">-{f.deletions}</b>}
                </span>
              </button>
            ))
          )}
        </aside>

        <div className="diff-code-area">{renderSelectedDiff()}</div>
      </div>

      {onDiscuss && marked.length > 0 && (
        <div className="diff-comment-bar">
          <span>{marked.length} 条批注</span>
          <button
            type="button"
            className="btn-orca btn-orca-teal"
            onClick={() =>
              action.run(async () => {
                const title =
                  snapshot && attempt
                    ? label(attempt)
                    : snapshot
                      ? stage === 'APPROVED'
                        ? '交付快照'
                        : '候选改动'
                      : '工作区'
                onDiscuss(
                  title +
                    ' · 请核对以下批注\n' +
                    marked
                      .map(
                        (c) =>
                          c.path +
                          ':' +
                          (c.side === 'old' ? '原' : '新') +
                          'L' +
                          c.line +
                          ' ' +
                          (c.content || '').slice(0, 180) +
                          '\n' +
                          c.comment
                      )
                      .join('\n')
                )
              })
            }
          >
            <MessageSquarePlus size={14} />
            带入对话草稿
          </button>
        </div>
      )}
      {inline}
    </div>
  )
}
