import { Folder } from 'lucide-react'
import { type ComponentProps, lazy, Suspense, useState } from 'react'
import { ErrorBoundary } from '../components/ErrorBoundary'
import { relayApi } from '../services/api'
import { type Channel, channels } from './api'
import './source.css'

const ProjectSource = lazy(() => import('./ProjectSource'))

export function ProjectFiles(props: ComponentProps<typeof ProjectSource>) {
  return (
    <ErrorBoundary dismiss={props.go}>
      <Suspense fallback={<p role="status">正在打开项目文件…</p>}>
        <ProjectSource {...props} />
      </Suspense>
    </ErrorBoundary>
  )
}

export function ProjectBinding({
  channel,
  update,
  open,
  execution,
  onChoosing,
}: {
  channel: Channel
  update: (channel: Channel) => void
  open?: () => void
  execution?: { path?: string; pending: boolean }
  onChoosing?: (active: boolean) => void
}) {
  const [error, warn] = useState('')
  const [saving, save] = useState(false)
  const project = channel.preferences?.project
  async function bind(clear: boolean) {
    save(true)
    onChoosing?.(true)
    try {
      const path = clear ? null : await relayApi.pickLocalDirectory(true)
      if (!clear && !path) return
      const result = await channels.preferences(channel.id, { action: 'project', path })
      update(result.channel)
      warn('')
      if (path) open?.()
    } catch (error) {
      warn((error as Error).message)
    } finally {
      save(false)
      onChoosing?.(false)
    }
  }
  return (
    <div className="n-binding">
      <div className="n-row">
        <Folder size={15} />
        <span className="n-fill n-cut" title={execution?.path}>
          {execution?.path || project?.label || (execution ? '选择本次工程' : '无需创建任务')}
        </span>
        <button
          type="button"
          className="n-btn"
          disabled={saving || execution?.pending}
          onClick={() => bind(false)}
        >
          {project ? '更换目录' : execution ? '绑定项目目录' : '绑定只读目录'}
        </button>
        {project && (
          <button type="button" disabled={saving || execution?.pending} onClick={() => bind(true)}>
            解绑
          </button>
        )}
      </div>
      {error && <small role="alert">{error}</small>}
    </div>
  )
}
