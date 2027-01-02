import { useState } from 'react'
import { coreLabel, type Summary } from '../services/core'
import type { Channel, Desk } from './api'
import { type Bin, Remove } from './RecycleBin'
export function TaskList({
  term,
  rows,
  projects,
  bin,
  library,
  desk,
}: {
  term: string
  rows: Channel[]
  projects: Summary[]
  bin: Bin
  library: { id: string; workspacePath: string }[]
  desk: Desk
}) {
  const [status, filterStatus] = useState('')
  const tasks = rows
    .flatMap((roomChannel) => roomChannel.tasks.map((task) => ({ roomChannel, task })))
    .filter(
      ({ task }) =>
        (!status || task.status === status) &&
        `${task.title} ${coreLabel(task.status)}`.toLowerCase().includes(term)
    )

  return (
    <>
      <div className="n-row">
        <button type="button" className="n-btn" onClick={bin.open}>
          回收站 · {bin.items.length}
        </button>
        <select
          className="n-status"
          aria-label="筛选任务状态"
          value={status}
          onChange={(event) => filterStatus(event.target.value)}
        >
          <option value="">全部状态</option>
          {[
            ...new Set([
              ...rows.flatMap((roomChannel) => roomChannel.tasks.map((task) => task.status)),
              'completed',
            ]),
          ].map((key) => (
            <option key={key} value={key}>
              {coreLabel(key)}
            </option>
          ))}
        </select>
      </div>
      {!!projects.length && (
        <details className="n-projects">
          <summary>管理项目 · {projects.length}</summary>
          {projects.map(({ workspacePath: path }) => (
            <div className="bin-row" key={path}>
              <span title={path}>{path}</span>
              <Remove
                title={`删除项目 ${path}`}
                run={() =>
                  bin.remove(
                    'project',
                    library.filter((task) => task.workspacePath === path).map((task) => task.id),
                    path,
                    path
                  )
                }
              />
            </div>
          ))}
        </details>
      )}
      {!tasks.length && (
        <p className="n-hint">{term || status ? '没有匹配的任务' : '尚无任务，可在会话中转任务'}</p>
      )}
      {tasks.map(({ roomChannel, task }) => (
        <div className="bin-row" key={task.id} data-task={task.id}>
          <button type="button" className="n-entry" onClick={() => desk(task.id)}>
            <b className="n-cut" title={task.title}>
              {task.title}
            </b>
            <small className="n-cut" title={roomChannel.title}>
              {coreLabel(task.status)}
              {task.title !== roomChannel.title ? ` · ${roomChannel.title}` : ''}
            </small>
          </button>
          <Remove title={`删除任务 ${task.title}`} run={() => bin.remove('task', [task.id], task.title)} />
        </div>
      ))}
    </>
  )
}
