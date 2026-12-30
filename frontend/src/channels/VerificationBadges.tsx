import { coreLabel } from '../services/core'
import { StatusBadge } from '../shared/StatusBadge'
import { companionSummary, testCounts } from './companionSummary'
import type { Progress } from './executionGraph'

const tierNames = {
  L0: '单步直改',
  L1: '轻量分流',
  L2: '多步协作',
  V0: '文本校验',
  V1: '快速校验',
  V2: '完整验收',
}
const kinds: Record<string, string> = {
  vue: 'Vue 模板与脚本',
  yaml: 'YAML 语法',
  type: '定向类型检查',
  python: 'Python 编译',
  companion: '配套测试',
  syntax: '语法检查',
  text: '文本检查',
  targeted: '定向检查',
}
const result = {
  failed: '失败',
  passed: '通过',
  partial: '范围有限',
  unavailable: '不可用',
  skipped: '未全部运行',
}
type Checks = NonNullable<Progress['targeted']>
function outcome(group: Checks) {
  if (group.some((c) => c.status === 'failed' || (!c.status && !c.passed))) return 'failed'
  if (group.some((c) => c.status === 'unavailable')) return 'unavailable'
  if (group.some((c) => c.partial || c.status === 'partial')) return 'partial'
  if (group.some((c) => c.status === 'skipped' || c.skipped || c.todo)) return 'skipped'
  if (group.some((c) => !c.passed)) return 'failed'
  return 'passed'
}
type Summary = { id: string; label: string; status: string; info: string[] }
export function verification(info: Progress) {
  const { test, build, status, targeted = [] } = info
  const reports: Summary[] = []
  const done = status === 'completed' || status === 'awaiting_merge_approval'
  if (build)
    reports.push({
      id: 'build',
      label: (info.partialBuild ? '局部构建' : '构建') + coreLabel(build),
      status: info.partialBuild && build === 'passed' ? 'partial' : build,
      info: [info.partialBuild ? '既有依赖未展开' : `构建状态 · ${coreLabel(build)}`],
    })
  for (const kind of new Set(targeted.map((c) => c.kind))) {
    const group = targeted.filter((check) => check.kind === kind)
    if (
      kind === 'text' &&
      group.every(
        (c) =>
          c.passed &&
          targeted.some(
            (other) => other.file === c.file && other.kind !== 'text' && other.kind !== 'companion'
          )
      )
    )
      continue
    const state = outcome(group)
    const label = kinds[kind] ?? '定向检查'
    reports.push({
      id: `check-${kind}`,
      label: kind === 'companion' ? companionSummary(group) : `${label} · ${result[state]}`,
      status: state,
      info: group.map((c) =>
        [c.file, kind === 'companion' ? companionSummary([c]) : result[outcome([c])], c.detail]
          .filter(Boolean)
          .join(' · ')
      ),
    })
  }
  if (test) {
    const counts = testCounts(test)
    const summary =
      test.status === 'passed' && counts
        ? `测试 ${counts}`
        : [`测试${coreLabel(test.status)}`, counts].filter(Boolean).join(' · ')
    reports.push({
      id: 'test',
      label: summary,
      status: test.status === 'passed' && (test.skipped || test.todo) ? 'partial' : test.status,
      info: [counts || '没有返回逐项统计'],
    })
  } else if (status === 'testing' || status === 'verifying')
    reports.push({ id: 'pending', label: coreLabel(status), status, info: ['结果将在检查结束后更新。'] })
  else if (!reports.length && done)
    reports.push({
      id: 'none',
      label: '未运行适用检查',
      status: 'skipped',
      info: ['请在交付前核对验收范围。'],
    })
  if (
    done &&
    info.files.length &&
    !test &&
    !targeted.some((c) => c.kind === 'companion' && c.tests && c.tests > (c.skipped ?? 0) + (c.todo ?? 0))
  )
    reports.push({
      id: 'behavior',
      label: '未运行行为测试',
      status: 'skipped',
      info: ['静态检查无法验证实际运行效果。'],
    })
  return reports
}
export function VerificationBadges({ progress }: { progress: Progress }) {
  const tiers = [
    progress.decisionTier && tierNames[progress.decisionTier],
    progress.verificationTier && tierNames[progress.verificationTier],
  ].filter(Boolean)
  const reports = verification(progress)
  return (
    <>
      {!!tiers.length && <small className="n-exec-tier">{tiers.join(' · ')}</small>}
      {!!reports.length && (
        <section className="n-verification" aria-label="检查结果">
          {reports.map((r) => (
            <details key={r.id}>
              <summary>
                <StatusBadge
                  status={r.status}
                  attention={['partial', 'skipped', 'unavailable'].includes(r.status)}
                  label={r.label}
                />
              </summary>
              {[...new Set(r.info)].map((item) => (
                <p key={item}>{item}</p>
              ))}
            </details>
          ))}
        </section>
      )}
    </>
  )
}
