import { uiPreferences } from '../services/uiPreferences'
import { ProjectBinding, ProjectFiles } from './ProjectFiles'
import { Suspense, useLayoutEffect, useRef, useState } from 'react'
import { Sheet } from './Members'
import type { Channel, Panel, DrawerTab, Job } from './api'
import type { Attachment } from './composer'

type Props = {
  channel: Channel
  update: (channel: Channel) => void
  job?: Job
  tab: DrawerTab
  go: (tab?: DrawerTab) => void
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
export function TaskDrawer(props: Props) {
  const { job, tab, go, panel } = props
  const [useGroup, chooseGroup] = useState(!job)
  const project = props.channel.preferences?.project
  const group = useGroup && !!project
  const fileView = tab === 'files' || !job
  const close = () => go()
  return (
    <Sheet drawer title={job?.title ?? '群项目 · 只读'} close={close}>
      <DrawerResize />
      {job && (
        <div className="n-row n-desk-tools">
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
      <div className="n-desk-panel">
        <Suspense fallback={<p>正在打开任务…</p>}>
          {fileView ? (
            job || project ? (
              <ProjectFiles
                key={group ? project?.id : job?.id}
                taskId={group ? undefined : job?.id}
                channel={props.channel}
                go={close}
                attach={props.attach}
              />
            ) : (
              <p>选择目录后可以浏览源码，引用并发送时才会分享内容。</p>
            )
          ) : (
            panel(job.id, tab, go, props.discuss)
          )}
        </Suspense>
      </div>
    </Sheet>
  )
}

function DrawerResize() {
  const grab = useRef<number>()
  const grip = useRef<HTMLButtonElement>(null)
  const widthKey = 'neko:drawer-width'
  useLayoutEffect(() => {
    const saved = Number(uiPreferences.getItem(widthKey))
    if (saved >= 360 && Number.isFinite(saved))
      grip.current?.closest<HTMLElement>('.n-app')?.style.setProperty('--panel-width', `${saved}px`)
  }, [])
  function remember() {
    const width = grip.current?.closest<HTMLElement>('.n-app')?.style.getPropertyValue('--panel-width')
    if (width) uiPreferences.setItem(widthKey, String(parseFloat(width)))
  }
  function change(el: HTMLElement, px: number) {
    const container = el.closest<HTMLElement>('.n-app')
    if (!container) return
    const width = Math.min(Math.max(360, px), Math.max(360, container.clientWidth - 660))
    container.style.setProperty('--panel-width', `${width}px`)
  }
  return (
    <button
      className="n-drawer-grip"
      ref={grip}
      aria-label="调整面板宽度"
      title="拖动或按左右方向键调整宽度，双击复位"
      type="button"
      onPointerDown={(event) => {
        if (event.button !== 0) return
        event.currentTarget.setPointerCapture(event.pointerId)
        grab.current = event.clientX + (event.currentTarget.closest('dialog')?.clientWidth ?? 0)
      }}
      onLostPointerCapture={() => {
        grab.current = undefined
        remember()
      }}
      onPointerMove={(event) => {
        if (grab.current !== undefined && event.currentTarget.hasPointerCapture(event.pointerId))
          change(event.currentTarget, grab.current - event.clientX)
      }}
      onDoubleClick={(event) => {
        uiPreferences.removeItem(widthKey)
        event.currentTarget.closest<HTMLElement>('.n-app')?.style.removeProperty('--panel-width')
      }}
      onKeyDown={(event) => {
        if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return
        event.preventDefault()
        const width = event.currentTarget.closest('dialog')?.clientWidth ?? 0
        change(event.currentTarget, width + (event.key === 'ArrowLeft' ? 32 : -32))
        remember()
      }}
    />
  )
}
