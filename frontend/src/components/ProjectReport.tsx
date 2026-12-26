import { keyedRows } from '../viewValues'
import { Script } from './ProjectScripts'
import type { Task, ProjectRun } from '../services/core'

const labels: Record<string, string> = {
  snapshot: '复制项目',
  build: '构建',
  test: '已有测试',
  api: '后端就绪',
  web: '页面就绪',
  browser: '浏览器实测',
}
function Steps({ run }: { run: ProjectRun }) {
  return (
    <ol className="nr-steps">
      {keyedRows(run.steps).map(({ item: s, rowKey }) => (
        <li key={rowKey} data-state={s.status}>
          <b>{labels[s.phase]}</b>
          <div>
            {s.script?.replace(/(?:^|\/)package\.json#/, ' · ').replace(/^ · /, '根目录 · ') ??
              (s.phase === 'snapshot' ? s.files && `${s.files} 份源文件` : s.views && `${s.views} 张截图`)}
            {s.url && <small>{s.url}</small>}
            {s.detail && <pre>{s.detail}</pre>}
          </div>
          <strong>
            {s.status === 'running'
              ? '进行中'
              : s.status === 'failed'
                ? '未通过'
                : s.http
                  ? `HTTP ${s.http}`
                  : s.exitCode === 0
                    ? '退出码 0'
                    : '通过'}
          </strong>
        </li>
      ))}
    </ol>
  )
}

export default function ProjectReport({ state: s }: { state: Task['orchestration'] }) {
  const live = s.project?.live
  if (!live) return null
  const run = s.projectRun
  const scripts = [...live.build, ...live.test, ...(live.api ? [live.api] : []), live.web]
  const earlier = s.evidence.filter((e) => e.gateId === 'project_scripts' && e.validity === 'superseded')
  return (
    <div className="nr-record">
      <details open={s.status === 'awaiting_approval' || s.status === 'awaiting_test'}>
        <summary>
          项目验收 · {scripts.length} 项脚本 · 页面 {live.route}
        </summary>
        {keyedRows(scripts).map(({ item: script, rowKey }) => (
          <Script script={script} key={rowKey} />
        ))}
        <p>
          页面端口 {live.webPort || '自动'}
          {live.api &&
            ` · 后端端口 ${live.apiPort || '自动'}${live.health ? ` · 健康检查 ${live.health}` : ''}`}
        </p>
        <p>
          在临时副本执行已选项目脚本及候选代码，失败后可自动重跑。脚本使用当前用户权限，可访问本机和网络。请仅授权可信项目。交付前需再确认。
        </p>
      </details>
      {run && <Steps run={run} />}
      {run?.cleanup && <p role="alert">{run.cleanup}</p>}
      {earlier.map(
        (e, i) =>
          e.steps && (
            <details key={e.id}>
              <summary>第 {i + 1} 轮验收记录 · 已失效</summary>
              <Steps run={{ status: e.status, steps: e.steps }} />
            </details>
          )
      )}
    </div>
  )
}
