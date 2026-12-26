import { required } from '../required.mjs'
import type { TestReceipt, JobState, CaseItem } from '../contracts.mjs'
import { reviewPairs } from './visualPairs.mjs'
import { createHash } from 'node:crypto'

export const viewports = [
  { name: '桌面', width: 1280, height: 800 },
  { name: '手机', width: 390, height: 844 },
]

export const browserInstructions = [
  '可在隔离 Chromium 里验收本地静态 HTML 页面。制作网页优先用可直接打开的自包含 index.html，包含 viewport 和稳定的 id；无外网、无需安装或启动服务。每个 HTML 交付文件至少一个 browser 用例。有交互就设计实际操作，最多 6 个场景。明确把选择器约定写进分工。按独立行为场景组织 acceptance，逐项分配 criterion。将布局、无障碍及资源约束纳入对应场景和实现步骤，能自动验证的行为都写进断言。无法自动验证的独立条件仍保留人工项。',
  'browser 的 file 是交付的 HTML。input 为动作数组的 JSON 字符串，expected 为断言数组的 JSON 字符串。每行用 [操作,CSS选择器,可选的值]。动作可用 click、fill（文字）、press（Enter 或 Escape），初始状态用 []。断言可用 visible、hidden、text（可见文字包含）、value（精确值）、count（整数）、checked（布尔）、color 或 background（#rrggbb）、noOverlap（另一选择器）。click、visible、hidden 仅两个元素，count 的第三项是整数。每个场景最多8行操作和1到8行断言。每个场景独立打开页面，自动检查桌面和手机布局、对比度、空白及脚本错误，并截图。',
  '例如点击后出现已完成，input 为 [["click","#done"]]，expected 为 [["text","#state","已完成"],["visible","#reset"]]。不要写 JS、网址或等待命令。',
]

const selector = (s: unknown) =>
  typeof s === 'string' && s.trim() && s.length <= 140 && !/[^\x20-\uffff]/.test(s)
function validStep(row: unknown, action: boolean) {
  if (!Array.isArray(row) || !selector(row[1])) return false
  const [kind, , value] = row
  if (row.length === 2) return action ? kind === 'click' : ['visible', 'hidden'].includes(kind)
  if (row.length !== 3) return false
  if (action)
    return kind === 'fill'
      ? typeof value === 'string' && value.length <= 300
      : kind === 'press' && ['Enter', 'Escape'].includes(value)
  switch (kind) {
    case 'value':
    case 'text':
      return typeof value === 'string' && (kind === 'value' || value.trim())
    case 'checked':
      return typeof value === 'boolean'
    case 'count':
      return Number.isSafeInteger(value) && value >= 0
    case 'color':
    case 'background':
      return typeof value === 'string' && /^#[\da-f]{6}$/i.test(value)
    case 'noOverlap':
      return selector(value)
    default:
      return false
  }
}

export function validScenario(file: string, input: unknown[], expected: unknown) {
  return (
    /\.html?$/i.test(file) &&
    input.length <= 8 &&
    input.every((row: unknown) => validStep(row, true)) &&
    Array.isArray(expected) &&
    expected.length > 0 &&
    expected.length <= 8 &&
    expected.every((row) => validStep(row, false))
  )
}

export function suiteHash(cases: { kind: string }[], source: string) {
  const content = cases.some((c) => c.kind === 'browser')
    ? JSON.stringify({ cases, source, viewports })
    : source
  return createHash('sha256').update(content).digest('hex')
}

// Only a captured result for each planned viewport can satisfy a browser case.
export function coversViews(
  item: { kind: string; id: string },
  screenshots: { caseId: string; width: number; height: number; status: string; imageId?: string }[]
) {
  return (
    item.kind !== 'browser' ||
    viewports.every((v) =>
      screenshots?.some(
        (s) =>
          s.caseId === item.id &&
          s.width === v.width &&
          s.height === v.height &&
          s.status === 'passed' &&
          s.imageId
      )
    )
  )
}

// Never cut a later viewport's finding in half. Raw issues remain on each shot.
export function feedbackLines(lines: string[], limit = 3200) {
  const unique = [...new Set<string>(lines.filter(Boolean))]
  const kept = []
  let room = limit
  for (const line of unique) {
    if (line.length + 1 > room) continue
    room -= line.length + 1
    kept.push(line)
  }
  return kept.join('\n') || unique[0]?.slice(0, limit)
}

export type BrowserRequest = {
  inputs: Record<string, string>
  item: CaseItem
  viewport: (typeof viewports)[number]
  signal: AbortSignal
  detailTitles?: string[]
}
export type BrowserCapture = {
  jpeg?: Uint8Array
  issues: string[]
  layoutOnly?: boolean
  blockedByLayout?: boolean
  resources?: string[]
  unavailable?: boolean
  requests?: { target: string; status: number }[]
  detail?: Uint8Array
  inventory?: { overflow?: boolean; titles: string[] }
}
export type BrowserRunner = (request: BrowserRequest) => BrowserCapture | Promise<BrowserCapture>
export async function browserResult(
  state: JobState,
  signal: AbortSignal = new AbortController().signal,
  run?: BrowserRunner,
  node?: TestReceipt
) {
  const { suite, source, files } = state.project
  const pages = suite.cases.filter((c) => c.kind === 'browser')
  const inputs = { ...source, ...state.documents }
  for (const file of Object.keys(inputs)) if (inputs[file] === null) delete inputs[file]
  const screenshots: NonNullable<TestReceipt['screenshots']> = []
  const images = new Map<string, Uint8Array>()
  const paths = new Set(node?.failure?.paths ?? [])
  const grouped = new Map<string, Set<string>>()
  const blocked = new Set()
  const problems = node?.failure ? [node.failure.summary] : []
  let onlyLayout = !node || node.status === 'passed'
  let presentation = onlyLayout
  let incomplete = !!node && node.status !== 'passed' && !node.failure
  if (run) {
    for (const item of pages) {
      async function processViewport(viewport: (typeof viewports)[number]) {
        signal.throwIfAborted()
        function resolveDetailTitles() {
          return state.planning?.visual &&
            !state.localCheckAt &&
            item === pages[0] &&
            viewport === viewports[0]
            ? reviewPairs(state).map((p: { title: string }) => p.title)
            : undefined
        }
        const detailTitles = resolveDetailTitles()
        const {
          jpeg,
          layoutOnly,
          blockedByLayout,
          issues,
          resources,
          unavailable,
          requests,
          detail,
          inventory,
        } = await required(run, 'browser')({ inputs, item, viewport, signal, detailTitles })
        function resolveDetailId() {
          return detailTitles && detail?.length
            ? createHash('sha256').update(detail).digest('hex')
            : undefined
        }
        const detailId = resolveDetailId()
        if (detailId && detail) images.set(detailId, detail)
        function resolveImageId() {
          return jpeg?.length ? createHash('sha256').update(jpeg).digest('hex') : undefined
        }
        const imageId = resolveImageId()
        if (imageId && jpeg) images.set(imageId, jpeg)
        if (!imageId || unavailable) incomplete = true
        function resolveStatus() {
          return unavailable || !imageId ? 'not_run' : issues.length ? 'failed' : 'passed'
        }
        const status = resolveStatus()
        function resolveCaseIdItemViewport() {
          return {
            caseId: item.id,
            ...viewport,
            status,
            imageId,
            ...(detailId && { detailId }),
            ...(detailTitles && inventory && { inventory }),
            issues,
            ...(suite.companions && {
              resources: (resources ?? []).filter((f: string) => files.includes(f)),
            }),
            ...(state.project.live && { requests: requests ?? [] }),
          }
        }
        screenshots.push(resolveCaseIdItemViewport())
        function groupIssues() {
          for (const issue of issues) {
            const key = `${item.file} — ${issue}`
            if (!grouped.has(key)) grouped.set(key, new Set())
            required(grouped.get(key), 'group').add(`${viewport.name}/${item.id}`)
          }
        }
        function applyIssues() {
          if (blockedByLayout) blocked.add(`${viewport.name}/${item.id}`)
          if (layoutOnly !== true) onlyLayout = false
          const apiError = requests?.some(
            (r: { target: string; status: number }) => r.target === 'api' && r.status >= 400
          )
          if (apiError || (!layoutOnly && !blockedByLayout)) presentation = false
          const backend = apiError
            ? state.plan?.nodes.filter((n) => n.duty === 'backend').flatMap((n) => n.writeScope)
            : []
          function addIssueResources() {
            const loaded = (resources ?? []).filter(
              (path: string) => !state.project.live && files.includes(path)
            )
            const layout =
              layoutOnly ??
              issues.every((issue: string) =>
                /文字对比度|控件被父容器裁切|图片被压缩|文字被截断|文字被图层遮挡|页面横向溢出/.test(issue)
              )
            const sheets = loaded.filter((path: string) => /\.css$/i.test(path))
            if ((layout || blockedByLayout) && sheets.length) for (const sheet of sheets) paths.add(sheet)
            else {
              paths.add(item.file)
              if (!layout && !blockedByLayout) for (const path of loaded) paths.add(path)
            }
          }
          if (backend?.length) for (const f of backend) paths.add(f)
          else {
            addIssueResources()
          }
          groupIssues()
        }
        if (issues.length) {
          applyIssues()
        }
      }
      for (const viewport of viewports) {
        await processViewport(viewport)
      }
    }
  } else {
    incomplete = true
    problems.push('当前后端没有桌面浏览器，请使用 Neko 桌面版。')
  }
  const cases = suite.cases.map((c) => {
    if (c.kind !== 'browser')
      return required(
        node?.cases?.find((row) => row.id === c.id),
        'test case'
      )
    const status = coversViews(c, screenshots)
      ? 'passed'
      : screenshots.some((s) => s.caseId === c.id && s.status === 'failed')
        ? 'failed'
        : 'not_run'
    return { id: c.id, status }
  })
  const coveragePending = suite.companions?.filter(
    (file: string) =>
      !viewports.every((v) =>
        screenshots.some(
          (shot) =>
            shot.width === v.width &&
            shot.height === v.height &&
            shot.status === 'passed' &&
            shot.resources?.includes(file)
        )
      )
  )
  const passed = !incomplete && cases.every((c) => c.status === 'passed')
  if (blocked.size)
    problems.push(`${[...blocked].join('、')} 操作因遮挡中断，先修复点击区域，后续断言须重新验证。`)
  // Keep both viewport diagnoses near the front even when a repeated grid fails.
  const byView = viewports.map((v) =>
    [...grouped].filter(([, views]) => [...views][0].startsWith(`${v.name}/`))
  )
  function processQueue(queue: [string, Set<string>][]) {
    if (!queue.length) return
    const [message, views] = required(queue.shift(), 'view')
    const labels = [...views]
    problems.push(
      `${labels.slice(0, 2).join('、')}${labels.length > 2 ? ` 等${labels.length}处` : ''} · ${message}`
    )
  }
  while (byView.some((q) => q.length))
    for (const queue of byView) {
      processQueue(queue)
    }
  const detail = feedbackLines(problems) || node?.detail
  function resolveImagesResultCases() {
    return {
      images,
      result: {
        cases,
        screenshots,
        ...(!passed && !incomplete && presentation && grouped.size > 0 && !state.project.live
          ? { presentationFailure: true, layoutOnly: onlyLayout }
          : {}),
        ...(coveragePending && { coveragePending }),
        tests: cases.length,
        status: passed ? 'passed' : 'failed',
        exitCode: passed ? 0 : 1,
        testHash: suiteHash(suite.cases, suite.source),
        detail,
        failure: !passed && !incomplete && detail ? { paths: [...paths], summary: detail } : undefined,
      },
    }
  }
  return resolveImagesResultCases()
}
