import { ensureValue, keyedRows } from '../viewValues'
import { nativePermissions } from './nativePermissions'
import ProjectReport from './ProjectReport'
import { createContext, useContext } from 'react'
import { Boxes, CheckCircle2, CircleAlert, Hammer } from 'lucide-react'
import { nameOf, stepTitle, toolTitle, type Task } from '../services/core'
import './EngineeringReport.css'

type State = Task['orchestration']
const Current = createContext<State | null>(null)

const operations: Record<string, string> = {
  workspace: '准备副本',
  start: '创建会话',
  resume: '续接会话',
  list: '浏览目录',
  read: '读取',
  search: '搜索',
  edit: '编辑',
  command: '运行命令',
  test: '运行测试',
  build: '试构建',
  mcp: '调用 MCP',
  checkpoint: '保存检查点',
}

function NativeActivity({ state }: { state: State }) {
  const writers =
    state.plan?.nodes.flatMap((node) => {
      const id = state.handoffs?.[node.id]?.to ?? state.assignments?.[node.id] ?? node.selection?.pinned
      return id && node.writeScope.length ? [id] : []
    }) ?? []
  const meters = new Map(
    state.invocations
      .filter((c) => c.integrationBudget)
      .map((c) => [c.nodeId, ensureValue(c.integrationBudget, 'c.integrationBudget')])
  )
  const labels = {
    normal: '',
    unknown: '用量未完整回报',
    warning: '已达预算的 80%',
    exhausted: '已达预算，暂停后续集成调用',
    high: '累计用量偏高',
  }
  const events = state.invocations
    .flatMap((c) =>
      (c.activity ?? []).map((e) => ({ ...e, member: c.displayName || c.agentId, node: c.nodeId }))
    )
    .sort((a, b) => a.at.localeCompare(b.at))
    .slice(-10)
  return (
    <section aria-label="原生工程活动">
      <strong>原生工作区</strong>
      {state.status === 'awaiting_approval' && (
        <p>
          确认后成员可读写项目副本。
          {nativePermissions(writers, state.acpFileMembers ?? [], {
            projectTests: !!state.project?.projectTests,
            pytest: !!state.project?.pytest,
            python: !!state.project?.python,
          })}
          相关内容可能发送给模型。请先移除敏感资料，仅授权可信项目。交付时仍需确认。
        </p>
      )}
      {state.planning?.mcp && (
        <details open={state.status === 'awaiting_approval'}>
          <summary>
            大肥鱼 · MCP{' '}
            {state.planning.mcp.queries ? `只读查询 × ${state.planning.mcp.queries.length}` : '单次授权'} ·{' '}
            {state.planning.mcp.name} / {state.planning.mcp.tool}
          </summary>
          <p>仅允许以下固定参数，工具结果会发给模型。请确认服务可信，参数不含凭据。</p>
          {state.planning.mcp.until && (
            <p>
              有效至 {new Date(state.planning.mcp.until).toLocaleString()}
              。每组查询仅调用一次，计入任务总预算。
            </p>
          )}
          <pre>{JSON.stringify(state.planning.mcp.queries ?? state.planning.mcp.args, null, 2)}</pre>
          <small>清单 SHA-256 {state.planning.mcp.hash}</small>
        </details>
      )}
      {Array.from(meters, ([id, m]) => (
        <p key={id} aria-live="polite" aria-atomic="true">
          {stepTitle(id)} · 集成累计 {m.used.toLocaleString()}
          {m.limit ? ` / ${m.limit.toLocaleString()}` : ''} Token
          {labels[m.status] && <strong> · {labels[m.status]}</strong>}
        </p>
      ))}
      <ol role="log" aria-live="polite">
        {keyedRows(events).map(({ item: e, rowKey }) => (
          <li key={rowKey}>
            <span>
              {new Date(e.at).toLocaleTimeString()} · {e.member} / {stepTitle(e.node)}
            </span>
            <div>
              {operations[e.kind] ?? e.kind} {e.file}
              {e.count != null && ` · ${e.count} 个变更`}
            </div>
            <b data-result={e.status}>
              {e.status === 'running' ? '进行中' : e.status === 'failed' ? '失败' : '完成'}
            </b>
          </li>
        ))}
      </ol>
    </section>
  )
}

const titles = { go: 'Go 工程验收', rust: 'Rust 工程验收', mixed: '联合验收' }
const names = { go: 'Go', rust: 'Rust', node: 'Node.js', python: 'Python' }
function ProjectTargets({ state: s }: { state: State }) {
  const tests = s.project?.projectTests
  if (!tests) return null
  return (
    <section aria-label="各工程验收结果">
      {s.status === 'awaiting_approval' && (
        <p>
          批准后，每个工程都在独立副本中验收同一份候选。测试和构建脚本拥有本机用户权限。每个工程均须有实际通过的用例。
        </p>
      )}
      <ol className="ne-targets">
        {tests.targets.map((t, i) => {
          const build = s.buildResult?.targets?.[i],
            result = s.testResult?.targets?.[i]
          const status = result?.status ?? build?.status
          const resolveStage = () => {
            return build
              ? build.status === 'passed'
                ? '已构建 · 未测试'
                : build.status === 'not_run'
                  ? '未完成'
                  : '构建未通过'
              : s.status === 'awaiting_approval'
                ? '待授权'
                : s.status === 'testing'
                  ? '验收中'
                  : '尚未执行'
          }
          const stage = result
            ? result.status === 'passed'
              ? '测试通过'
              : result.status === 'not_run'
                ? '测试中断'
                : '测试未通过'
            : resolveStage()
          const renderLiTRoot = () => {
            return (
              <li key={`${t.id}/${t.root}`}>
                <div>
                  <strong>
                    {names[t.id]} {t.version}
                  </strong>{' '}
                  · {t.root === '.' ? '根目录' : t.root}
                  {t.cargo && <span> · Cargo {t.cargo}</span>}
                  {t.vendor && <span> · vendor</span>}
                  <small>{t.files.join('、')}</small>
                  {result?.discovered != null && (
                    <small>
                      发现 {result.discovered} 项 · 通过 {result.passed ?? 0} · 失败 {result.failures ?? 0} ·
                      跳过 {(result.skipped ?? 0) - (result.xfailed ?? 0)}
                      {!!result.xfailed && <> · 预期失败 {result.xfailed}</>}
                    </small>
                  )}
                  {!!t.tests?.length && (
                    <details>
                      <summary>只读测试文件 · {t.tests.length}</summary>
                      <pre>{t.tests.join('\n')}</pre>
                    </details>
                  )}
                </div>
                <b data-result={status}>{stage}</b>
              </li>
            )
          }
          return renderLiTRoot()
        })}
      </ol>
    </section>
  )
}

function BuildRecord() {
  const s = useContext(Current)
  if (!s) return null
  const build = s.buildResult
  const live = !!s.project?.live
  const python = !!s.project?.python
  const pytest = s.project?.pytest
  const projectTests = s.project?.projectTests
  const status = live
    ? s.projectRun?.status
    : projectTests
      ? (s.testResult?.status ?? build?.status)
      : build?.status
  const passed = status === 'passed'
  const tools = s.invocations.filter((c) => c.tool)
  const nodes = s.plan?.nodes ?? []
  const finished = nodes.filter((node) => s.nodeStates[node.id]?.status === 'succeeded').length
  const drafts = Object.entries(s.workspaces ?? {})
  const failures = s.repairs?.filter((r) => r.reason === 'build') ?? []
  const describeBuild = () => {
    return build
      ? passed
        ? '构建通过'
        : '构建未通过'
      : s.status === 'testing'
        ? '构建与验收中'
        : s.status === 'awaiting_approval'
          ? '等待确认'
          : '待集成'
  }
  const describeTestRun = () => {
    return s.status === 'awaiting_approval'
      ? '待授权'
      : s.status === 'testing'
        ? '项目验收中'
        : passed
          ? '项目验收通过'
          : status === 'failed'
            ? '验收未通过'
            : status === 'not_run'
              ? '验收中断'
              : '等待验收'
  }
  const stage = live || projectTests ? describeTestRun() : describeBuild()
  const Icon = passed ? CheckCircle2 : status === 'failed' ? CircleAlert : Hammer
  const renderBuildOutputs = () => {
    if (!build) return null
    return (
      <details>
        <summary>
          {projectTests
            ? `已构建源码 · ${build.outputs?.length} 个文件`
            : python
              ? `Python 编译 · ${build.outputs?.length} 个源文件`
              : `${build.compiler} · ${build.modules} 个模块 · ${build.outputs?.length} 个构建产物`}
        </summary>
        <p>
          {python || projectTests
            ? '列出通过编译的候选源文件及其 SHA-256。'
            : '产物在内存中生成，交付时只写入计划内的源文件。'}
        </p>
        {build.outputs?.map((output) => (
          <div key={output.name} className="ne-artifact">
            <strong>
              {output.name} · {output.bytes.toLocaleString()} B
            </strong>
            <code>SHA-256 {output.sha256}</code>
          </div>
        ))}
      </details>
    )
  }
  const renderPythonTests = () => {
    if (!pytest) return null
    return (
      <>
        <p>
          Python {pytest.version} · 独立虚拟环境 · {pytest.wheels.length} 个离线依赖
        </p>
        {s.status === 'awaiting_approval' && (
          <p>
            即将安装已核对的 wheel，并在副本内执行项目自带的 pytest
            测试及配置。代码使用当前用户权限，请只批准可信项目。
          </p>
        )}
        <details>
          <summary>查看依赖和版本</summary>
          {pytest.wheels.map((w) => (
            <p key={w.name}>{w.name}</p>
          ))}
        </details>
        {s.testResult?.discovered != null && (
          <p>
            发现 {s.testResult.discovered} 项 · 通过 {s.testResult.passed ?? 0} · 失败{' '}
            {s.testResult.failures ?? 0} · 跳过 {(s.testResult.skipped ?? 0) - (s.testResult.xfailed ?? 0)}
            {!!s.testResult.xfailed && <> · 预期失败 {s.testResult.xfailed}</>}
          </p>
        )}
      </>
    )
  }
  const renderHeaderBoxesSize = () => {
    return (
      <header>
        <Boxes size={16} />
        <strong>
          {projectTests
            ? titles[projectTests.id]
            : live
              ? '真实项目验收'
              : pytest
                ? 'pytest 工程验收'
                : python
                  ? 'Python 函数验收'
                  : '自主工程'}
        </strong>
        <span>
          {finished} / {nodes.length} 步
        </span>
        <b data-result={status}>
          <Icon size={14} />
          {stage}
        </b>
      </header>
    )
  }
  return (
    <section className="ne-build" aria-label="工程执行记录">
      {renderHeaderBoxesSize()}
      {projectTests && <ProjectTargets state={s} />}
      {pytest && renderPythonTests()}
      {python && !pytest && s.status === 'awaiting_approval' && (
        <p>
          将用宿主 Python 解释器在临时副本中编译并调用计划内的函数。代码以当前用户权限运行，请只批准可信项目。
        </p>
      )}
      {live && <ProjectReport state={s} />}
      {s.planning?.native && <NativeActivity state={s} />}
      {s.repairs?.map((r) =>
        r.reused?.length ? (
          <p key={r.round}>
            第 {r.round} 轮仅调整样式，沿用 {r.reused.map((id) => stepTitle(id)).join('、')}{' '}
            的脚本，重新构建和验收。
          </p>
        ) : null
      )}
      {!live && !s.planning?.native && s.status === 'awaiting_approval' && (
        <p>
          每步只改自己的草稿，依赖步骤完成后共享结果。可在获批快照中搜索、读取、修改和试构建。集成时用 esbuild
          检查本地依赖，第三方包保留为外部引用。
        </p>
      )}
      {drafts.map(([id, draft]) => (
        <details key={id}>
          <summary>
            {stepTitle(id)} · 已保存 {draft.turns} 次工具结果{' '}
            {Object.keys(draft.files).length > 0 && `· ${Object.keys(draft.files).length} 份草稿`}
          </summary>
          {Object.entries(draft.files).map(([file, text]) => (
            <details key={file}>
              <summary>{file}</summary>
              <pre>{text}</pre>
            </details>
          ))}
        </details>
      ))}
      {!!tools.length && (
        <details>
          <summary>
            {tools.length} 次工具操作 · {toolTitle(ensureValue(tools.at(-1)?.tool, '工具记录'))}
          </summary>
          <ol>
            {tools.map((c) => (
              <li key={c.id}>
                <span>
                  {nameOf(c.agentId)} · {stepTitle(c.nodeId)}
                </span>
                <div>
                  {toolTitle(ensureValue(c.tool, 'c.tool'))}
                  {c.tool?.detail && <pre>{c.tool.detail}</pre>}
                </div>
              </li>
            ))}
          </ol>
        </details>
      )}
      {failures.map((r) => (
        <details key={r.round}>
          <summary>
            第 {r.round} 轮构建返工 · {r.nodeIds.map(stepTitle).join('、')}
          </summary>
          <pre>{r.feedback}</pre>
        </details>
      ))}
      {build?.failure && <pre>{build.failure.summary}</pre>}
      {build?.detail && <p>{build.detail}</p>}
      {build?.status === 'passed' && renderBuildOutputs()}
      {!!build?.external?.length && <p>未打包的外部依赖 · {build.external.join('、')}</p>}
      {keyedRows(build?.warnings ?? [])?.map(({ item: w, rowKey }) => (
        <p key={rowKey}>{w}</p>
      ))}
    </section>
  )
}

export function EngineeringReport({ state }: { state: State }) {
  return (
    <Current.Provider value={state}>
      <BuildRecord />
    </Current.Provider>
  )
}
