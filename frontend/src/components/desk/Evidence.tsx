import { ensureValue, keyedRows } from '../../viewValues'
import { useState } from 'react'
import { coreLabel as label, type Task, type GeneratedCase } from '../../services/core'

export function FilePreview({
  files,
  original,
  paths = Object.keys(files),
}: {
  files: Record<string, string | null>
  original?: Record<string, string>
  paths?: string[]
}) {
  const [visible, show] = useState('')
  const rows = paths.map((file) => {
    const content = files[file],
      before = original?.[file]
    const kind = content === null ? '删除' : before == null ? '新建' : before === content ? '未改动' : '修改'
    return { file, before, content, kind }
  })
  return (
    <div className="core-previews">
      {rows.length > 4 && (
        <p>
          {['新建', '修改', '删除', '未改动']
            .map((kind) => `${kind} ${rows.filter((row) => row.kind === kind).length}`)
            .join(' · ')}
        </p>
      )}
      {rows.map(({ file, content, before, kind }) => (
        <details
          key={file}
          open={visible === file}
          onToggle={(event) => {
            if (event.currentTarget.open) show(file)
            else show((current) => (current === file ? '' : current))
          }}
        >
          <summary>
            {file} · {kind}
          </summary>
          {visible === file && (
            <>
              {before != null && before !== content && (
                <details>
                  <summary>查看原文件</summary>
                  <pre>{before}</pre>
                </details>
              )}
              {content !== null && <pre>{content}</pre>}
            </>
          )}
        </details>
      ))}
    </div>
  )
}
const pageActions: Record<string, string> = {
  click: '点击',
  fill: '填写',
  press: '按键',
  visible: '可见',
  hidden: '隐藏',
  text: '包含文字',
  checked: '勾选状态',
  value: '值',
  count: '数量',
  background: '背景色',
  color: '文字颜色',
  noOverlap: '不重叠',
}
function example(c: GeneratedCase) {
  if (c.kind === 'browser') {
    const steps = [...c.input, ...(c.expected as unknown[])] as [string, string, unknown][]
    return [
      `打开 ${c.file}`,
      ...steps.map(([kind, target, value]) =>
        [pageActions[kind], target, value == null ? '' : JSON.stringify(value)].join(' ').trim()
      ),
    ].join(' → ')
  }
  if (c.kind === 'call' || c.kind === 'throws') {
    const [fn, ...args] = c.input
    return (
      String(fn) +
      '(' +
      args.map((a) => JSON.stringify(a)).join(', ') +
      ') → ' +
      (c.kind === 'throws' ? `抛出 ${c.expected}` : JSON.stringify(c.expected))
    )
  }
  if (c.kind === 'json') return `${c.input.join('.') || '整个文件'} → ${JSON.stringify(c.expected)}`
  return (c.kind === 'contains' ? '应包含 ' : '不应包含 ') + JSON.stringify(c.expected)
}

export function TestCases({ state }: { state: Task['orchestration'] }) {
  const suite = state.project?.suite
  const criteria = state.planning?.acceptance
  if (!criteria) return null
  const results = new Map(state.testResult?.cases?.map((c) => [c.id, c.status]))
  const passed = suite?.cases.filter((c) => results.get(c.id) === 'passed').length
  return (
    <section className="core-criteria">
      <h3>
        {suite ? '生成的验收用例' : '交付核对项'}
        {suite && (
          <small>
            {results.size ? `通过 ${passed} / ${suite.cases.length} 项` : `${suite.cases.length} 项测试`}
          </small>
        )}
      </h3>
      <ol>
        {keyedRows(criteria).map(({ item, rowKey }, i) => {
          const cases = suite?.cases.filter((c) => c.criterion === i + 1) ?? []
          return (
            <li key={rowKey}>
              {item}
              {suite && !cases.length && <small> · 需人工核对</small>}
              {cases.map((c) => (
                <div key={c.id} className="core-case">
                  <span>
                    {c.title}
                    <small> · {c.file}</small>
                  </span>
                  <small data-result={results.get(c.id)}>
                    {results.has(c.id)
                      ? label(ensureValue(results.get(c.id), 'results.get(c.id'))
                      : state.repairs?.length
                        ? '待复测'
                        : '待测试'}
                  </small>
                  <code>{example(c)}</code>
                </div>
              ))}
            </li>
          )
        })}
      </ol>
      {suite && (
        <>
          {!suite.complete && (
            <p>
              {state.testResult?.coveragePending?.length
                ? `未在双端验证加载，需人工确认 · ${state.testResult.coveragePending.join('、')}`
                : state.policy.automation?.autoDeliver && suite.companions
                  ? '自动写入还需桌面和手机实测加载全部配套资源，且视觉复核通过。'
                  : '部分内容需要人工核对。测试通过后仍需确认交付。'}
            </p>
          )}
          {suite.source && (
            <details>
              <summary>
                {state.planning?.discovery
                  ? '查看隔离验收用例'
                  : state.project?.python
                    ? '查看 Python 函数用例数据'
                    : '查看生成的 Node 测试代码'}
              </summary>
              <pre>{state.planning?.discovery ? JSON.stringify(suite.cases, null, 2) : suite.source}</pre>
            </details>
          )}
        </>
      )}
      {state.project && state.planning?.generateTests && !suite && (
        <p>这份计划没有可自动运行的用例，请在交付前逐项核对。</p>
      )}
    </section>
  )
}
