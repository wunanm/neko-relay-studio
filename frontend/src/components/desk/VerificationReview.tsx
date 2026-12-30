import { Button } from '../../shared/Button'
import { StatusBadge } from '../../shared/StatusBadge'
import type { DeskModel } from './useDesk'

export function VerificationReview({ model }: { model: DeskModel }) {
  const { test, types, checked, choose } = model.verification
  const desktop = !!globalThis.window?.desktopAPI?.project
  const disabled = model.busy || !model.online || !desktop
  if (!test && !types) return <TypePreview model={model} />
  const modules = test?.modules ?? []
  const files = test ? [test, ...modules] : []
  function permission(item: Parameters<typeof choose>[0], label: string) {
    return (
      <label className="core-option">
        <input
          type="checkbox"
          disabled={disabled}
          checked={checked(item)}
          onChange={(e) => choose(item, e.target.checked)}
        />
        {label}
      </label>
    )
  }
  return (
    <section className="core-file-ops scope-risk" aria-label="本次验证范围">
      <strong>本次验证范围</strong>
      <p>仅限这份计划，不扩大写入范围。文件变动后须重新确认。</p>
      {types && (
        <details>
          <summary>本机只读检查 · 跨目录读取原始快照中的静态依赖</summary>
          <p>
            新单测只补同名实现及其依赖。最多 384 个文件、4 MiB、24 层，受信声明另计。不读取敏感文件或项目的
            node_modules。
          </p>
        </details>
      )}
      {test && (
        <>
          <p>
            在隔离副本中运行候选代码和测试 <code dir="ltr">{test.path}</code>。只读参考也可能执行初始化代码。
          </p>
          {!!modules.length && (
            <>
              <p>另需执行 {modules.length} 份本地模块，请逐项核对。</p>
              <ul>
                {modules.map(({ path }) => (
                  <li key={path}>
                    <code dir="ltr">{path}</code>
                  </li>
                ))}
              </ul>
            </>
          )}
          <details>
            <summary>核对文件校验和（SHA-256）</summary>
            {files.map(({ path, hash }) => (
              <p key={path}>
                <code dir="ltr">{path}</code>
                <br />
                <code dir="ltr">{hash}</code>
              </p>
            ))}
          </details>
        </>
      )}
      {types && permission('types', '允许本机只读类型检查，不执行、不发给模型')}
      {test && permission('test', '我信任并允许执行上述测试')}
      {!!modules.length && permission('modules', '允许执行清单中的本地模块及初始化代码')}
      {!desktop && <p>请在桌面端核对并授权。</p>}
    </section>
  )
}

const results = { passed: '通过', partial: '局部检查', failed: '检查失败', unavailable: '不可用' }

export function TypePreview({ model }: { model: DeskModel }) {
  const preview = model.typePreview
  if (!preview) return null
  const { receipt, pending, error } = preview
  return (
    <details className="core-file-ops">
      <summary>类型检查范围有限 · 补查当前草稿</summary>
      <p>仅本次从原始快照读取静态依赖，最多 384 个文件、4 MiB。不执行代码、不发给模型、不修改首测记录。</p>
      <Button busy={pending} disabled={!model.online} onClick={preview.check}>
        {pending ? '正在补查…' : '本机只读补查类型'}
      </Button>
      {error && <p role="alert">{error}</p>}
      <div role="status" aria-live="polite">
        {receipt && (
          <>
            <p>
              <StatusBadge
                status={receipt.status}
                attention={receipt.status === 'partial' || receipt.status === 'unavailable'}
                label={`本次补查 · ${results[receipt.status]}`}
              />{' '}
              {receipt.status === 'partial' && receipt.detail === '项目静态依赖超过检查上限。'
                ? '已检查范围内未发现类型错误。静态依赖超过上限，未覆盖全部文件。'
                : receipt.detail}
            </p>
            <p>仅对应本次草稿，未检查磁盘上的其他改动。离开本次审阅后不保留结果。</p>
            <details>
              <summary>核对文件和版本</summary>
              <p>{receipt.checkedAt}</p>
              <ul>
                {receipt.files.map((file) => (
                  <li key={file}>
                    <code dir="ltr">{file}</code>
                  </li>
                ))}
              </ul>
              <p>
                草稿 <code dir="ltr">{receipt.subjectHash}</code>
              </p>
              <p>
                原始快照 <code dir="ltr">{receipt.baselineHash}</code>
              </p>
            </details>
          </>
        )}
      </div>
    </details>
  )
}
