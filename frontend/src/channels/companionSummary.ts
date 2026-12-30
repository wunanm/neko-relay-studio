type Companion = {
  kind?: string
  status?: string
  passed: boolean
  tests?: number
  passedTests?: number
  skipped?: number
  todo?: number
}

export function testCounts({
  passed,
  total,
  skipped,
  todo,
}: {
  passed?: number
  total?: number
  skipped?: number
  todo?: number
}) {
  if (passed === undefined || !total) return ''
  return [`${passed}/${total} 通过`, skipped && `跳过 ${skipped}`, todo && `待办 ${todo}`]
    .filter(Boolean)
    .join(' · ')
}

// Older receipts only supplied the TAP total. Never infer the pass count from it.
export function companionSummary(checks: readonly Companion[]) {
  const group = checks.filter((c) => c.kind === 'companion')
  if (!group.length) return ''
  const missing = group.some((c) => c.status === 'skipped' || c.status === 'unavailable')
  const failed = group.some((c) => c.status === 'failed' || (!c.status && !c.passed))
  const counts = group.reduce(
    (n, c) => ({
      total: n.total + (c.tests ?? 0),
      passed: n.passed + (c.passedTests ?? 0),
      skipped: n.skipped + (c.skipped ?? 0),
      todo: n.todo + (c.todo ?? 0),
    }),
    { total: 0, passed: 0, skipped: 0, todo: 0 }
  )
  const unknown = group.some((c) => c.tests && c.passedTests === undefined)
  const score = unknown ? '通过数未知' : testCounts(counts)
  const detail = failed ? '失败' : missing ? '未全部运行' : ''
  return ['配套测试', detail, score].filter(Boolean).join(' ')
}
