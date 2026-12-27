import { projectQuote, type Attachment } from './composer.ts'

export type TaskCandidate = string | { text: string; kind: 'project' | 'roundtable' }
export type TaskRelated = string | { kind: 'attachment' | 'source'; text: string }

export function textAttachments(files: Attachment[]): TaskRelated[] {
  return files.flatMap<TaskRelated>((file) =>
    file.text
      ? [{ kind: file[projectQuote] ? 'source' : 'attachment', text: `${file.name}\n${file.text}` }]
      : []
  )
}

// Only a selected answer or an upload from that turn may start checked.
// Quoted messages and review notes stay opt-in even if they resemble files.
export function taskReferences(candidate?: TaskCandidate, related: TaskRelated[] = []) {
  const excerpt = typeof candidate === 'object' ? candidate.text : candidate
  const references = related.map((part) => {
    if (typeof part !== 'string') {
      const selected = part.kind === 'attachment'
      return { text: part.text, label: selected ? '本轮文本附件' : '项目源码引用', selected }
    }
    let label = '引用或话题内容'
    if (typeof candidate === 'object' && candidate.kind === 'project' && part.startsWith('定位文件\n'))
      label = '定位文件清单'
    else if (part.startsWith('核对意见 · ')) label = '独立核对意见'
    return { text: part, label, selected: false }
  })
  if (excerpt) {
    const label =
      typeof candidate === 'string'
        ? '工友原稿'
        : candidate?.kind === 'roundtable'
          ? '圆桌纪要'
          : '项目讨论结论'
    references.unshift({ text: excerpt, label, selected: true })
  }
  return references
}
