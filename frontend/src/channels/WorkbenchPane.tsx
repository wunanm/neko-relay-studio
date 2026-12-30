import { X } from 'lucide-react'
import { type PointerEvent, Suspense, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { uiPreferences } from '../services/uiPreferences'
import type { Channel, DrawerTab, Job, OpenPane, Panel } from './api'
import type { Attachment } from './composer'
import { ProjectBinding, ProjectFiles } from './ProjectFiles'
import type { WorkbenchPaneStore } from './workbenchPaneStore'
import './workbenchPane.css'

type Props = {
  channel: Channel
  update: (channel: Channel) => void
  job?: Job
  consult?: () => void
  mount?: (target: HTMLDivElement | null) => void
  tab: DrawerTab
  go: OpenPane
  pane: WorkbenchPaneStore
  discuss: (text: string, image?: string) => void
  panel: Panel
  attach: (file: Attachment) => void
}
const tabs = [
  ['relay', '进度与审批'],
  ['diff', 'Diff'],
  ['terminal', '终端'],
  ['files', '文件'],
  ['preview', '预览'],
] as const

export function PaneSwitch({ pane }: { pane: WorkbenchPaneStore }) {
  const panel = useSyncExternalStore(pane.subscribePanel, pane.readPanel)
  return (
    <fieldset className="n-panel-switch" aria-label="切换聊天和工作台" data-panel={panel}>
      {(['chat', 'desk'] as const).map((id) => (
        <button type="button" key={id} aria-pressed={panel === id} onClick={() => pane.switchPanel(id)}>
          {id === 'chat' ? '聊天' : '工作台'}
        </button>
      ))}
    </fieldset>
  )
}

export function WorkbenchPane(props: Props) {
  const { pane, job, tab, go, panel } = props
  const { target } = useSyncExternalStore(pane.subscribe, pane.read)
  const percent = useSyncExternalStore(pane.subscribeWidth, pane.readWidth)
  const [useGroup, chooseGroup] = useState(!job)
  const project = props.channel.preferences?.project
  const group = useGroup && !!project
  const fileView = tab === 'files' || !job
  const close = () => go()
  const section = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    if (target && job?.id) chooseGroup(false)
  }, [target, job?.id])
  useLayoutEffect(() => {
    const container = section.current
    const origin = document.activeElement
    const fallback = container?.parentElement?.querySelector<HTMLTextAreaElement>('.n-compose textarea')
    container?.focus({ preventScroll: true })
    function dismiss(event: KeyboardEvent) {
      if (
        event.key !== 'Escape' ||
        event.isComposing ||
        event.defaultPrevented ||
        document.querySelector('dialog[open],[role=dialog]')
      )
        return
      if (
        !(event.target instanceof Element) ||
        event.target.closest('.xterm, .n-compose, [contenteditable=true]')
      )
        return
      if (container?.contains(event.target) || event.target === document.body) {
        event.preventDefault()
        go()
      }
    }
    window.addEventListener('keydown', dismiss)
    return () => {
      window.removeEventListener('keydown', dismiss)
      if (!container?.contains(document.activeElement) && document.activeElement !== document.body) return
      queueMicrotask(() => {
        if (document.activeElement !== document.body) return
        const button =
          origin instanceof HTMLElement && origin.isConnected && origin.offsetWidth ? origin : fallback
        button?.focus({ preventScroll: true })
      })
    }
  }, [go])
  return (
    <aside
      aria-label="任务工作区"
      className="n-workbench"
      tabIndex={-1}
      ref={section}
      style={{ flexBasis: `${percent}%` }}
    >
      <ResizeHandle pane={pane} width={percent} />
      <header className="n-row n-work-title">
        <h2 className="n-fill n-cut" title={job?.title}>
          {job?.title ?? '项目文件 · 只读'}
        </h2>
        <button type="button" aria-label="关闭工作区" title="关闭工作区 · Esc" onClick={close}>
          <X size={17} />
        </button>
      </header>
      {job && (
        <div className="n-row n-desk-tools">
          {props.consult && (
            <button type="button" className="n-btn" onClick={props.consult}>
              项目咨询
            </button>
          )}
          {tabs.map(([key, label]) => (
            <button
              type="button"
              className="n-btn"
              key={key}
              aria-pressed={tab === key}
              onClick={() => go(key)}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      {fileView && (
        <ProjectBinding channel={props.channel} update={props.update} open={() => chooseGroup(true)} />
      )}
      {fileView && job && project && (
        <div className="n-row n-desk-tools">
          <button type="button" className="n-btn" aria-pressed={!group} onClick={() => chooseGroup(false)}>
            任务文件
          </button>
          <button type="button" className="n-btn" aria-pressed={group} onClick={() => chooseGroup(true)}>
            群项目
          </button>
        </div>
      )}
      {props.mount ? (
        <div ref={props.mount} className="n-desk-panel n-native-pane" />
      ) : (
        <div className={fileView ? 'n-desk-panel' : 'n-desk-panel n-native-pane'}>
          <Suspense fallback={<p>正在打开任务…</p>}>
            {fileView ? (
              job || project ? (
                <ProjectFiles
                  key={JSON.stringify([group ? project?.id : job?.id, target?.path])}
                  initialPath={group ? undefined : target?.path}
                  taskId={group ? undefined : job?.id}
                  channel={props.channel}
                  go={close}
                  attach={props.attach}
                />
              ) : (
                <p>选择目录后可以浏览源码，引用并发送时才会分享内容。</p>
              )
            ) : (
              panel(job.id, tab, go, props.discuss, target)
            )}
          </Suspense>
        </div>
      )}
    </aside>
  )
}

type Drag = { id: number; start: number; x: number; span: number; next: number }
function ResizeHandle({ pane, width }: { pane: WorkbenchPaneStore; width: number }) {
  const drag = useRef<Drag>()
  const frame = useRef<number>()
  useLayoutEffect(
    () => () => {
      if (frame.current !== undefined) cancelAnimationFrame(frame.current)
    },
    []
  )
  function commit(value: number) {
    pane.resize(value)
    uiPreferences.setItem('neko:pane-percent', String(pane.readWidth()))
  }
  function position(event: PointerEvent, track: Drag) {
    return track.start + ((track.x - event.clientX) * 100) / track.span
  }
  function finish(id: number, value?: number) {
    if (drag.current?.id !== id) return
    if (frame.current !== undefined) cancelAnimationFrame(frame.current)
    frame.current = undefined
    commit(value ?? drag.current.start)
    drag.current = undefined
  }
  return (
    <hr
      aria-orientation="vertical"
      aria-label="调整工作区宽度"
      tabIndex={0}
      className="n-work-grip"
      aria-valuemin={35}
      aria-valuemax={65}
      aria-valuenow={Number(width.toFixed(2))}
      aria-valuetext={`${Math.round(width)}%`}
      title="拖动或按左右方向键调整宽度，双击或回车复位"
      onPointerDown={(event) => {
        if (event.button !== 0 || !event.isPrimary || drag.current) return
        const zone = event.currentTarget.closest('.n-conversation-zone')
        const span = zone?.getBoundingClientRect().width
        if (!span) return
        event.currentTarget.setPointerCapture(event.pointerId)
        drag.current = { id: event.pointerId, start: width, next: width, x: event.clientX, span }
      }}
      onPointerMove={(event) => {
        const track = drag.current
        if (!track || track.id !== event.pointerId) return
        track.next = position(event, track)
        frame.current ??= requestAnimationFrame(() => {
          frame.current = undefined
          if (drag.current === track) pane.resize(track.next)
        })
      }}
      onPointerUp={(event) => {
        const track = drag.current
        if (track) finish(event.pointerId, position(event, track))
      }}
      onPointerCancel={(event) => finish(event.pointerId)}
      onLostPointerCapture={(event) => finish(event.pointerId)}
      onDoubleClick={() => commit(50)}
      onKeyDown={(event) => {
        const step = event.shiftKey ? 5 : 1
        const widths: Record<string, number> = {
          ArrowLeft: width + step,
          ArrowRight: width - step,
          Home: 35,
          End: 65,
          Enter: 50,
        }
        if (typeof widths[event.key] !== 'number' || drag.current) return
        event.preventDefault()
        commit(widths[event.key])
      }}
    />
  )
}
