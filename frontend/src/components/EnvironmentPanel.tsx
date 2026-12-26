import { keyedRows } from '../viewValues'
import { useState } from 'react'
import { CheckCircle2, CircleAlert, RotateCw, Wrench, XCircle } from 'lucide-react'
import { core, type EnvironmentReport } from '../services/core'
import './EnvironmentPanel.css'

const areas = { runtime: '运行环境', dependencies: '依赖', commands: '构建与测试' }
const names = {
  snapshot: 'Node.js 快照',
  live: 'npm 项目',
  functions: 'Python 函数',
  pytest: 'pytest 工程',
  'go-test': 'Go 工程',
  'cargo-test': 'Rust 工程',
  joint: '联合验收',
}
const titles = { ready: '检查通过', warning: '需要核对', blocked: '暂不可用' }
const symbols = { ready: CheckCircle2, warning: CircleAlert, blocked: XCircle }
type Props = {
  initial?: EnvironmentReport
  check?: () => Promise<EnvironmentReport>
  paused?: boolean
  disabled?: boolean
  scope?: string
}

export function EnvironmentPanel({ initial, check, paused, disabled, scope }: Props) {
  const [report, update] = useState(initial)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [open, expand] = useState(initial?.status === 'blocked')
  async function refresh() {
    if (!check || busy) return
    setBusy(true)
    setError('')
    try {
      update(await check())
      expand(true)
    } catch (err) {
      update(undefined)
      setError(err instanceof Error ? err.message : '无法完成环境检查，请重试。')
    } finally {
      setBusy(false)
    }
  }
  const status = report?.status
  const entries = report?.checks ?? []
  const Icon = status ? symbols[status] : Wrench
  return (
    <section className="env-panel" aria-label="工程环境" aria-busy={busy}>
      <div className="env-top">
        <strong>
          <Icon size={15} data-tone={status} />
          工程环境
        </strong>
        <span aria-live="polite" data-tone={status}>
          {busy ? '检查中…' : status ? titles[status] : scope}
        </span>
        {check && (
          <button type="button" disabled={busy || disabled} onClick={refresh}>
            <RotateCw size={13} />
            {report ? '重新检查环境' : '检查环境'}
          </button>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
      {!report && !error && <small>规划前自动检查，审批时复查。只运行内置探针，不运行项目脚本。</small>}
      {report && (
        <>
          <div className="env-meta">
            {names[report.adapter.mode]} · {new Date(report.checkedAt).toLocaleTimeString()} ·{' '}
            {entries.filter((c) => c.status === 'ready').length} / {entries.length} 项通过
          </div>
          {paused && (
            <p>
              {status === 'blocked'
                ? '已在下一步调用前暂停。请处理下列问题，再检查环境。'
                : '可以点击「继续」恢复原任务。'}
            </p>
          )}
          {keyedRows(
            entries.filter((row) => row.status !== 'ready'),
            (item) => item.label
          ).map(({ item: row, rowKey }) => (
            <div key={rowKey} className="env-issue" data-tone={row.status}>
              <b>
                {titles[row.status]} · {row.label}
              </b>
              <span>{row.detail}</span>
              {row.fix && <span>{row.fix}</span>}
            </div>
          ))}
          <details open={open} onToggle={(e) => expand(e.currentTarget.open)}>
            <summary>查看检查明细</summary>
            {(Object.keys(areas) as (keyof typeof areas)[]).map((area) => {
              const rows = entries.filter((c) => c.area === area)
              return rows.length ? (
                <div className="env-section" key={area}>
                  <strong>{areas[area]}</strong>
                  {keyedRows(rows, (item) => item.label).map(({ item: row, rowKey }) => (
                    <div className="env-entry" key={rowKey}>
                      <span data-tone={row.status}>
                        {row.status === 'ready' ? '通过' : titles[row.status]}
                      </span>
                      <div>
                        <b>{row.label}</b>
                        {row.status === 'ready' && <span>{row.detail}</span>}
                      </div>
                    </div>
                  ))}
                </div>
              ) : null
            })}
            <small>实际构建和测试会在授权后运行。动态命令和项目行为以验收结果为准。</small>
          </details>
        </>
      )}
    </section>
  )
}

export function EnvironmentPreview({
  workspace,
  planning,
  disabled,
}: {
  workspace: string
  planning: Record<string, unknown>
  disabled: boolean
}) {
  return (
    <EnvironmentPanel
      key={JSON.stringify([workspace, planning])}
      disabled={!workspace || disabled}
      scope={
        planning.adapter === 'go'
          ? names['go-test']
          : planning.adapter === 'rust'
            ? names['cargo-test']
            : planning.adapter === 'mixed'
              ? names.joint
              : planning.pytest
                ? names.pytest
                : planning.live
                  ? names.live
                  : planning.adapter === 'python'
                    ? names.functions
                    : names.snapshot
      }
      check={() => core.environment(workspace, planning)}
    />
  )
}
