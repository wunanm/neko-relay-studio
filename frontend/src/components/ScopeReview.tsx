import { useEffect, useState } from 'react'
import { nameOf } from '../services/core'

type Kind = 'source' | 'operation' | 'dependency' | 'test' | 'other'
const labels: Record<Kind, string> = {
  source: '业务源码',
  operation: '文件操作',
  dependency: '依赖或锁文件',
  test: '补充测试',
  other: '补充文件',
}
type Change = {
  path: string
  type: string
  kind?: Kind
  renamePeer?: string
  allowed: boolean
  before?: string
  value?: string | null
  bytes: number
}
type Choice = { action: string; files: string[]; confirmRisk?: boolean }
type Row = {
  callId: string
  agentId: string
  nodeId: string
  revision: number
  outsideCount: number
  changes: Change[]
}
type Preview = { rows: Row[]; digest: string }
function pending(row: Row, choice?: Choice) {
  if (!choice?.action) return true
  const picked = row.changes.filter((c) => choice.files.includes(c.path))
  return (
    picked.some((c) => c.renamePeer && !choice.files.includes(c.renamePeer)) ||
    picked.some((c) => c.kind !== 'source' && !choice.confirmRisk)
  )
}
export function ScopeReview({
  id,
  busy,
  submit,
}: {
  id: string
  busy: boolean
  submit: (input: object) => void
}) {
  const [view, setView] = useState<Preview>()
  const [error, fail] = useState('')
  const [choices, change] = useState<Record<string, Choice>>({})
  useEffect(() => {
    let live = true
    window.desktopAPI
      ?.project?.({ action: 'scopePreview', id })
      .then((data) => {
        if (live) setView(data as Preview)
      })
      .catch((e) => {
        if (live) fail(e.message)
      })
    return () => {
      live = false
    }
  }, [id])
  if (!window.desktopAPI?.project) return <p>请在桌面端核对越界变更。</p>
  if (!view)
    return (
      <p aria-live="polite" aria-atomic="true">
        {error || '读取只读检查点…'}
      </p>
    )
  return (
    <section className="core-git" aria-label="越界变更裁决">
      <strong>核对成员职责外的改动</strong>
      <p>
        勾选需保留的文件，其他越界改动将被丢弃。原验收文件和其他成员的分工保持锁定。修订后重新审批与验收，退回会使用剩余调用预算。
      </p>
      {view.rows.map((row) => {
        const key = row.callId
        const selected = choices[key]
        const picked = row.changes.filter((c) => selected?.files.includes(c.path))
        const risk = picked.filter((c) => c.kind !== 'source')
        const missing = picked.find((c) => c.renamePeer && !selected.files.includes(c.renamePeer))
        const pick = (action: string, files: string[] = []) =>
          change((old) => ({ ...old, [key]: { action, files } }))
        return (
          <fieldset key={key} disabled={busy}>
            <legend>
              {nameOf(row.agentId)} · {row.nodeId} · 检查点 {row.revision}
            </legend>
            {row.changes.map((c) => (
              <details key={c.path}>
                <summary>
                  {c.path} ·{' '}
                  {c.renamePeer
                    ? `重命名至或来自 ${c.renamePeer}`
                    : c.type === 'added'
                      ? '新增'
                      : c.type === 'deleted'
                        ? '删除'
                        : '修改'}{' '}
                  · {c.bytes} B · {c.allowed && c.kind ? labels[c.kind] : '保留原版'}
                </summary>
                {c.allowed && (
                  <>
                    {c.before !== undefined && (
                      <>
                        <strong>基线原文</strong>
                        <pre>{c.before}</pre>
                      </>
                    )}
                    <strong>成员提案</strong>
                    {c.value === null ? <p>移除整个文件</p> : <pre>{c.value}</pre>}
                    <label className="core-option">
                      <input
                        type="checkbox"
                        checked={selected?.files.includes(c.path) ?? false}
                        onChange={(e) => {
                          const files = selected?.files ?? []
                          const next = e.target.checked
                            ? [...files, c.path]
                            : files.filter((f) => f !== c.path)
                          pick(next.length ? 'accept' : '', next)
                        }}
                      />
                      加入修订计划
                    </label>
                  </>
                )}
              </details>
            ))}
            {missing && (
              <p role="alert">
                重命名需要同时勾选 <code>{missing.renamePeer}</code>
              </p>
            )}
            {!!risk.length && (
              <div className="scope-risk">
                <strong>需要额外确认 · {risk.length} 项</strong>
                <p>
                  删除和重命名会更改项目路径。补充文件仅检查文本与适用的语法，原验收独立运行。新脚本和依赖可能在日后安装或运行项目时执行，请检查完整内容。
                </p>
                <label className="core-option">
                  <input
                    type="checkbox"
                    checked={!!selected.confirmRisk}
                    onChange={(e) => {
                      const confirmRisk = e.currentTarget.checked
                      change((old) => ({ ...old, [key]: { ...selected, confirmRisk } }))
                    }}
                  />
                  我已核对所选高风险变更，将其加入修订计划
                </label>
              </div>
            )}
            {row.outsideCount > row.changes.length && (
              <small>仅列出前 {row.changes.length} 项，其余改动不采纳。</small>
            )}
            <button
              type="button"
              aria-pressed={selected?.action === 'discard'}
              onClick={() => pick('discard')}
            >
              丢弃越界变更
            </button>
            <button type="button" aria-pressed={selected?.action === 'return'} onClick={() => pick('return')}>
              退回成员
            </button>
            <p>
              {selected?.action === 'discard'
                ? '只保留职责内成果'
                : selected?.action === 'return'
                  ? '重新执行原分工'
                  : selected?.action === 'accept'
                    ? `采纳 ${selected.files.length} 个额外文件，其余丢弃`
                    : '请选择处理方式'}
            </p>
          </fieldset>
        )
      })}
      <button
        type="button"
        disabled={busy || view.rows.some((r) => pending(r, choices[r.callId]))}
        onClick={() =>
          submit({
            digest: view.digest,
            choices: view.rows.map((r) => ({ callId: r.callId, ...choices[r.callId] })),
          })
        }
      >
        生成修订计划，重新审批并验收
      </button>
    </section>
  )
}
