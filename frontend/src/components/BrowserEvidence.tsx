import { ensureValue, keyedRows } from '../viewValues'
import { createContext, useContext, useEffect, useRef, useState } from 'react'
import { Camera, Maximize2, Monitor, Smartphone, X } from 'lucide-react'
import { core, coreLabel, nameOf, type PageShot, type Task } from '../services/core'

const Evidence = createContext<Task | null>(null)

function Capture({ shot, title, note }: { shot: PageShot; title: string; note?: string }) {
  const { id } = ensureValue(useContext(Evidence), 'Evidence')
  const [image, setImage] = useState('')
  const [error, setError] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    let stale = false
    if (shot.imageId)
      core
        .screenshot(id, shot.imageId)
        .then((data) => {
          if (!stale) setImage(data.image)
        })
        .catch(() => {
          if (!stale) setError(true)
        })
    return () => {
      stale = true
    }
  }, [id, shot.imageId])
  const target = shot.imageId === 'target'
  const caption = target ? title : `${title} · ${shot.name} ${shot.width} × ${shot.height}`
  return (
    <figure>
      <figcaption>
        {title}
        {!target && <small data-result={shot.status}>{coreLabel(shot.status)}</small>}
      </figcaption>
      {image ? (
        <>
          <button
            type="button"
            aria-label={`放大${caption}`}
            className="capture-thumb"
            onClick={() => dialog.current?.showModal()}
          >
            <img alt={caption} src={image} />
            <Maximize2 size={15} />
          </button>
          <dialog
            ref={dialog}
            aria-label={caption}
            onPointerUp={(e) => {
              if (e.target === dialog.current) dialog.current?.close()
            }}
          >
            <button type="button" onClick={() => dialog.current?.close()} aria-label="关闭截图">
              <X size={20} />
            </button>
            <img src={image} alt={caption} />
          </dialog>
        </>
      ) : (
        <small>{error || !shot.imageId ? '没有可用截图' : '正在读取截图…'}</small>
      )}
      {note && <small className="capture-observation">{note}</small>}
      {!!shot.requests?.length && (
        <small>
          本机请求 ·{' '}
          {shot.requests
            .map((r) => `${(r.target === 'api' ? '后端 ' : '') + r.method} ${r.status}`)
            .join('、')}
        </small>
      )}
      {shot.issues.length > 0 && (
        <ul>
          {keyedRows(shot.issues).map(({ item: s, rowKey }) => (
            <li key={rowKey}>{s}</li>
          ))}
        </ul>
      )}
    </figure>
  )
}

function Comparison({ cases }: { cases: string[] }) {
  const { orchestration: state } = ensureValue(useContext(Evidence), 'Evidence')
  const versions = state.evidence.filter((e) => e.screenshots?.length)
  const [choice, choose] = useState('')
  const [size, change] = useState(0)
  const firstIssue = versions.flatMap((v) => v.screenshots ?? []).find((s) => s.status !== 'passed')
  const active = choice || firstIssue?.caseId || cases[0]
  const scenes = (versions.at(-1)?.screenshots ?? []).filter((s) => s.caseId === active)
  const view = scenes.find((s) => s.width === (size || firstIssue?.width)) ?? scenes[0]
  const visual = state.planning?.visual && active === cases[0]
  const report = versions.at(-1)?.visual
  if (!view) return <p>当前场景没有可用的画面。</p>
  return (
    <section className="core-captures" aria-label="页面验收截图">
      <h3>
        <span>
          <Camera size={16} />
          页面实测
        </span>
        <small>
          本机截图 · {view.width} × {view.height}
        </small>
      </h3>
      <fieldset className="core-goals" aria-label="验收场景">
        {cases.map((id) => (
          <button type="button" key={id} aria-pressed={id === active} onClick={() => choose(id)}>
            {state.project?.suite?.cases.find((c) => c.id === id)?.title}
          </button>
        ))}
      </fieldset>
      <fieldset className="core-goals" aria-label="截图尺寸">
        {scenes.map((s) => (
          <button
            type="button"
            key={s.width}
            aria-pressed={s.width === view.width}
            onClick={() => change(s.width)}
          >
            {s.width < 600 ? <Smartphone size={14} /> : <Monitor size={14} />}
            {s.name}
          </button>
        ))}
      </fieldset>
      {visual && report && (
        <p className="capture-verdict">
          {nameOf(report.agentId)} · 视觉对比　
          {report.status === 'passed' ? '符合目标' : report.status === 'failed' ? '发现差异' : '缺少完整结论'}
        </p>
      )}
      <div className="capture-versions">
        {visual && (
          <Capture
            title="目标图"
            note={report?.target}
            shot={{ ...view, imageId: 'target', issues: [], requests: undefined }}
          />
        )}
        {versions.map((v, i) => {
          const shot = v.screenshots?.find((s) => s.caseId === active && s.width === view.width)
          const status =
            visual && v.visual?.status === 'failed'
              ? 'failed'
              : visual && v.visual?.status === 'not_run'
                ? 'not_run'
                : shot?.status
          return (
            shot && (
              <Capture
                key={v.id + active + view.width}
                shot={{ ...shot, status: status ?? shot.status }}
                note={visual ? (view.width < 600 ? v.visual?.mobile : v.visual?.desktop) : undefined}
                title={i === 0 ? '首次验收' : `复测 ${i}`}
              />
            )
          )
        })}
      </div>
    </section>
  )
}

// OpenUI receives only validated scenario IDs. The task context owns images and local actions.

export default function BrowserEvidence({ task }: { task: Task }) {
  const ids = ensureValue(task.orchestration.project?.suite, '浏览器验收配置')
    .cases.filter((c) => c.kind === 'browser')
    .map((c) => c.id)
  return (
    <Evidence.Provider value={task}>
      <Comparison cases={ids} />
    </Evidence.Provider>
  )
}
