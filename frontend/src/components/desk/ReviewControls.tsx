import { Button } from '../../shared/Button'
import { focusOnOpen } from '../../viewValues'

import type { DeskModel } from './useDesk'
export function RevisionEditor({ model }: { model: DeskModel }) {
  const {
    online,
    current,
    state,
    change,
    setChange,
    localOnly,
    setLocalOnly,
    editing,
    setEditing,
    busy,
    act,
    canNarrow,
    rerun,
    nextCap,
  } = model
  if (!state || !current) return null
  return (
    editing === current.updatedAt && (
      <div className="revision-form">
        <label>
          修改意见 · 保留原稿 v{state.planVersion}
          <textarea
            ref={focusOnOpen}
            value={change}
            maxLength={4000}
            rows={3}
            onChange={(e) => setChange(e.target.value)}
            placeholder="告诉原成员要改哪里，哪些内容需要保留"
          />
        </label>
        {canNarrow && (
          <label>
            <input type="checkbox" checked={localOnly} onChange={(e) => setLocalOnly(e.target.checked)} />{' '}
            只改最终文本，沿用上游结果
          </label>
        )}
        <p>
          重跑 {rerun.length} 步 · {rerun.map((n) => n.goal).join('、')}
        </p>
        <p>
          调用上限 {state.policy.budgets.maxCalls} → {nextCap}{' '}
          次，保留费用上限。确认新计划后才会重新调用并计费。
        </p>
        <Button variant="ghost" type="button" disabled={busy} onClick={() => setEditing('')}>
          取消修改
        </Button>
        <Button
          variant="primary"
          busy={busy}
          type="button"
          disabled={busy || !online || !change.trim()}
          onClick={() =>
            act('amend', {
              scope: localOnly && canNarrow ? 'final' : 'all',
              subjectHash: state.subjectHash,
              note: change.trim(),
              maxCalls: nextCap,
            })
          }
        >
          生成修订计划
        </Button>
      </div>
    )
  )
}
export function ExtraFiles({ model }: { model: DeskModel }) {
  const { current, status, project, approvalKey, setExtraReview, extraPaths, extras } = model
  if (!current) return null
  return (
    !current.writebackIssue &&
    !!extras.length &&
    ['awaiting_approval', 'awaiting_merge_approval'].includes(status) && (
      <div className="core-file-ops scope-risk">
        <strong>
          单独核对补充文件 · {extraPaths.length} / {extras.length}
        </strong>
        <p>这些内容随交付一并写入。主验收仍使用原条件，未执行补充测试或安装依赖。请留意新增脚本。</p>
        {extras.map((file) => (
          <details key={file.path}>
            <summary>
              {file.kind === 'dependency' ? '依赖或锁文件' : file.kind === 'test' ? '补充测试' : '其他文件'} ·{' '}
              <code>{file.path}</code>
            </summary>
            {project?.source?.[file.path] !== undefined && (
              <>
                <strong>原内容</strong>
                <pre>{project.source[file.path]}</pre>
              </>
            )}
            <strong>待交付</strong>
            <pre>{file.value}</pre>
            <label className="core-option">
              <input
                type="checkbox"
                checked={extraPaths.includes(file.path)}
                onChange={(e) =>
                  setExtraReview({
                    scope: approvalKey,
                    paths: e.currentTarget.checked
                      ? [...extraPaths, file.path]
                      : extraPaths.filter((f) => f !== file.path),
                  })
                }
              />
              已核对 {file.path}
            </label>
          </details>
        ))}
      </div>
    )
  )
}
