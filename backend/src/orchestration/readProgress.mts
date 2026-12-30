type Message = NonNullable<import('./native.mts').NativeStepResult['history']>[number]
const reads = new Set(['list_files', 'search', 'read_file'])

// Look only at consecutive, closed read batches in the current request.
// Compare the original replies before compacting. Never parse text as a tool invocation.
export function readProgress(history: readonly Message[]) {
  let rounds = 0
  let cursor = history.length
  const batches: string[][] = []
  const kinds = new Set<string>()
  while (rounds < 4 && cursor > 0) {
    const end = cursor
    while (cursor && history[cursor - 1].role === 'tool') cursor--
    const turn = history[cursor - 1]
    if (turn?.role !== 'assistant' || !turn.tool_calls?.length) break
    const calls = turn.tool_calls
    if (calls.length !== end - cursor || calls.some((c) => !reads.has(c.function.name))) break
    const replies = history.slice(cursor, end)
    if (new Set(calls.map((c) => c.id)).size !== calls.length) break
    if (calls.some((c, i) => !c.id || replies[i].tool_call_id !== c.id)) break
    if (!rounds) for (const c of calls) kinds.add(c.function.name)
    // Identical output alone (e.g. two empty searches) is not a repeated query.
    batches.push(
      calls.map((c, i) => JSON.stringify([c.function.name, c.function.arguments, replies[i].content]))
    )
    cursor--
    rounds++
  }
  const seen = new Set(batches.slice(1).flat())
  const stalled = rounds >= 2 && batches[0].every((key) => seen.has(key))
  return { rounds, stalled, kinds }
}

export function recoveryHint(
  progress: ReturnType<typeof readProgress>,
  left: number,
  pending: number,
  repair: boolean
) {
  if (!Number.isFinite(left)) return ''
  const tips: string[] = []
  if (progress.stalled) {
    tips.push(
      '最近两轮或更早已有相同记录，本轮查询和结果均重复。换一种定位方式或使用已有证据，不要猜测修改。'
    )
  } else if (progress.rounds >= 2) {
    tips.push('最近两轮只做了查找或阅读。只补齐具体缺口，不要再次浏览目录。')
  }
  if (repair && progress.rounds >= 2)
    tips.push('返工只跟进失败位置和最新副本。先确认错误来自本次修改，无法归因时报告阻塞。')
  if (pending > 1 && left <= pending + 2)
    tips.push('多文件任务应合并独立编辑，预留一轮核对回执与总结。不能为凑齐文件而空改。')
  if (left <= 2)
    tips.push('即将耗尽调用次数。信息充分时完成修改并总结，证据不足时明确缺口。不要混用多个 submit 工具。')
  return tips.join('')
}
