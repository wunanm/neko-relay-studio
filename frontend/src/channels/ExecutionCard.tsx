import { useLayoutEffect, useRef, useState } from 'react'
import {
  CheckCircle2,
  CircleDashed,
  FileCode2,
  FileDiff,
  GitBranch,
  Monitor,
  Terminal,
  Workflow,
} from 'lucide-react'
import { coreLabel, nameOf, reasons } from '../services/core'
import type { Chat } from './useChat'
import type { DrawerTab, Job } from './api'
import { graphLayers, type Step, type Progress } from './executionGraph'
import { useExecutionProgress } from './useExecutionProgress'
import './executionCard.css'

function identity(step: Step) {
  return step.agentId ? nameOf(step.agentId) : step.role === 'reviewer' ? '独立审阅' : '等待分配'
}
function StepGraph({ steps, openFile }: { steps: Step[]; openFile: (file: string) => void }) {
  const grid = useRef<HTMLDivElement>(null)
  const [paths, connect] = useState<string[]>([])
  const layers = graphLayers(steps)
  useLayoutEffect(() => {
    const el = grid.current
    if (!el) return
    function draw() {
      if (!el) return
      const cells = new Map(
        Array.from(el.querySelectorAll<HTMLElement>('[data-step]')).map((item) => [item.dataset.step, item])
      )
      const edges: string[] = []
      for (const step of steps) {
        const right = cells.get(step.id)
        if (!right) continue
        for (const id of step.dependsOn) {
          const left = cells.get(id)
          if (!left) continue
          const x = left.offsetLeft + left.offsetWidth,
            y = left.offsetTop + left.offsetHeight / 2
          const end = right.offsetLeft,
            top = right.offsetTop + right.offsetHeight / 2
          const middle = (x + end) / 2
          edges.push(`M${x} ${y} C${middle} ${y},${middle} ${top},${end} ${top}`)
        }
      }
      connect(edges)
    }
    const observer = new ResizeObserver(draw)
    observer.observe(el)
    draw()
    return () => observer.disconnect()
  }, [steps])
  const order = new Map(steps.map((step, i) => [step.id, i + 1]))
  return (
    <section className="n-exec-dependencies" aria-label="分工与依赖关系">
      <div ref={grid} className="n-exec-graph">
        <svg width="100%" height="100%" aria-hidden="true">
          <path d={paths.join(' ')} fill="none" stroke="currentColor" strokeWidth={1.5} />
        </svg>
        {layers.map((column) => (
          <div key={column[0].id} className="n-exec-lane">
            {column.map((step) => (
              <div key={step.id} className="n-exec-step" data-step={step.id} data-status={step.status}>
                <b>
                  {order.get(step.id)} · {identity(step)}
                </b>
                <span>{step.goal || '执行任务'}</span>
                <small>
                  {coreLabel(step.status)}
                  {step.dependsOn.length > 0 &&
                    ` · 依赖 ${step.dependsOn.map((id) => order.get(id)).join('、')}`}
                </small>
                {step.files.map((file) => (
                  <FileLink key={file} file={file} open={openFile} />
                ))}
              </div>
            ))}
          </div>
        ))}
      </div>
    </section>
  )
}
function FileLink({ file, open }: { file: string; open: (file: string) => void }) {
  return (
    <button className="n-exec-file" type="button" onClick={() => open(file)} title={file}>
      <FileCode2 size={14} aria-hidden="true" />
      <span className="n-cut">{file}</span>
    </button>
  )
}
function checks(info: Progress) {
  const { test, build, status } = info
  const reports: string[] = []
  if (build) reports.push(`构建${coreLabel(build)}`)
  if (test) {
    const counts =
      test.passed !== undefined && test.total !== undefined ? ` · ${test.passed}/${test.total}` : ''
    reports.push(`测试${coreLabel(test.status)}${counts}`)
  } else if (status === 'testing' || status === 'verifying') reports.push(coreLabel(status))
  else if (['completed', 'awaiting_merge_approval'].includes(status)) reports.push('无自动测试报告')
  return reports.join(' · ')
}
export default function ExecutionCard({ job, chat }: { job: Job; chat: Chat }) {
  const { host, progress, error, retry } = useExecutionProgress(job, chat.online)
  const { follow, log } = chat
  const newer = progress && job.updatedAt && job.updatedAt > progress.updatedAt
  const status = progress && !newer ? progress.status : job.status
  const active = progress?.nodes.filter((step) => step.status === 'running') ?? []
  const step = active[0] ?? progress?.nodes[0]
  const tier = progress?.decisionTier
  const checkReport = progress && checks(progress)
  const complete = status === 'completed'
  const review = status === 'awaiting_merge_approval'
  const approval = status === 'awaiting_approval'
  const message =
    progress?.reason && (reasons[progress.reason] ?? (approval ? '计划需人工核对' : '请打开进度查看详情'))
  const graph = tier === 'L2' && !!progress?.nodes.length
  function show(tab: DrawerTab, path?: string) {
    if (chat.pane) return chat.pane.openDrawer(tab, path, undefined, job.id)
    chat.pin(job.id)
    chat.openDrawer(tab, path)
  }
  const openFile = (file: string) => show(progress?.hasDiff ? 'diff' : 'files', file)
  useLayoutEffect(() => {
    if (progress && follow.current && log.current) log.current.scrollTop = log.current.scrollHeight
  }, [progress, follow, log])
  return (
    <article ref={host} className="n-exec" aria-label={`执行任务 · ${job.title}`} data-status={status}>
      <div className="n-exec-inner">
        <div className="n-exec-head">
          <span className="n-exec-tier">
            <Workflow size={15} aria-hidden="true" />
            {tier ?? '调度'}
            {progress?.verificationTier && ` · ${progress.verificationTier}`}
          </span>
          <strong>{job.title}</strong>
          <span role="status" className="n-exec-status">
            {complete ? <CheckCircle2 size={14} /> : <CircleDashed size={14} />}
            {review ? '待确认合并' : coreLabel(status)}
          </span>
        </div>
        {graph && progress ? (
          <>
            <div className="n-exec-sub">
              <GitBranch size={14} />
              {progress.nodes.length} 个分工 ·{' '}
              {active.length > 1 ? `${active.length} 路并行中` : `${active.length} 个执行中`}
            </div>
            <StepGraph steps={progress.nodes} openFile={openFile} />
          </>
        ) : (
          <>
            {step && (
              <div className="n-exec-sub">
                {identity(step)} · {step.activeFile ? `正在处理 ${step.activeFile}` : coreLabel(step.status)}
              </div>
            )}
            {!!progress?.files.length && (
              <div className="n-exec-files">
                {progress.files.map((file) => (
                  <FileLink file={file} key={file} open={openFile} />
                ))}
              </div>
            )}
          </>
        )}
        {checkReport && <small className="n-exec-check">{checkReport}</small>}
        {message && <small>{message}</small>}
        {!chat.online ? (
          <small>已离线，显示上次同步的进度</small>
        ) : (
          error && (
            <small>
              进度同步失败{' '}
              <button type="button" onClick={retry}>
                重试
              </button>
            </small>
          )
        )}
        <div className="n-exec-actions">
          <button type="button" className={review ? 'n-primary' : 'n-btn'} onClick={() => show('diff')}>
            <FileDiff size={14} />
            {review ? '审阅 Diff' : 'Diff'}
          </button>
          <button type="button" className={approval ? 'n-primary' : 'n-btn'} onClick={() => show('relay')}>
            {approval ? '核对计划' : '进度与审批'}
          </button>
          <button type="button" onClick={() => show('terminal')}>
            <Terminal size={14} />
            终端
          </button>
          <button type="button" onClick={() => show('preview')}>
            <Monitor size={14} />
            预览
          </button>
        </div>
      </div>
    </article>
  )
}
