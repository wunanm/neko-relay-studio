import { useState } from 'react'
import { GitBranch } from 'lucide-react'
import { fetchJson } from '../services/api'

type Preview = {
  files: string[]
  eligible: string[]
  title: string
  body: string
  digest: string
  base: string
  head: string
  repo?: string
  branch: string
  canPublish: boolean
  commit?: string
  pr?: { url: string; state: string; reused?: boolean }
}
export function GitDelivery({ id }: { id: string }) {
  const [view, show] = useState<Preview>()
  const [files, select] = useState<string[]>([])
  const [busy, lock] = useState(false)
  const [error, fail] = useState('')
  const [confirm, choose] = useState(false)
  const stale = view && JSON.stringify([...files].sort()) !== JSON.stringify(view.files)
  async function run(action: 'preview' | 'commit' | 'draft') {
    if (busy) return
    lock(true)
    fail('')
    try {
      const result = await fetchJson<Preview>(`/api/orchestration/tasks/${encodeURIComponent(id)}/git`, {
        method: 'POST',
        body: JSON.stringify({
          action,
          files: view ? files : undefined,
          digest: view?.digest,
          confirmed: action !== 'preview',
          confirmRepo: action === 'draft' ? view?.repo : undefined,
        }),
      })
      show(result)
      select(result.files)
    } catch (e) {
      fail((e as Error).message)
    } finally {
      lock(false)
      choose(false)
    }
  }
  return (
    <details className="core-git">
      <summary>
        <GitBranch size={15} /> 交付到 Git
      </summary>
      <p>只将验收范围内勾选的内容提交到独立分支。保留当前工作区、分支和暂存区。</p>
      {view && (
        <fieldset disabled={busy}>
          <legend>本次提交</legend>
          {view.eligible.map((file) => (
            <label key={file} className="core-option">
              <input
                type="checkbox"
                checked={files.includes(file)}
                onChange={(e) => {
                  choose(false)
                  select(e.target.checked ? [...files, file] : files.filter((f) => f !== file))
                }}
              />
              {file}
            </label>
          ))}
        </fieldset>
      )}
      <button type="button" disabled={busy || (!!view && !files.length)} onClick={() => run('preview')}>
        核对内容与基线
      </button>
      {view && !stale && (
        <>
          <p>
            {view.repo ?? '仅本地'} · {view.base} @ {view.head.slice(0, 10)} → {view.branch}
          </p>
          <pre>{view.body}</pre>
          {view.commit ? (
            <p>已创建本地提交 {view.commit.slice(0, 12)}</p>
          ) : (
            <button type="button" disabled={busy} onClick={() => run('commit')}>
              确认提交到本地独立分支
            </button>
          )}
          {view.pr ? (
            <p>
              {view.pr.reused ? '已核对现有 PR' : '草稿 PR 已创建'} · {view.pr.state} · {view.pr.url}
            </p>
          ) : view.commit && view.canPublish ? (
            <>
              <label className="core-option">
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={confirm}
                  onChange={(e) => choose(e.target.checked)}
                />
                我已核对上面的文件、说明与目标，允许上传到 {view.repo}
              </label>
              <button type="button" disabled={!confirm || busy} onClick={() => run('draft')}>
                确认推送并创建草稿 PR
              </button>
            </>
          ) : (
            !view.canPublish && <small>外部发布未开启或尚未配置 GitHub 仓库。</small>
          )}
        </>
      )}
      {busy && (
        <p aria-live="polite" aria-atomic="true">
          正在核对 Git 状态…
        </p>
      )}
      {error && <p role="alert">{error}</p>}
    </details>
  )
}
