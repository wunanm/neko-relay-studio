import { ChevronRight, Plug, Settings2 } from 'lucide-react'
import { useState } from 'react'
import { channels, type Guide } from './api'
import { ExperimentalBadge } from './ExperimentalBadge'
export function ConnectionGuides({
  guides,
  term,
  connections,
}: {
  guides: Guide[]
  term: string
  connections: () => void
}) {
  const [checks, setChecks] = useState<Record<string, string | null>>({})
  async function inspect(id: string) {
    if (checks[id] === null) return
    setChecks((old) => ({ ...old, [id]: null }))
    const result = await channels
      .detect(id)
      .then((response) => response.result)
      .catch((error: Error) => error.message)
    setChecks((old) => ({ ...old, [id]: result }))
  }

  const available = guides.filter((guide) => (guide.name + guide.guide).toLowerCase().includes(term))
  return (
    <div className="n-connections">
      {available.length > 0 && (
        <details className="n-access" open={!!term || undefined}>
          <summary>
            <Plug size={16} />
            <span className="n-fill">更多接入</span>
            <span className="n-count">{available.length}</span>
            <ChevronRight size={14} />
          </summary>
          {available.map((guide) => (
            <details className="n-entry n-guide" key={guide.id}>
              <summary>
                <ChevronRight size={13} />
                <span className="n-fill">{guide.name}</span>
                <span className="n-offline">未接入</span>
                {guide.experimental && <ExperimentalBadge />}
              </summary>
              <small>{guide.guide}</small>
              {guide.experimental && (
                <small id={`n-detect-${guide.id}`}>
                  只检查本机配置或客户端路径，不验证账号，也不调用模型。
                </small>
              )}
              <button
                type="button"
                className="n-btn"
                aria-label={`检测本机接入（${guide.name}）`}
                aria-describedby={guide.experimental ? `n-detect-${guide.id}` : undefined}
                aria-disabled={checks[guide.id] === null}
                onClick={() => inspect(guide.id)}
              >
                检测本机接入
              </button>
              <output aria-label={`${guide.name} 本机检测结果`} aria-live="polite" aria-atomic="true">
                {checks[guide.id] === null ? '正在检测…' : checks[guide.id]}
              </output>
            </details>
          ))}
        </details>
      )}
      <button type="button" className="n-manage" onClick={connections}>
        <Settings2 size={16} />
        管理接入
      </button>
    </div>
  )
}
