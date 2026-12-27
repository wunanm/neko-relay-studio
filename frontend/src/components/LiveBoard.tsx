import { ensureValue, keyedRows } from '../viewValues'
import { useCallback } from 'react'
import { createContext, useContext, useLayoutEffect, useRef, useState, useEffect } from 'react'
import {
  Activity,
  Check,
  ChevronRight,
  FileDiff,
  Focus,
  GitFork,
  Minus,
  Plus,
  Scan,
  ShieldCheck,
  TerminalSquare,
  Timer,
  Workflow,
  RotateCcw,
} from 'lucide-react'
import {
  arrange,
  graphPoints,
  latestSubmission,
  liveCall,
  lastCall,
  workspaceOf,
  elapsed,
  callText,
  person,
  W,
  H,
  type Jump,
  type Point,
  type Call,
} from '../services/observe'
import { type Task, stepTitle, coreLabel } from '../services/core'
import { SpeakerAvatar } from './NekoIcons'
import './LiveBoard.css'

type Transform = { x: number; y: number; k: number }
export type Camera = {
  version?: number
  selected?: string
  transform?: Transform | 'fit'
  w?: number
  h?: number
}
type Props = { camera: Camera; task: Task; online: boolean; jump: Jump }
const Data = createContext<Props | null>(null)
const good = (s: string) => ['completed', 'succeeded', 'passed'].includes(s)
export const tone = (s: string) =>
  good(s)
    ? 'done'
    : ['running', 'planning', 'testing', 'verifying'].includes(s)
      ? 'live'
      : ['failed', 'blocked', 'unknown', 'needs_revision'].includes(s)
        ? 'bad'
        : s.startsWith('awaiting') || ['paused', 'reconnecting'].includes(s)
          ? 'hold'
          : 'idle'

function Ticker({ call }: { call: Call }) {
  const [, tick] = useState(0)
  const running = liveCall(call)
  useEffect(() => {
    if (!running) return
    const timer = setInterval(() => tick((n) => n + 1), 1000)
    return () => clearInterval(timer)
  }, [running])
  if (!call.startedAt || (!call.endedAt && !liveCall(call))) return null
  return (
    <span className="lb-time">
      <Timer size={13} />
      {elapsed(call.startedAt, call.endedAt)}
    </span>
  )
}

function Board() {
  const { task, online, jump, camera } = ensureValue(useContext(Data), 'Data')
  const s = task.orchestration
  const points = graphPoints(task)
  const { width, height, positions } = arrange(points)
  const restored = camera.version === s.planVersion
  const [selected, select] = useState(restored ? (camera.selected ?? '') : '')
  const [transform, setTransform] = useState<Camera['transform']>(restored ? camera.transform : undefined)
  const viewport = useRef<HTMLDivElement>(null)
  const [{ w, h }, size] = useState({ w: 0, h: 0 })
  const drag = useRef<{ x: number; y: number }>()
  useLayoutEffect(() => {
    const target = ensureValue(viewport.current, 'viewport.current')
    const observer = new ResizeObserver(() => size({ w: target.clientWidth, h: target.clientHeight }))
    observer.observe(target)
    size({ w: target.clientWidth, h: target.clientHeight })
    return () => observer.disconnect()
  }, [])
  const current =
    points.find((p) => p.id === selected) ??
    points.find((p) => tone(p.state) === 'live') ??
    points.find((p) => ['bad', 'hold'].includes(tone(p.state))) ??
    points.find((p) => p.state === 'pending') ??
    ensureValue(points.at(-1), 'points.at(-1')
  const focus = ensureValue(
    positions.find((n) => n.p.id === current.id),
    'positions.find((n => n.p'
  )
  const k0 = Math.max(0.8, Math.min(1.12, (w - 56) / width, (h - 46) / height))
  const center = useCallback(
    (k: number, point?: typeof focus) => {
      const xy = (total: number, room: number, pos: number) =>
        total * k <= room - 28
          ? (room - total * k) / 2
          : Math.max(room - total * k - 18, Math.min(18, room / 2 - pos * k))
      return {
        k,
        x: xy(width, w, (point?.x ?? focus.x) + W / 2),
        y: xy(height, h, (point?.y ?? focus.y) + H / 2),
      }
    },
    [width, height, w, h, focus.x, focus.y]
  )
  // Fit is a mode. Resizing a split pane must not freeze the previous scale.
  const t =
    transform === 'fit'
      ? center(Math.max(0.1, Math.min(1.12, (w - 44) / width, (h - 36) / height)))
      : (transform ?? center(k0))
  useLayoutEffect(() => {
    if (!w || !h) return
    const changed = camera.w !== w || camera.h !== h
    Object.assign(camera, { version: s.planVersion, selected, transform, w, h })
    if (changed && transform && transform !== 'fit') setTransform(center(transform.k))
  }, [center, camera, s.planVersion, selected, transform, w, h])
  const move = useCallback(
    (x: number, y: number, k = t.k) =>
      setTransform({
        k,
        x: Math.min(w - 55, Math.max(55 - width * k, x)),
        y: Math.min(h - 42, Math.max(42 - height * k, y)),
      }),
    [w, h, width, height, t.k]
  )
  const zoom = useCallback(
    (factor: number, x = w / 2, y = h / 2) => {
      const k = Math.max(Math.min(t.k, 0.32), Math.min(1.75, t.k * factor))
      move(x - ((x - t.x) * k) / t.k, y - ((y - t.y) * k) / t.k, k)
    },
    [move, w, h, t.k, t.x, t.y]
  )
  const field = viewport.current
  useEffect(() => {
    if (!field) return
    function wheel(e: WheelEvent) {
      if (!field || !(e.ctrlKey || e.metaKey || e.shiftKey)) return
      e.preventDefault()
      const rect = field.getBoundingClientRect()
      if (e.ctrlKey || e.metaKey) zoom(e.deltaY < 0 ? 1.1 : 0.9, e.clientX - rect.left, e.clientY - rect.top)
      else move(t.x - (e.deltaX || e.deltaY), t.y)
    }
    field.addEventListener('wheel', wheel, { passive: false })
    return () => field.removeEventListener('wheel', wheel)
  }, [field, move, zoom, t.x, t.y])
  function choose(p: Point, ensure = false) {
    select(p.id)
    const pos = ensureValue(
      positions.find((n) => n.p.id === p.id),
      'positions.find((n => n.p'
    )
    if (
      ensure ||
      pos.x * t.k + t.x < 0 ||
      pos.y * t.k + t.y < 0 ||
      (pos.x + W) * t.k + t.x > w ||
      (pos.y + H) * t.k + t.y > h
    )
      setTransform(center(Math.max(0.85, t.k), pos))
  }
  const done = points.filter((p) => good(p.state) || p.state === 'skipped').length
  const call = lastCall(current.calls)
  const attempt = latestSubmission(
    s.attempts.filter(
      (a) => a.nodeId === current.id && a.planVersion === s.planVersion && a.agentId === current.owner
    )
  )
  const files = Object.keys(attempt?.files ?? {})
  const target =
    files.find((f) => attempt?.files?.[f] !== s.project?.source?.[f]) ??
    files[0] ??
    (current.id === '@gate' ? current.files[0] : undefined)
  const members = [
    ...new Set(
      [
        ...s.invocations.map((c) => c.agentId),
        ...points.map((p) => p.owner),
        ...(s.planning?.team?.members ?? []),
      ].filter(Boolean)
    ),
  ]
  const active = s.invocations.filter(liveCall)
  const repaired = s.repairs?.at(-1)
  return (
    <section className="lb" aria-label="协作画布">
      <header>
        <span className="lb-title">
          <Workflow size={17} />
          协作路径
        </span>
        <span className="lb-counter">
          {done} / {points.length}
        </span>
        <span className="lb-progress">
          {points.map((p) => (
            <i key={p.id} data-tone={tone(p.state)} />
          ))}
        </span>
        <div className="lb-tools">
          <button
            type="button"
            title="缩小"
            aria-label="缩小"
            disabled={t.k <= 0.32}
            onClick={() => zoom(0.82)}
          >
            <Minus size={14} />
          </button>
          <button type="button" title="还原比例" onClick={() => setTransform(center(1))}>
            {Math.round(t.k * 100)}%
          </button>
          <button
            type="button"
            title="放大"
            aria-label="放大"
            disabled={t.k >= 1.75}
            onClick={() => zoom(1.22)}
          >
            <Plus size={14} />
          </button>
          <button
            type="button"
            title="适应画布"
            aria-label="适应画布"
            aria-pressed={transform === 'fit'}
            onClick={() => setTransform('fit')}
          >
            <Scan size={15} />
          </button>
          <button
            type="button"
            title="跟随执行"
            aria-label="跟随执行"
            aria-pressed={!selected && !transform}
            onClick={() => {
              select('')
              setTransform(undefined)
            }}
          >
            <Focus size={15} />
          </button>
        </div>
      </header>
      <div
        className="lb-field"
        ref={viewport}
        style={{
          height: Math.max(194, Math.min(390, height + 70)),
          backgroundPosition: `${t.x}px ${t.y}px, center`,
        }}
        onPointerDown={(e) => {
          if (e.button === 0 && !(e.target as Element).closest('button')) {
            drag.current = { x: e.clientX - t.x, y: e.clientY - t.y }
            e.currentTarget.setPointerCapture(e.pointerId)
          }
        }}
        onPointerMove={(e) => {
          if (drag.current && e.currentTarget.hasPointerCapture(e.pointerId))
            move(e.clientX - drag.current.x, e.clientY - drag.current.y)
        }}
        onLostPointerCapture={() => {
          drag.current = undefined
        }}
      >
        <div
          className="lb-world"
          style={{ width, height, transform: `translate(${t.x}px,${t.y}px) scale(${t.k})` }}
        >
          <svg aria-hidden="true" className="lb-edges" width={width} height={height}>
            {positions.flatMap(({ x, y, p }) =>
              keyedRows(p.deps, (item) => item).map(({ item: id, rowKey }) => {
                const a = positions.find((n) => n.p.id === id)
                if (!a) return null
                const u = a.x + W,
                  v = a.y + H / 2,
                  b = y + H / 2
                const route =
                  x - u > 80
                    ? 'M' +
                      u +
                      ' ' +
                      v +
                      ' C' +
                      (u + 34) +
                      ' ' +
                      v +
                      ' ' +
                      (u + 8) +
                      ' -14 ' +
                      (u + 34) +
                      ' -14 H' +
                      (x - 34) +
                      ' C' +
                      (x - 8) +
                      ' -14 ' +
                      (x - 34) +
                      ' ' +
                      b +
                      ' ' +
                      x +
                      ' ' +
                      b
                    : 'M' +
                      u +
                      ' ' +
                      v +
                      ' C' +
                      (u + 26) +
                      ' ' +
                      v +
                      ' ' +
                      (x - 26) +
                      ' ' +
                      b +
                      ' ' +
                      x +
                      ' ' +
                      b
                return (
                  <g
                    key={rowKey}
                    data-tone={tone(a.p.state)}
                    className={p === current || current.id === id ? 'is-path' : ''}
                  >
                    <path d={route} />
                    <path className="lb-flow" d={route} />
                    <path d={`M${x - 9} ${b - 4} l6 4 -6 4`} />
                  </g>
                )
              })
            )}
          </svg>
          {positions.map(({ x, y, p }, i) => (
            <button
              type="button"
              key={p.id}
              className="lb-node"
              data-tone={tone(p.state)}
              style={{ left: x, top: y, width: W, height: H }}
              title={p.goal}
              aria-pressed={p === current}
              onFocus={() => {
                if (viewport.current) {
                  viewport.current.scrollLeft = 0
                  viewport.current.scrollTop = 0
                }
              }}
              onClick={() => choose(p)}
              onKeyDown={(e) => {
                const d = ['ArrowRight', 'ArrowDown'].includes(e.key)
                  ? 1
                  : ['ArrowLeft', 'ArrowUp'].includes(e.key)
                    ? -1
                    : 0
                if (!d) return
                e.preventDefault()
                const index = (i + d + positions.length) % positions.length
                choose(positions[index].p, true)
                viewport.current
                  ?.querySelectorAll<HTMLButtonElement>('.lb-node')
                  [index].focus({ preventScroll: true })
              }}
            >
              <span className="lb-top">
                <span>{p.title}</span>
                <em>
                  {good(p.state) ? <Check size={12} /> : <i />}
                  {!online && tone(p.state) === 'live' ? '已离线' : p.label}
                </em>
              </span>
              <span className="lb-face">
                {p.owner ? (
                  <SpeakerAvatar
                    speaker={p.owner}
                    size={26}
                    interactive={false}
                    working={online && tone(p.state) === 'live'}
                  />
                ) : (
                  <ShieldCheck size={21} />
                )}
                <b>{person(p.owner)}</b>
                {!!p.round && <small>返工 {p.round}</small>}
              </span>
              <span className="lb-caption">{p.special ? p.detail : p.goal}</span>
            </button>
          ))}
        </div>
      </div>
      {w > 0 && (width * 0.8 > w - 40 || height * 0.8 > h - 30) && (
        <nav aria-label="全图定位" className="lb-map">
          <span>定位</span>
          {positions.map(({ p }, i) => (
            <button
              type="button"
              key={p.id}
              data-tone={tone(p.state)}
              aria-pressed={current === p}
              aria-label={`定位 ${p.title}`}
              title={`${p.title} · ${person(p.owner)} · ${p.label}`}
              onClick={() => choose(p, true)}
            >
              {p.id === '@plan' ? '规' : p.id === '@gate' ? '验' : Number(p.title.split(' ')[1]) || i + 1}
            </button>
          ))}
        </nav>
      )}
      <div className="lb-detail" data-tone={tone(current.state)}>
        <div className="lb-brief">
          <div>
            <GitFork size={14} />
            <strong>{current.title}</strong>
            {current.owner && <span>{person(current.owner)}</span>}
            {call && (online || call.endedAt) && <Ticker call={call} />}
            {call && workspaceOf(call) && (
              <code title={workspaceOf(call)}>副本 {workspaceOf(call)?.slice(-7)}</code>
            )}
          </div>
          <p title={current.goal}>{current.detail}</p>
          {s.operations
            ?.filter((op) => op.nodeId === current.id && op.text)
            .map((op) => (
              <details key={op.id}>
                <summary>{op.kind === 'tool' ? '工具返回' : '成员建议'} · 只读</summary>
                <pre
                  style={{
                    whiteSpace: 'pre-wrap',
                    overflowWrap: 'anywhere',
                    maxHeight: 140,
                    overflow: 'auto',
                  }}
                >
                  {op.text}
                </pre>
                {op.fileDraft && (
                  <details>
                    <summary>
                      {op.fileDraft.file} ·{' '}
                      {s.documents?.[op.fileDraft.file] === op.fileDraft.content
                        ? '与当前候选一致'
                        : '独立提案'}
                    </summary>
                    <small>基线原文</small>
                    <pre>{op.fileDraft.before}</pre>
                    <small>提案内容</small>
                    <pre>{op.fileDraft.content}</pre>
                  </details>
                )}
              </details>
            ))}
          {current.deps.some((id) => id !== '@plan') && !current.special && (
            <div className="lb-prev">
              上游
              {current.deps.map((id) => {
                const dep = points.find((p) => p.id === id)
                return dep ? (
                  <button type="button" key={id} onClick={() => choose(dep, true)}>
                    {dep.title} · {person(dep.owner)}
                  </button>
                ) : null
              })}
            </div>
          )}
          {current.files.length > 0 && (
            <span className="lb-files">
              {current.files.map((f) => (
                <button
                  type="button"
                  key={f}
                  title={f}
                  disabled={!files.includes(f) && !Object.hasOwn(s.documents ?? {}, f)}
                  onClick={() =>
                    jump(
                      files.includes(f) ? current.owner : '',
                      current.id,
                      f,
                      files.includes(f) ? attempt?.id : undefined
                    )
                  }
                >
                  {f}
                </button>
              ))}
            </span>
          )}
        </div>
        <div className="lb-links">
          {(s.mergePending || ['awaiting_approval', 'awaiting_merge_approval'].includes(s.status)) && (
            <button
              type="button"
              className="lb-cta"
              onClick={() => {
                const desk = viewport.current?.closest('.core-desk')
                const place = desk?.querySelector<HTMLElement>(
                  s.mergePending ? '[data-step=report]' : '[data-step=actions]'
                )
                place?.focus({ preventScroll: true })
                place?.scrollIntoView({ block: 'start' })
              }}
            >
              {s.mergePending ? '前往裁决' : '查看审批'}
              <ChevronRight size={13} />
            </button>
          )}
          {target && (
            <button
              type="button"
              onClick={() => jump(attempt ? current.owner : '', current.id, target, attempt?.id)}
            >
              <FileDiff size={14} />
              Diff
            </button>
          )}
          <button
            type="button"
            onClick={() => jump(current.owner, current.special ? call?.nodeId : current.id)}
          >
            <TerminalSquare size={14} />
            观测终端
          </button>
        </div>
      </div>
      {repaired && (
        <div className="lb-repair">
          <RotateCcw size={13} />第 {repaired.round} 轮返工
          {repaired.nodeIds.map((id) => (
            <button
              type="button"
              key={id}
              onClick={() => {
                const p = points.find((p) => p.id === id)
                if (p) choose(p, true)
              }}
            >
              {stepTitle(id)}
              <ChevronRight size={11} />
            </button>
          ))}
          {repaired.reused?.length ? `复用 ${repaired.reused.map(stepTitle).join('、')}` : ''}
        </div>
      )}
      {members.length > 0 && (
        <div className="lb-team">
          <div className="lb-head" aria-live="polite" aria-atomic="true">
            <Activity size={15} />
            成员动态
            <span>
              {online
                ? active.length
                  ? `${new Set(active.map((c) => c.agentId)).size} 人执行中`
                  : '最近记录'
                : '离线 · 已保存记录'}
            </span>
          </div>
          <div>
            {members.map((id) => {
              const all = s.invocations.filter((c) => c.agentId === id),
                c = lastCall(all)
              const owned = points.filter((p) => p.owner === id)
              const point =
                owned.find((p) => p.state === 'running') ??
                owned.find((p) => p.state === 'pending') ??
                owned.at(-1)
              const state = c && liveCall(c) ? 'running' : (point?.state ?? c?.status ?? 'pending')
              const detail =
                c && liveCall(c)
                  ? callText(c)
                  : point?.state === 'pending'
                    ? point.detail
                    : c
                      ? callText(c)
                      : (point?.goal ?? '等待分配')
              return (
                <button
                  type="button"
                  key={id}
                  data-tone={tone(state)}
                  title={detail}
                  onClick={() => jump(id)}
                >
                  <SpeakerAvatar
                    speaker={id}
                    interactive={false}
                    size={32}
                    working={online && state === 'running'}
                  />
                  <span>
                    <b>{person(id)}</b>
                    <em>
                      <i />
                      {online ? coreLabel(state) : '离线'}
                    </em>
                    <small>{detail}</small>
                  </span>
                  <ChevronRight size={14} />
                </button>
              )
            })}
          </div>
        </div>
      )}
    </section>
  )
}

export function LiveBoard(props: Props) {
  return (
    <Data.Provider value={props}>
      <Board />
    </Data.Provider>
  )
}
