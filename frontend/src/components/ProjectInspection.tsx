import { useCallback } from 'react'
import { useOnChange } from '../useOnChange'
import { useEffect, useRef, useState } from 'react'
import { ask } from './interaction'
import { ScanSearch } from 'lucide-react'
import './ProjectRun.css'

const labels = {
  node: 'Node.js',
  python: 'Python',
  go: 'Go',
  rust: 'Rust',
  mixed: '混合工程',
  unknown: '未识别',
}
type Target = { id: 'node' | 'python' | 'go' | 'rust'; root: string }
const commands = {
  go: 'go build · go test',
  rust: 'cargo build · cargo test',
  python: 'pytest',
  node: 'node:test',
}
const manifests = {
  go: /^go\.mod$/,
  rust: /^Cargo\.toml$/,
  node: /^package\.json$/,
  python: /^(?:pyproject\.toml|requirements(?:[-.][\w-]+)?\.txt|setup\.(?:py|cfg))$/,
}
const source = {
  go: /^(?!.*_test\.go$).+\.go$/,
  rust: /^(?:[\w-]+\/)*src\/.+\.rs$/,
  node: /^(?!.*\.(?:test|spec)\.[cm]?js$).+\.[cm]?js$/,
  python: /\.py$/,
}
const key = (t: Target) => `${t.id}/${t.root}`
const readOnly =
  /(?:^|\/)(?:tests?|testdata|testing|__tests__|vendor|fixtures?|benches|examples|node_modules)(?:\/|$)/i
function projectChoices(report?: Inspection) {
  const targets = new Map<string, Target>()
  for (const c of report?.candidates ?? []) {
    for (const file of c.evidence) {
      const base = file.slice(file.lastIndexOf('/') + 1)
      if (c.kind !== 'manifest' || !manifests[c.id].test(base)) continue
      const target = { id: c.id, root: file === base ? '.' : file.slice(0, file.lastIndexOf('/')) }
      if (readOnly.test(target.root)) continue
      targets.set(key(target), target)
    }
  }
  return [...targets.values()]
}

export function targetProblem(targets: Target[], scope: string[]) {
  if (!targets.length) return ''
  if (
    (targets.length > 1 || ['python', 'node'].includes(targets[0].id)) &&
    new Set(targets.map((t) => t.id)).size < 2
  )
    return '联合验收请勾选至少两种语言。单独验收 Node.js 或 Python 时请使用原有模式。'
  const seen = new Set<string>()
  for (const raw of scope) {
    const file = raw.replaceAll('\\', '/')
    const matches = targets.filter((t) => {
      const rel = t.root === '.' ? file : file.startsWith(`${t.root}/`) ? file.slice(t.root.length + 1) : ''
      return (
        source[t.id].test(rel) &&
        !readOnly.test(rel) &&
        !/(?:^|\/)\./.test(rel) &&
        !(t.id === 'go' && /(?:^|\/)_/.test(rel)) &&
        !(
          t.id === 'python' &&
          /(?:^|\/)(?:test_[^/]*|[^/]*_test|test|conftest|setup|sitecustomize|usercustomize)\.py$/i.test(rel)
        ) &&
        !(t.id === 'rust' && /\/(?:build|tests?|.*_tests?)\.rs$/i.test(rel))
      )
    })
    if (matches.length !== 1) return `请核对「${file}」，每个业务文件应只属于一个选中的工程，测试文件只读。`
    seen.add(key(matches[0]))
  }
  const missing = targets.find((t) => !seen.has(key(t)))
  if (missing)
    return (
      '请在「限定文件范围」中填写 ' +
      labels[missing.id] +
      ' 的业务源码，例如 ' +
      (missing.root === '.' ? '' : `${missing.root}/`) +
      { go: 'main.go', rust: 'src/lib.rs', python: 'module.py', node: 'index.js' }[missing.id] +
      '。'
    )
  return ''
}
type Inspection = {
  type: keyof typeof labels
  partial: boolean
  pythonConfigured: boolean
  pytestConfigured?: boolean
  candidates: {
    id: 'node' | 'python' | 'go' | 'rust'
    kind: 'manifest' | 'source'
    evidence: string[]
    modes: unknown[]
    tools?: { name: string; located: boolean }[]
  }[]
}

type Preparation = {
  digest: string
  file: string
  prepared: boolean
  engine: string
  online: boolean
  source: string
  packages: string[]
  reused?: boolean
}
function PythonPreparation({ root }: { root: string }) {
  const [view, update] = useState<Preparation>()
  const [busy, lock] = useState(false)
  const [error, fail] = useState('')
  async function prepare(confirmed = false, online = false) {
    if (busy || !window.desktopAPI?.project) return
    if (
      confirmed &&
      (!view ||
        !(await ask(
          (online ? `允许从 ${view.source} 下载已锁定的二进制包，并` : '在离线环境中') +
            '安装项目测试依赖？安装和检查可能执行依赖包代码，请核对来源和包名。'
        )))
    )
      return
    lock(true)
    fail('')
    try {
      const next = (await window.desktopAPI.project({
        action: 'preparePython',
        root,
        body: { digest: view?.digest, confirmed, online },
      })) as Preparation
      update(next)
    } catch (e) {
      fail((e as Error).message.replace(/^.*?Error: /, ''))
    } finally {
      lock(false)
    }
  }
  return (
    <details>
      <summary>单独准备 Python 依赖</summary>
      <p>
        需要 uv.lock 或 poetry.lock 逐项锁定 pytest 与测试依赖。仅接收带 SHA-256 的
        wheel，不运行源码构建。项目验收仍需另行批准。
      </p>
      <button type="button" disabled={busy} onClick={() => prepare()}>
        检查锁文件和来源
      </button>
      {view && (
        <>
          <p>
            {view.file} · {view.engine} · {view.source} · {view.digest.slice(0, 12)}
          </p>
          <p style={{ overflowWrap: 'anywhere' }}>{view.packages.join('、')}</p>
          <small>在独立环境安装并导入 pytest 以检查依赖。项目自带测试只在正式验收时运行。</small>
          <button type="button" disabled={busy} onClick={() => prepare(true)}>
            {view.prepared ? '验证并复用缓存' : '离线准备'}
          </button>
          {view.online && !view.prepared && (
            <button type="button" disabled={busy} onClick={() => prepare(true, true)}>
              授权在线补齐并准备
            </button>
          )}
          {view.prepared && (
            <small aria-live="polite" aria-atomic="true">
              {view.reused
                ? '已复用校验通过的缓存'
                : view.reused === false
                  ? '已准备，验收使用独立副本'
                  : '已找到匹配缓存'}
            </small>
          )}
        </>
      )}
      {busy && (
        <small aria-live="polite" aria-atomic="true">
          正在核对依赖…
        </small>
      )}
      {error && <p role="alert">{error}</p>}
    </details>
  )
}

export function useProjectInspection(active: boolean, workspace: string, native: boolean, live: boolean) {
  const bridge = window.desktopAPI?.project
  const root = workspace.trim()
  const [report, setReport] = useState<Inspection>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [selection, choose] = useState('')
  const [projectTests, setProjectTests] = useState(false)
  const [checked, setChecked] = useState<Target[]>([])
  const rev = useRef(0)
  useOnChange(
    [root, active],
    useCallback(() => {
      rev.current++
      setReport(undefined)
      setBusy(false)
      setError('')
      choose('')
      setChecked([])
      return () => {
        rev.current++
      }
    }, [])
  )
  useEffect(() => {
    if (!native || live) {
      choose('')
      setChecked([])
    }
  }, [native, live])

  async function inspect() {
    if (!bridge || !root) return
    const id = ++rev.current
    setBusy(true)
    setError('')
    try {
      const scan = (await bridge({ action: 'inspect', root })) as Inspection
      if (id === rev.current) setReport(scan)
    } catch {
      if (id === rev.current) setError('无法识别工程，请检查目录是否可访问后重试。')
    } finally {
      if (id === rev.current) setBusy(false)
    }
  }
  const python = active && native && !live && !!root && selection === root
  const pytest = python && projectTests
  const targets = active && native && !live && root ? checked : []
  const options = projectChoices(report)
  const joint = new Set(options.map((t) => t.id)).size > 1
  const stale = targets.filter((t) => !options.some((o) => key(t) === key(o)))
  const adapter = targets.length > 1 ? 'mixed' : targets[0]?.id
  const pending =
    (python && (busy || !!error || !report?.pythonConfigured || (pytest && !report.pytestConfigured))) ||
    (!!targets.length && (busy || !!error || !!stale.length))
  function toggle(t: Target, enabled: boolean) {
    choose('')
    setChecked((prev) => (enabled ? [...prev, t] : prev.filter((o) => key(o) !== key(t))))
  }
  const renderCoreOption = () => {
    if (!report) return null
    return (
      <>
        {report.candidates.map((c) => (
          <small key={c.id}>
            {labels[c.id]} · {c.evidence.slice(0, 3).join('、')}
            {c.evidence.length > 3 ? ' 等' : ''}
            {!c.modes.length ? ' · 暂仅支持识别' : ''}
            {c.tools?.map((tool) => (
              <span key={tool.name}>
                {' '}
                · {tool.name} {tool.located ? '已定位' : '未定位'}
              </span>
            ))}
          </small>
        ))}
        {report.partial && <small>扫描范围有限，选择子目录可获得更完整的结果。</small>}
        {report.type === 'mixed' && <small>可单独验收一个工程，或在原生工作区勾选多个工程联合验收。</small>}
        {report.type === 'unknown' && <small>没有找到支持的工程标记。可按计划文件使用默认验收。</small>}
        {(report.pythonConfigured || python) && native && !live && (
          <label className="core-option">
            <input
              type="checkbox"
              checked={python && !pytest}
              onChange={(e) => {
                setChecked([])
                setProjectTests(false)
                choose(e.target.checked ? root : '')
              }}
            />
            Python 函数验收
          </label>
        )}
        {report.pythonConfigured && native && !live && (
          <>
            <label className="core-option">
              <input
                type="checkbox"
                checked={pytest}
                disabled={!report.pytestConfigured}
                onChange={(e) => {
                  setChecked([])
                  setProjectTests(true)
                  choose(e.target.checked ? root : '')
                }}
              />
              pytest 工程验收
            </label>
            {!report.pytestConfigured && (
              <small>使用 pytest 需设置 NEKO_PYTHON_WHEELS，指向项目外的可信 wheel 目录后重启。</small>
            )}
          </>
        )}
        {pytest && <PythonPreparation root={root} key={root} />}
        {pytest && (
          <small>
            仅选择业务 .py
            文件。批准后在独立虚拟环境离线安装依赖，运行项目自带测试。测试代码拥有本机用户权限，请只选择可信项目。
          </small>
        )}
        {python && !pytest && (
          <small>
            请在下方限定 .py 交付文件。确认计划后，本机解释器将在临时副本中运行代码。仅用于可信项目。
          </small>
        )}
        {native &&
          !live &&
          (joint || options.some((t) => t.id === 'go' || t.id === 'rust') || !!stale.length) && (
            <fieldset className="nr-targets" aria-label="项目自带测试">
              <strong>{joint ? '项目自带测试 · 可联合验收' : '项目自带测试'}</strong>
              {[...options, ...stale].map((t) => {
                const active = targets.some((o) => key(o) === key(t))
                const missing = stale.includes(t)
                return (
                  <label key={key(t)} data-checked={active}>
                    <input
                      type="checkbox"
                      disabled={
                        !active && (targets.length >= 8 || (t.id === 'python' && !report.pytestConfigured))
                      }
                      checked={active}
                      onChange={(e) => toggle(t, e.target.checked)}
                    />
                    <span>
                      {labels[t.id]} 工程验收 · {t.root === '.' ? '根目录' : t.root}
                      <small>
                        {missing
                          ? '目录已失效，请取消勾选'
                          : commands[t.id] + (['python', 'node'].includes(t.id) ? ' · 仅联合验收' : '')}
                      </small>
                    </span>
                  </label>
                )
              })}
              {!!targets.length && (
                <small aria-live="polite" aria-atomic="true">
                  已选 {targets.length}{' '}
                  个工程。仅填写业务源码，测试与配置只读。批准后逐项离线构建和测试，全部通过方可写回。构建脚本和测试以当前用户权限运行，仅授权可信项目。
                </small>
              )}
            </fieldset>
          )}
        {report.candidates.some((c) => c.id === 'go' || c.id === 'rust') && (!native || live) && (
          <small>{live ? '关闭真实项目验收' : '启用原生工作区'}后可选择 Go 或 Rust 工程。</small>
        )}
        {report.candidates
          .filter((c) => ['go', 'rust'].includes(c.id) && !options.some((t) => t.id === c.id))
          .map((c) => (
            <small key={c.id}>请选择包含 {c.id === 'go' ? 'go.mod' : 'Cargo.toml'} 的工程目录。</small>
          ))}
        {report.candidates.some((c) => c.id === 'python') && !python && (
          <small>
            {!report.pythonConfigured
              ? '宿主未配置 Python 解释器。请设置 NEKO_PYTHON_EXECUTABLE 后重启。'
              : live
                ? '关闭真实项目验收后可选择 Python。'
                : !native
                  ? '启用原生工作区后可选择 Python 函数验收。'
                  : '执行 Python 需要单独勾选。'}
          </small>
        )}
      </>
    )
  }
  const panel = active && bridge && (
    <section className="nr-setup" aria-label="工程类型">
      <div className="nr-row">
        <strong aria-live="polite">{report ? `识别结果 · ${labels[report.type]}` : '工程类型'}</strong>
        <button type="button" disabled={busy || !root} onClick={inspect}>
          <ScanSearch size={14} />
          {busy ? '识别中…' : report ? '重新识别' : '识别工程'}
        </button>
      </div>
      {!report && (
        <small>{root ? '仅检查目录和文件名，不运行脚本。' : '选择本地工作区后可以识别工程。'}</small>
      )}
      {error && <small role="alert">{error}</small>}
      {report && renderCoreOption()}
    </section>
  )
  return { panel, python, pytest, targets, adapter, pending }
}
