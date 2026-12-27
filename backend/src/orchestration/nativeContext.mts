import { sha256 } from './workspace/manifest.mts'

// Only omit content already delivered to the same confirmed thread.
function contract(prompt: string) {
  if (!prompt) return
  const pos = prompt.lastIndexOf('\n')
  if (pos < 0) return
  try {
    const { feedback, revision, ...fixed } = JSON.parse(prompt.slice(pos + 1))
    if (fixed.requirement && Array.isArray(fixed.assigned))
      return {
        hash: sha256(prompt.slice(0, pos) + JSON.stringify(fixed)),
        assigned: fixed.assigned,
        feedback,
        revision,
        hints: fixed.hints,
      }
  } catch {}
}
export function contractHash(prompt: string) {
  return contract(prompt)?.hash
}
export function continuation(prompt: string, previous?: string) {
  const c = contract(prompt)
  if (!c || c.hash !== previous || (!c.feedback && !c.revision)) return prompt
  return (
    '续接原工作区，保留原需求及限制。只改 assigned，针对反馈局部修复并复测，不要重读全仓。\n' +
    JSON.stringify({
      assigned: c.assigned,
      feedback: c.feedback,
      revision: c.revision,
      hints: c.hints,
    })
  )
}
