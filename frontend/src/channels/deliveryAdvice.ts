import type { ResponseOf } from '../../../packages/protocol/index.mts'

type Progress = ResponseOf<'executionProgress'>

type Count = { total?: number; passed?: number; skipped?: number; todo?: number }
function complete(row: Count) {
  return (
    Number.isSafeInteger(row.total) &&
    (row.total ?? 0) > 0 &&
    row.total === row.passed &&
    !row.skipped &&
    !row.todo
  )
}

// A projection for people, never an approval, a gate, or authority to retry.
export function deliveryAdvice(p: Progress): string {
  if (p.reason === 'EXTERNAL_OUTCOME_UNKNOWN') return '上次调用结果未知。先核对原请求回执，暂勿重复提交。'
  if (p.status === 'awaiting_approval') {
    if (p.reason === 'COMPANION_APPROVAL') return '请核对配套测试的范围和运行权限。'
    return '请核对本次计划、文件范围和预计用量。'
  }
  if (['blocked', 'needs_revision', 'failed'].includes(p.status)) {
    if (p.budgetReason === 'COST_LIMIT')
      return '剩余额度不足以预留下一次调用。先核对待结算用量，尝试缩小任务范围。'
    if (p.budgetReason === 'CALL_LIMIT') return '调用次数已用完。先核对已保存的改动，再决定是否续做。'
    if (p.reason === 'INVALID_TOOL_CALL') return '核对工具参数和可用操作，确认已有改动后再继续。'
    if (p.reason === 'REWORK_LIMIT') return '返工已到上限。对比修改前后的失败记录，定位仍未解决的问题。'
    return ''
  }
  if (!['awaiting_merge_approval', 'completed'].includes(p.status) || !p.files.length) return ''
  const checks = p.targeted ?? []
  if (
    p.build === 'failed' ||
    p.test?.status === 'failed' ||
    checks.some((c) => c.status === 'failed' || (!c.status && !c.passed && !c.partial))
  )
    return '存在失败记录。先定位失败项，再复测受影响的行为。'
  const warning =
    checks.find((c) => c.kind === 'text' && c.status === 'partial' && c.detail)?.detail?.slice(0, 180) ?? ''
  const typeHint = checks.some(
    (c) => c.kind === 'type' && c.status === 'partial' && c.detail?.startsWith('缺少依赖')
  )
    ? '可在桌面审阅页查看「补查当前草稿」。下次执行也可勾选「跨目录检查类型」，在本机核对读取范围。'
    : ''
  const testHint = checks.some(
    (c) => c.kind === 'companion' && c.status === 'skipped' && c.detail?.includes('同目录同名测试')
  )
    ? '同名测试未匹配。可在配套测试中勾选「指定一份测试」，核对路径与执行权限。'
    : ''
  if (checks.some((c) => c.status === 'unavailable' || c.status === 'skipped'))
    return `${warning}有检查未运行。${typeHint}${testHint || '请确认运行环境和授权范围。'}`
  const companion = checks.filter((c) => c.kind === 'companion')
  const covered = companion.every(
    (c) => c.passed && complete({ total: c.tests, passed: c.passedTests, skipped: c.skipped, todo: c.todo })
  )
  const gaps = [
    (p.partialBuild || checks.some((c) => c.partial || c.status === 'partial')) && '检查范围有限',
    !p.test && !companion.length
      ? '缺少行为测试证据'
      : (!covered || (p.test && (p.test.status !== 'passed' || !complete(p.test)))) && '测试未全部核实',
  ].filter(Boolean)
  if (gaps.length) return `${warning}${gaps.join('，')}。${typeHint}请复核这些改动对应的实际行为。`
  if (p.status === 'awaiting_merge_approval')
    return p.hasDiff ? '请对照需求审阅当前差异，确认写回范围。' : '尚无可查看的差异，请先核对候选版本。'
  return ''
}
