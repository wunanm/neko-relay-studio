import { required } from '../required.mjs'
import type { StepSpec, JobState } from '../contracts.mjs'
// Read only the approved snapshot. Hints are data, never executable project code.
export function webHints(
  project: { references?: string[]; source?: Record<string, string> },
  node: StepSpec,
  inputs: Record<string, string>
) {
  const refs = project.references ?? []
  const hints: {
    titleMismatch?: object[]
    template?: string
    clippedContainers?: string[]
    fixedSizeSelectors?: string[]
    lightText?: string[]
    anchors?: [string, number, string][]
  } = {}
  function applyNodeDutyIntegrator() {
    const lists: { file: string; names: string[]; kind: string }[] = []
    for (const file of refs.filter((f: string) => /\.[cm]?js$/i.test(f))) {
      if (lists.length >= 16) break
      const source = project.source?.[file] ?? ''
      const names = Array.from(source.matchAll(/\btitle\s*:\s*['"]([^'"\r\n]{1,50})['"]/g), (m) => m[1])
      if (names.length > 1 && names.length <= 32) lists.push({ file, names, kind: 'records' })
      for (const m of source.matchAll(/\b(?:titles|labels|captions)\s*=\s*(\[[^\]\r\n]{1,1500}\])/gi)) {
        try {
          if (lists.length >= 16) break
          const names = JSON.parse(m[1])
          if (
            names.length > 1 &&
            names.length <= 32 &&
            names.every((n: string) => typeof n === 'string' && n.length <= 50)
          )
            lists.push({ file, names, kind: 'labels' })
        } catch {}
      }
    }
    const pair = lists
      .flatMap((left, i) => lists.slice(i + 1).map((right) => [left, right]))
      .find(
        ([a, b]) =>
          a.kind !== b.kind &&
          a.names.length === b.names.length &&
          a.names.some((n: unknown, i: number) => b.names[i] !== n)
      )
    if (pair) hints.titleMismatch = pair
    const template = Object.values<string>(inputs)
      .map((t) => t.match(/<template\b[^>]*>[\s\S]{1,1300}?<\/template>/i)?.[0])
      .find(Boolean)
    if (template) hints.template = template
  }
  if (node.duty === 'integrator') {
    applyNodeDutyIntegrator()
  }
  function applyNodeWriteScopeF() {
    const selectors: string[] = [],
      constraints: string[] = [],
      clipped: string[] = []
    function inspectStyleRule(m: string[]) {
      if (
        clipped.length < 6 &&
        /\boverflow(?:-y)?\s*:\s*(?:hidden|clip)\b/i.test(m[2]) &&
        /(?:^|;)\s*(?:max-)?height\s*:\s*\d+px/i.test(m[2]) &&
        /^#[\w-]+$/.test(m[1].trim())
      )
        clipped.push(m[1].trim())
      if (constraints.length < 5 && m[1].includes(':has(') && /\b(?:width|height)\s*:\s*\d+px/i.test(m[2]))
        constraints.push(`${m[1]}{${m[2].slice(0, 160)}}`)
      if (/(?:^|;)\s*color\s*:\s*#(?:777|888|999|aaa)(?:\s*[;!]|$)/i.test(m[2])) selectors.push(m[1].trim())
    }
    for (const file of refs.filter((f: string) => /\.css$/i.test(f))) {
      for (const m of (project.source?.[file] ?? '').matchAll(
        /(?:^|(?<=[}\n]))\s*([^{};\n]{1,180})\s*\{([^{}]{1,600})\}/g
      )) {
        inspectStyleRule(m)

        if (selectors.length >= 12) break
      }
      if (selectors.length >= 12) break
    }
    if (clipped.length) hints.clippedContainers = clipped
    if (constraints.length) hints.fixedSizeSelectors = constraints
    if (selectors.length) hints.lightText = selectors
    const anchors: [string, number, string][] = []
    for (const f of node.writeScope) {
      const lines = project.source?.[f]?.split('\n') ?? []
      lines.forEach((line, i) => {
        if (anchors.length < 16 && /<(?:script|link|\/head|template)\b/i.test(line))
          anchors.push([f, i + 1, line.trim().slice(0, 140)])
      })
    }
    if (anchors.length) hints.anchors = anchors
  }
  if (node.writeScope.length && node.writeScope.every((f) => /\.html?$/i.test(f))) {
    applyNodeWriteScopeF()
  }
  return Object.keys(hints).length ? hints : undefined
}

// Ignore a new standalone sizing rule only for a browser-reported image
// compression issue. Reject URLs, variables, hidden controls and arbitrary CSS.
function withoutSizing(css: string) {
  return css.replace(
    /(^|(?<=[{}]))([\w.#,:()* >+~\s-]{1,1800})\{([^{}]{1,640})\}/gi,
    (block, _: unknown, selector: string, body: string) => {
      if (!selector.trim() || !/(?:^|;)\s*(?:width|height|aspect-ratio)\s*:/i.test(body)) return block
      const allowed =
        /^(?:min-(?:width|height):0|(?:width|height):(?:auto|100%|[1-9]\d{1,2}px)|aspect-ratio:1|display:block|position:relative|overflow:hidden|border-radius:\d+%|padding:\d+px|border:[\d.]+px solid currentColor)$/i
      return body
        .split(';')
        .map((x) => x.trim())
        .filter(Boolean)
        .every((v) => allowed.test(v))
        ? ''
        : block
    }
  )
}

// Ignore only complete, literal colour rules and colour values. Other selectors,
// markup, script, URLs and layout changes must still trigger integration.
function cssShape(css: string, sizing = false) {
  if (css.length > 65536) return
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, ' ')
  if (/[<"'\\]|\/\*|\*\/|url\s*\(|expression\s*\(/i.test(clean)) return
  return (sizing ? withoutSizing(clean) : clean)
    .replace(
      /(^|(?<=[{}]))[\w.#,:()* >+~\s-]{1,1800}\{\s*(?:background-|border-)?color\s*:\s*#[\da-f]{3}(?:[\da-f]{3})?\s*(?:!important)?\s*;?\s*\}/gi,
      ''
    )
    .replace(
      /(^|[;{])\s*((?:background-|border-)?color)\s*:\s*#[\da-f]{3}(?:[\da-f]{3})?(?=\s*(?:!important\s*)?[;}])/gi,
      '$1$2:#'
    )
    .trim()
}

function headShape(html: string, sizing = false) {
  const end = html.indexOf('</head>')
  if (end < 0 || /<(?:template|textarea)\b|<!--/i.test(html.slice(0, end))) return
  const script = html.slice(0, end).search(/<script\b/i)
  const head = html
    .slice(0, end)
    .replace(/\s*<style>([^<]{1,16384})<\/style>/gi, (block, css, index: number) => {
      if (script >= 0 && index >= script) return block
      const shape = cssShape(css, sizing)
      if (shape === undefined) return block
      return shape ? `<style>${shape}</style>` : ''
    })
  return head.trimEnd() + html.slice(end)
}

export function presentationOnly(file: string, before: string, after: string, sizing = false) {
  if (!before || !after || before === after) return false
  const shape = /\.css$/i.test(file) ? cssShape : /\.html?$/i.test(file) ? headShape : null
  if (!shape) return false
  const a = shape(before, sizing)
  return a !== undefined && a === shape(after, sizing)
}

// A static stylesheet edit can keep an existing script when the page
// contract is byte-identical and no consumer measures the changed layout.
// All browser checks and the visual review still run on the new candidate.
export function styleEdit(before: string, after: string) {
  const extract = (html: string) => {
    const end = html.indexOf('</head>')
    if (end < 0 || /<(?:template|textarea|noscript)\b|<!--/i.test(html.slice(0, end))) return
    const head = html.slice(0, end).replace(/<style>([^<]{1,16384})<\/style>/gi, (block, css: string) => {
      if (/\\|@import|url\s*\(|expression\s*\(/i.test(css)) return block
      const hidden =
        css.match(
          /[^{}]*\{[^{}]*(?:display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:[;}\s]|$))[^{}]*\}/gi
        ) ?? []
      return `<style>${hidden.map((rule) => rule.trim()).join('')}</style>`
    })
    return head + html.slice(end)
  }
  const a = extract(before)
  return !!a && before !== after && a === extract(after)
}

export function reuseIntegration(s: JobState, now: string) {
  if (s.project?.shared || s.project?.fileOps) return
  const p = s.repairCheckpoint,
    r = s.repairs?.at(-1)
  function matchesLayout() {
    return (
      s.planning?.visual &&
      (p?.reason === 'visual' ||
        (p?.reason === 'browser_test' &&
          /被遮挡或超出视口|控件被父容器裁切|图片被压缩|文字对比度|文字被截断|文字被图层遮挡|页面横向溢出/.test(
            r?.feedback ?? ''
          )))
    )
  }
  const layout = matchesLayout()
  function matchesSPlanningNative() {
    return (
      !s.planning?.native ||
      s.project?.live ||
      s.plan.strategy !== 'team' ||
      !p ||
      !r ||
      r.round !== p.round ||
      p.planVersion !== s.planVersion ||
      r.rollbackRound ||
      (!layout && (p.reason !== 'browser_test' || !/文字对比度|图片被压缩/.test(r.feedback ?? ''))) ||
      !s.project.suite?.cases?.length ||
      !s.project.suite.cases.every((c) => c.kind === 'browser')
    )
  }
  if (matchesSPlanningNative()) return
  const pending = s.plan.nodes.filter((n) => s.nodeStates[n.id].status === 'pending')
  if (pending.length !== 1) return
  const [n] = pending
  if (
    n.duty !== 'integrator' ||
    !n.writeScope.length ||
    !n.writeScope.every((f) => /\.[cm]?js$/i.test(f)) ||
    !r?.nodeIds?.includes(n.id) ||
    required(p, 'p').nodeIds.includes(n.id) ||
    s.nodeStates[n.id].repairRound !== required(r, 'r').round ||
    s.plan.nodes.some((other) => other.id !== n.id && s.nodeStates[other.id].status !== 'succeeded')
  )
    return
  const sizing = r.feedback?.includes('图片被压缩')
  function matchesSizingLayoutValues() {
    return (
      (sizing || layout) &&
      [...Object.values(s.outputs).map((output) => output.files ?? {}), s.project.source ?? {}].some(
        (files) =>
          Object.entries(files).some(
            ([file, text]) =>
              typeof text === 'string' &&
              /\.[cm]?js$/i.test(file) &&
              /getComputedStyle|getBoundingClientRect|ResizeObserver|styleSheets|cssRules|(?:client|offset|scroll)(?:Width|Height)/.test(
                text
              )
          )
      )
    )
  }
  if (matchesSizingLayoutValues()) return
  const changed = []
  for (const step of s.plan.nodes) {
    const prior = s.attempts.find(
      (a) => a.id === required(p, 'p').attempts[step.id] && a.status === 'succeeded' && a.nodeId === step.id
    )
    if (!prior?.files || prior.agentId !== s.assignments[step.id]) return
    for (const file of step.writeScope) {
      const old = prior.files[file],
        next = s.outputs[step.id]?.files?.[file]
      if (typeof old !== 'string' || typeof next !== 'string') return
      if (old === next) continue
      if (
        !required(p, 'p').nodeIds.includes(step.id) ||
        !(
          presentationOnly(file, old, next, sizing) ||
          (layout && /\.html?$/i.test(file) && styleEdit(old, next))
        )
      )
        return
      changed.push(file)
    }
  }
  if (!changed.length) return
  const id = required(p, 'p').attempts[n.id]
  s.nodeStates[n.id] = { status: 'succeeded', currentAttemptId: id, updatedAt: now }
  required(r, 'r').reused = [n.id]
  const revision = s.revisionHistory?.at(-1)
  if (revision?.kind === 'repair' && revision.checkpointRound === required(r, 'r').round) {
    revision.rerun = (revision.rerun ?? []).filter((id) => id !== n.id)
    revision.kept ??= []
    revision.kept.push(n.id)
  }
  s.decisions.push({ kind: 'reuseIntegration', nodeId: n.id, attemptId: id, changed, at: now })
}
