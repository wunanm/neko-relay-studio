import { lazy, Suspense } from 'react'
import { coreLabel as label, nameOf } from '../../services/core'
import { ensureValue } from '../../viewValues'
import { GitDelivery } from '../GitDelivery'
import { FilePreview } from './Evidence'
import type { DeskModel } from './useDesk'

const UsageLedger = lazy(() => import('../UsageLedger'))
export function DeskResults({ model }: { model: DeskModel }) {
  const {
    online,
    onPreview,
    current,
    ledger,
    writeback,
    state,
    status,
    busy,
    nodes,
    assigned,
    project,
    approvalKey,
    setReviewed,
    batches,
    accepted,
    automation,
    needsRevision,
    automatic,
    conflict,
    act,
    oldTextCheck,
  } = model
  if (!current || !state) return null
  const renderCandidateComparison = () => {
    if (!state) return null
    return (
      status === 'awaiting_selection' && (
        <>
          <h3>对比候选方案</h3>
          <p>
            {automation?.autoDeliver
              ? '采纳后自动验收，通过后写入项目。'
              : '采纳后还会进入交付审核，当前不会修改项目。'}
          </p>
          {nodes.map((n, i) => {
            const candidate = state.outputs?.[n.id]
            if (!candidate) return null
            return (
              <article className="core-candidate" key={n.id}>
                <strong>
                  {nameOf(assigned[i])} · {n.goal}
                </strong>
                {candidate.files ? (
                  <FilePreview files={candidate.files} original={project?.source} />
                ) : (
                  <pre>{candidate.text}</pre>
                )}
                <button
                  type="button"
                  className="core-primary"
                  disabled={busy || !online}
                  onClick={() => act('select', { nodeId: n.id })}
                >
                  采纳此方案
                </button>
              </article>
            )
          })}
        </>
      )
    )
  }
  const renderResourceLedger = () => {
    if (!state || !current) return null
    return (
      <div tabIndex={-1} data-step="ledger">
        {ledger.length > 0 ? (
          <Suspense fallback={<p>读取资源账本…</p>}>
            <UsageLedger
              task={current}
              entries={ledger}
              disabled={!online || busy}
              reconcile={(body) => act('reconcile', body)}
            />
          </Suspense>
        ) : (
          !!state.invocations.length && <p>暂无资源账本，单轮用量可在执行记录查看。</p>
        )}
      </div>
    )
  }
  const renderCandidateFiles = () => {
    const documents = writeback.display?.documents
    const source = writeback.display?.project?.source
    if (!state || !project || !current || !documents) return null
    const fileTitle = () => {
      if (status === 'completed') return '已写入项目'
      if (writeback.view?.review) return '最终写入文件'
      if (state.syntaxIssue) return '上次通过语法检查的候选'
      if (needsRevision) return '待修改文件'
      return conflict ? '原候选文件' : '候选文件'
    }
    return (
      <>
        <h3>{fileTitle()}</h3>
        {project.writebackSource && <p>已按确认的最终差异写入。以下验收结果仅覆盖合并前的候选。</p>}
        {batches?.length ? (
          <section aria-label="分批审阅">
            <p>
              {status === 'awaiting_merge_approval'
                ? `已核对 ${accepted.length} / ${batches.length} 批`
                : `共 ${batches.length} 批`}{' '}
              · {Object.keys(documents).length} 个文件。变更后需要重新核对。
            </p>
            {batches.map((g, i) => (
              <details key={g.id}>
                <summary>
                  第 {i + 1} 批 · {g.changes} / {g.files.length} 个文件有变化 · {Math.ceil(g.bytes / 1024)}{' '}
                  KiB {accepted.includes(g.id) && ' · 已核对'}
                </summary>
                <FilePreview files={documents} original={source} paths={g.files} />
                {status === 'awaiting_merge_approval' && (
                  <label className="core-option">
                    <input
                      type="checkbox"
                      disabled={!online || busy}
                      checked={accepted.includes(g.id)}
                      onChange={(e) =>
                        setReviewed({
                          scope: approvalKey,
                          ids: e.currentTarget.checked
                            ? [...accepted, g.id]
                            : accepted.filter((id) => id !== g.id),
                        })
                      }
                    />
                    我已核对第 {i + 1} 批
                  </label>
                )}
              </details>
            ))}
          </section>
        ) : (
          <FilePreview files={documents} original={source} />
        )}
        {status === 'completed' && <GitDelivery key={current.id + current.updatedAt} id={current.id} />}
        {!writeback.view?.review &&
          Object.entries(documents).some(([file, body]) => body != null && /\.html?$/i.test(file)) && (
            <button type="button" disabled={busy || !online} onClick={onPreview}>
              {status === 'completed' ? '预览已交付网页' : '预览候选网页'}
            </button>
          )}
        {status === 'awaiting_test' && (
          <>
            <p>请先检查候选代码。运行测试会在临时目录执行代码，请仅运行可信内容。此时不会写入项目。</p>
            {!project.suite && (
              <details>
                <summary>查看测试文件</summary>
                <pre>{project.source?.[ensureValue(project.test, 'project.test')]}</pre>
              </details>
            )}
          </>
        )}
      </>
    )
  }
  return (
    <>
      {renderCandidateComparison()}
      {state.winner && <p>已采纳 · {nameOf(assigned[nodes.findIndex((n) => n.id === state.winner)])}</p>}
      {project && state.documents && renderCandidateFiles()}
      {!project &&
        !['completed', 'awaiting_merge_approval', 'rejected', 'needs_revision'].includes(status) &&
        state.documents && <article>{state.documents['result.md']}</article>}
      {state.reviews?.map((r, i) => (
        <div className="core-review" key={r.invocationId}>
          <p>
            第 {i + 1} 轮审查 ·{' '}
            {r.passed
              ? '通过'
              : r.unproven
                ? r.probe?.status === 'matched'
                  ? '复测与预期一致，未证实退回理由'
                  : '反例无法验证，等待重新核对'
                : r.reason || '未收到有效结论，尚未判定交付质量'}
            {r.objection && <span title={r.objection}> · {r.objection.slice(0, 180)}</span>}
          </p>
          {r.quote && (
            <details>
              <summary>
                审查依据
                {r.previousResolved != null &&
                  (r.previousResolved ? ' · 上轮问题已解决' : ' · 上轮问题仍存在')}
              </summary>
              <blockquote>{r.quote}</blockquote>
              <p>{r.reading}</p>
              {r.conflictingReading && r.conflictingReading !== r.reason && <p>{r.conflictingReading}</p>}
            </details>
          )}
        </div>
      ))}
      {state.evidence
        .filter((e) => e.validity !== 'superseded' && e.gateId !== 'build' && e.gateId !== 'project_scripts')
        .map((e) => {
          const resolveProject = () => (project ? '交付范围检查' : '文本交付检查')
          const formatCheckLabel = () =>
            oldTextCheck && e.gateId === 'delivery'
              ? '旧版记录 · 内容待核对'
              : e.validity === 'valid'
                ? (conflict || writeback.view?.review || project?.writebackSource ? '原候选' : '') +
                  label(e.status)
                : '已失效'
          const formatEvidenceLabel = () =>
            e.gateId === 'node_test'
              ? (project?.projectTests
                  ? { go: 'Go 实测 · ', rust: 'Rust 实测 · ', mixed: '联合实测 · ' }[project.projectTests.id]
                  : e.adapter?.mode === 'pytest'
                    ? 'pytest 实测 · '
                    : (e.adapter?.id ?? project?.adapter?.id) === 'python' || project?.python
                      ? 'Python 函数测试 · '
                      : 'Node 测试 · ') +
                (e.tests ?? 0) +
                ' 项'
              : e.gateId
          return (
            <div key={e.id}>
              <p>
                {e.kind === 'non_empty_check'
                  ? '文本非空检查'
                  : e.gateId === 'delivery'
                    ? resolveProject()
                    : e.gateId === 'browser_test'
                      ? `含浏览器验收 · ${e.tests} 项`
                      : formatEvidenceLabel()}{' '}
                · {formatCheckLabel()}
              </p>
              {e.gateId === 'delivery' && !!e.checks?.length && (
                <p>已检查语法 · {e.checks.map((c) => c.file).join(' · ')}</p>
              )}
              {e.detail && <pre>{e.detail}</pre>}
            </div>
          )
        })}
      {project &&
        !project.projectTests &&
        !project.pytest &&
        !project.test &&
        !automatic?.generateTests &&
        state.documents && <p>未指定自动化测试。请在确认写入前检查文件。</p>}
      {!!state.cancellation?.unresolvedInvocationIds.length && (
        <p>仍有 {state.cancellation.unresolvedInvocationIds.length} 次调用等待取消确认。</p>
      )}
      {renderResourceLedger()}
    </>
  )
}
