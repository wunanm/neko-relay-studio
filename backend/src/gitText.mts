type GitSummary = {
  title?: string
  nekoSummary?: string
  gptSummary?: string
  reviewChecklist?: { label: string; checked?: boolean }[]
}
export function gitText(task: GitSummary | null, files: string[] | null) {
  const t = task && typeof task === 'object' ? task : {}
  const s = (x: unknown, n: number) => {
    if (typeof x !== 'string') return ''
    let v = x
      .replace(/\bBearer[ \t]+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [已脱敏]')
      .replace(
        /\b(?:gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|sk-[A-Za-z0-9_-]{8,}|AKIA[A-Z0-9]{12,}|xox[baprs]-[A-Za-z0-9-]{8,})\b/g,
        '[已脱敏]'
      )
      .replace(/\b(token|password|secret|api[_-]?key)\b[ \t]*[:=][ \t]*[^\s]+/gi, '$1=[已脱敏]')
      .replace(/\s+/g, ' ')
      .trim()
    v = Array.from(v).slice(0, n).join('')
    return v
      .replace(/@/g, '＠')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/([\\`*_{}[\]()#+\-!])/g, '\\$1')
      .replace(/\\\[已脱敏\\\]/g, '[已脱敏]')
  }
  const title = s(t.title, 120)
  const arch = s(t.nekoSummary, 500)
  const impl = s(t.gptSummary, 500)
  const fs = [],
    fset = new Set()
  for (const f of Array.isArray(files) ? files : []) {
    if (typeof f !== 'string') continue
    const x = s(f, 200)
    if (x && !fset.has(x)) {
      fset.add(x)
      fs.push(`- ${x}`)
    }
  }
  const cl = [],
    cmap = new Map()
  for (const item of Array.isArray(t.reviewChecklist) ? t.reviewChecklist : []) {
    if (!item || typeof item !== 'object') continue
    const label = s(item.label, 200)
    if (!label) continue
    if (!cmap.has(label)) {
      cmap.set(label, { checked: item.checked === true })
      cl.push(label)
    } else {
      const r = cmap.get(label)
      r.checked = r.checked && item.checked === true
    }
  }
  const lines = []
  if (title) lines.push(`## ${title}`)
  if (arch) lines.push('### 架构', arch)
  if (impl) lines.push('### 实现', impl)
  if (fs.length) lines.push('### 文件清单', ...fs)
  if (cl.length) lines.push('### 验收', ...cl.map((l) => `- [${cmap.get(l).checked ? 'x' : ' '}] ${l}`))
  let total = 0,
    cut = 0
  for (; cut < lines.length; cut++) {
    const add = (cut ? 1 : 0) + Array.from(lines[cut]).length
    if (total + add > 4000) break
    total += add
  }
  lines.length = cut
  while (lines.length && /^### /.test(lines[lines.length - 1])) lines.pop()
  return lines.join('\n')
}
