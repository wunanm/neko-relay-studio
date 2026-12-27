import { textAttachments, type TaskRelated } from './taskReferences'
import { channels, type Message } from './api'
import { readingList } from './collaboration'
import type { useAttachment } from './useAttachment'
import type { Props } from './useChat'
import type { useRoom } from './useRoom'
import type { useDraft } from './drafts'
import type { selectRoute } from './selectRoute'

export function taskActions(
  { channel: roomChannel, task }: Props,
  { byId, results, warn }: ReturnType<typeof useRoom>,
  { draft, clearDraft }: ReturnType<typeof useDraft>,
  { first, typed, target, name }: ReturnType<typeof selectRoute>,
  attachments: ReturnType<typeof useAttachment>
) {
  const { attach } = attachments
  const project = roomChannel.preferences?.project
  function fromComposer(path?: string) {
    const reference = draft.quote ? byId.get(draft.quote) : undefined
    const usable =
      reference && !reference.collapsed && !['withdrawn', 'notice', 'delivery'].includes(reference.kind)
        ? reference
        : undefined
    const conclusion = usable?.kind === 'reply' ? usable : undefined
    const original = conclusion?.quote ? findGoal(byId.get(conclusion.quote)) : usable
    const related = textAttachments(attachments.files)
    const text = first ? typed.rest : draft.text
    if (text && original?.kind === 'ask') related.unshift(original.text)
    task(
      text || (original?.kind === 'ask' ? original.text : ''),
      target,
      related,
      path,
      conclusion?.text,
      () => {
        clearDraft()
        attach(undefined)
      },
      attachments.files.flatMap((file) => (file.image ? [file.image] : []))
    )
  }
  function findGoal(parent?: Message) {
    // Recover the human goal, skipping AI-to-AI handoff messages.
    let goal = parent
    const visited = new Set<string>()
    while (goal && goal.sender !== 'user' && !visited.has(goal.id)) {
      visited.add(goal.id)
      goal = goal.quote ? byId.get(goal.quote) : undefined
    }
    return goal
  }
  async function resolveWorkspace(binding: string) {
    if (binding !== project?.id) {
      warn('本群已更换或解除项目绑定，请重新确认目录后再转任务。')
      return
    }
    try {
      const { workspacePath } = await channels.taskDirectory(roomChannel.id, binding)
      if (workspacePath) return workspacePath
      warn('项目目录不可用，请重新绑定。')
    } catch (error) {
      warn((error as Error).message)
    }
  }
  async function promote(entry: Message) {
    const parent = entry.quote ? byId.get(entry.quote) : undefined
    const goal = findGoal(parent)
    const own = entry.sender === 'user'
    const refs = [entry.quote, parent?.quote, entry.thread]
      .filter((id) => own || id !== goal?.id)
      .map((id) => (id ? byId.get(id) : undefined))
    const related: TaskRelated[] = [...new Set(refs)]
      .filter(
        (item): item is Message =>
          !!item && !item.collapsed && !['notice', 'withdrawn', 'delivery'].includes(item.kind)
      )
      .map((item) => `${name(item.sender)} · ${item.text}`)
    const exploration = entry.profile?.exploration
    let workspacePath: string | undefined
    if (exploration) {
      workspacePath = await resolveWorkspace(exploration.binding)
      if (!workspacePath) return
      const files = readingList(exploration.records)
      if (files.length) related.unshift(['定位文件', ...files].join('\n'))
    }
    const batch = attachments.sentFiles.current.get(own ? entry.id : (goal?.id ?? ''))
    if (batch) related.unshift(...textAttachments(batch))
    const outcome = results.get(entry.id)
    const opinion = outcome?.feedback && byId.get(outcome.feedback)
    if (opinion) related.unshift(`核对意见 · ${name(opinion.sender)}\n${opinion.text}`)
    task(
      (own ? entry.text : goal?.sender === 'user' ? goal.text : '').split('\n〔本轮附件 · ')[0],
      own ? entry.target : entry.sender,
      related,
      workspacePath,
      own ? undefined : exploration ? { kind: 'project', text: entry.text } : entry.text,
      undefined,
      batch?.flatMap((file) => (file.image ? [file.image] : []))
    )
  }
  return { fromComposer, promote }
}
