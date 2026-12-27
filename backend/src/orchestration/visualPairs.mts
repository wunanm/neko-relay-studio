import type { JobState } from '../contracts.mjs'
import { webHints } from './staticWeb.mts'

// Rank only unique reciprocal matches. A hint never substitutes for image evidence.
const normalize = (s: string) =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')
function score(a: string, b: string) {
  const x = normalize(a),
    y = normalize(b)
  if (!x || !y) return 0
  if (x === y) return 2
  const grams = new Set<string>()
  for (let i = 0; i < x.length - 1; i++) grams.add(x.slice(i, i + 2))
  let hits = 0
  for (const g of grams) if (y.includes(g)) hits++
  return hits / Math.max(x.length - 1, y.length - 1, 1)
}
function best(scores: number[]) {
  const max = Math.max(...scores)
  return max >= 0.25 && scores.indexOf(max) === scores.lastIndexOf(max) ? scores.indexOf(max) : -1
}
type Pair = { title: string; position?: number; index: number; asset: string; atSamePosition: string }
type Titles = { kind: string; names: string[] }
export function associations(pair?: object[]): Pair[] {
  if (!pair) return []
  const catalog = pair.filter(
    (entry): entry is Titles => 'kind' in entry && 'names' in entry && Array.isArray(entry.names)
  )
  const data = catalog.find((x) => x.kind === 'records'),
    art = catalog.find((x) => x.kind === 'labels')
  if (!data || !art) return []
  const matrix = data.names.map((name: string) => art.names.map((label: string) => score(name, label)))
  const result: Pair[] = []
  matrix.forEach((row: number[], i: number) => {
    const j = best(row)
    if (j < 0 || j === i || best(matrix.map((r) => r[j])) !== i) return
    result.push({ title: data.names[i], asset: art.names[j], index: j, atSamePosition: art.names[i] })
  })
  // Only flag closed permutations. A shared phrase alone may be incidental.
  return result
    .filter((row) => {
      let i = row.index
      for (let n = 0; n < result.length; n++) {
        if (data.names[i] === row.title) return true
        const next = result.find((r) => r.title === data.names[i])
        if (!next) return false
        i = next.index
      }
      return false
    })
    .slice(0, 8)
}

export function reviewPairs(state: JobState) {
  if (!state.project) return []
  const hints = state.project.live
    ? undefined
    : webHints(
        state.project,
        { id: 'visual', role: 'reviewer', goal: '', dependsOn: [], duty: 'integrator', writeScope: [] },
        {}
      )
  const hintsByTitle = associations(hints?.titleMismatch)
  const titles = state.testResult?.visual?.titles
  if (!titles?.length) return hintsByTitle
  return titles.map((title: string, i: number) => ({
    title,
    position: i + 1,
    ...hintsByTitle.find((h) => h.title === title),
  }))
}

export const observationSchema = {
  type: 'array',
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['title', 'viewport', 'seen', 'verdict'],
    properties: {
      title: { type: 'string' },
      viewport: { type: 'string', enum: ['桌面', '手机'] },
      seen: { type: 'string' },
      verdict: { type: 'string', enum: ['match', 'mismatch', 'unverified'] },
    },
  },
}

export function verifyObservations(state: JobState, report: { observations?: unknown }) {
  const pairs = reviewPairs(state)
  if (!pairs.length) return []
  const rows = report?.observations
  if (!Array.isArray(rows) || rows.length !== pairs.length) return
  const target = state.plan?.nodes
    ?.find((n) => n.duty === 'integrator')
    ?.writeScope?.find((f) => /\.[cm]?js$/i.test(f))
  const file = target && state.project.files.includes(target) ? target : state.project.files[0]
  const issues = []
  for (const p of pairs) {
    const row = p.position ? rows[p.position - 1] : rows.find((r) => r?.title === p.title)
    if (
      row?.title !== p.title ||
      !['桌面', '手机'].includes(row.viewport) ||
      typeof row.seen !== 'string' ||
      row.seen.trim().length < 2 ||
      row.seen.length > 240 ||
      !['match', 'mismatch', 'unverified'].includes(row.verdict)
    )
      return
    if (row.verdict === 'unverified' || normalize(row.seen) === normalize(p.title)) return
    if (row.verdict === 'mismatch')
      issues.push({
        file,
        viewport: row.viewport,
        difference: `图文对应错误「${p.title}」实测为${row.seen}`,
        fix: '保留标题和顺序，按实际主题修正图像主体，必要时绘制局部原创图形，勿只改文字。',
      })
  }
  return issues
}
