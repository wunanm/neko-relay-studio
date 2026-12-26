export function rankSources(paths: readonly string[], query: string, limit: number | null = 12) {
  const count = limit != null && Number.isFinite(limit) ? Math.max(0, Math.min(100, Math.trunc(limit))) : 12
  if (!count) return []

  const normalize = (value: string) => value.toLowerCase().replaceAll('\\', '/')
  const text = normalize(String(query ?? '')).trim()
  const fragments = text.match(/[\p{L}\p{N}._-]+(?:\/[\p{L}\p{N}._-]+)+/gu) ?? []
  const words = new Set<string>(text.match(/\p{Script=Han}+|[a-z0-9]+/gu) ?? [])
  for (const word of [...words]) {
    if (!/^\p{Script=Han}+$/u.test(word)) continue
    const chars = [...word]
    for (let i = 1; i < chars.length; i++) {
      words.add(chars[i - 1] + chars[i])
    }
  }

  function mentioned(value: string) {
    if (!value || !/[\p{L}\p{N}]/u.test(value)) return false
    for (let i = text.indexOf(value); i !== -1; i = text.indexOf(value, i + 1)) {
      const before = text[i - 1] ?? ''
      const after = text[i + value.length] ?? ''
      if (!/[a-z0-9_-]/.test(before) && !/[a-z0-9_-]/.test(after)) return true
    }
    return false
  }

  function category(name: string, stem: string) {
    if (/^readme(?:\.|$)/.test(name)) return 0
    if (/^(index|main|app|server|cli)$/.test(stem)) return 1
    if (
      /^(package\.json|dockerfile|makefile|\.env(?:\..*)?)$/.test(name) ||
      /(?:^|\.)config(?:\.|$)|\.(json|ya?ml|toml|ini|conf|xml)$/.test(name)
    )
      return 2
    if (
      /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|c|cc|cpp|h|hpp|cs|rb|php|swift|vue|svelte|html|css|scss|sh|sql)$/.test(
        name
      )
    )
      return 3
    return 4
  }

  function rank(path: string, index: number) {
    const key = normalize(path)
    const name = key.slice(key.lastIndexOf('/') + 1)
    const stem = name.replace(/\.[^.]+$/, '')
    let match = 0
    if (key === text) match = 6
    else if (key.includes('/') && mentioned(key)) match = 5
    else if (fragments.some((part: string) => /[\p{L}\p{N}]/u.test(part) && key.includes(part))) match = 4
    else if (mentioned(name)) match = 3
    else if (mentioned(stem)) match = 2

    let hits = 0
    for (const word of words) {
      if (key.includes(word)) hits++
    }
    if (!match && hits) match = 1
    return { path, index, match, hits, category: category(name, stem) }
  }

  return [...new Set(paths)]
    .map(rank)
    .sort((a, b) => b.match - a.match || b.hits - a.hits || a.category - b.category || a.index - b.index)
    .slice(0, count)
    .map((item) => item.path)
}
