import { $ } from './dom'
import type { Rights, Task } from './types'
const labels: Record<string, string> = {
  planning: '规划中',
  queued: '排队中',
  awaiting_approval: '待确认计划',
  awaiting_merge_approval: '待确认交付',
  awaiting_selection: '待选稿',
  awaiting_test: '待测试',
  pending: '等待中',
  reserved: '已分配',
  running: '执行中',
  testing: '测试中',
  verifying: '验收中',
  completed: '已完成',
  succeeded: '已完成',
  received: '已收到回复，内容待核对',
  passed: '通过',
  failed: '失败',
  blocked: '已阻塞',
  paused: '已暂停',
  rejected: '已结束，未采纳',
  needs_revision: '待修改',
  reconnecting: '等待恢复',
  cancelling: '取消中',
  cancelled: '已取消',
  skipped: '跳过',
}
export const label = (s: string) => labels[s] || s
export const member = (task: Task, id?: string | null) =>
  id ? (task.labels && Object.hasOwn(task.labels, id) ? task.labels[id] : id) : '等待分配'

export function diffLines(before: string, content: string) {
  const prior = before ? before.split('\n') : [],
    candidate = content ? content.split('\n') : []
  let start = 0,
    end = 0
  while (start < prior.length && start < candidate.length && prior[start] === candidate[start]) start++
  while (
    end < prior.length - start &&
    end < candidate.length - start &&
    prior.at(-end - 1) === candidate.at(-end - 1)
  )
    end++
  const old = prior.slice(start, prior.length - end),
    next = candidate.slice(start, candidate.length - end)
  return { start, end, old, next }
}
function hint(task: Task, rights: Rights) {
  $('#hint').textContent =
    $('#mode').value === 'amend'
      ? '保留原预算，重新生成待确认计划。上版保留在历史中。'
      : `发送给 ${member(task, rights.member)}，在同项目创建单人文字任务。确认计划后调用 1 次。`
}
export function renderRequest(task: Task, rights: Rights) {
  const select = $('#mode'),
    before = select.value
  select.replaceChildren()
  if (task.amend) select.add(new Option('补充当前任务要求', 'amend'))
  if (rights.member) select.add(new Option('新建文字任务', 'request'))
  if ([...select.options].some((o) => o.value === before)) select.value = before
  $('#order').hidden = !select.length
  $('#permission').textContent =
    rights.amend && !task.amend
      ? '当前阶段或剩余预算不支持补充要求。'
      : !select.length
        ? '此设备未获下达需求权限，可在桌面重新配对后授权。'
        : ''
  select.onchange = () => hint(task, rights)
  if (select.length) hint(task, rights)
  $('#result').replaceChildren()
  if (!task.targets && task.files.length) {
    const heading = document.createElement('h2')
    heading.textContent = '当前答复'
    const content = document.createElement('p')
    content.textContent = task.files[0].content
    $('#result').append(heading, content)
  }
}
