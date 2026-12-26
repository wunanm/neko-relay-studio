type ReviewedFile = { path: string; value: string; hash: string; beforeHash: string | null; kind: string }
type ReviewState = {
  project: {
    reviewedExtras?: ReviewedFile[]
    files: string[]
    source: Record<string, string>
    test?: string
    live?: unknown
    python?: unknown
    projectTests?: unknown
    pytest?: unknown
  }
  documents: Record<string, string | null>
  planning?: { native?: boolean }
}
import { sha256 as sha } from './workspace/manifest.mjs'

const manifest =
  /(?:^|\/)(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|pyproject\.toml|poetry\.lock|uv\.lock|Cargo\.(?:toml|lock)|go\.(?:sum|mod|work))$/i
const testSource = /(?:^|\/)(?:__tests__|tests?|specs?)\/|\.(?:test|spec)\./i
const safeBody = /\.(?:[cm]?[jt]sx?|css)$/i
const metadata = /\.(?:md|txt|json|toml|ya?ml)$/i

// These files can only be proposed by a frozen native checkpoint. They are
// never handed back as writable paths or used in the host's original checks.
export function reviewKind(file: string) {
  if (manifest.test(file)) return 'dependency'
  if (testSource.test(file) && safeBody.test(file)) return 'test'
  if (metadata.test(file) || /\.config\.[cm]?[jt]s$/i.test(file)) return 'other'
}

function check(ok: unknown) {
  if (!ok)
    throw Object.assign(Error('补充文件与桌面核对的内容不符，请重新审阅。'), {
      status: 409,
      code: 'REVIEW_CHANGED',
    })
}

export function includeExtras(
  state: { project?: { reviewedExtras?: ReviewedFile[] } },
  documents: Record<string, unknown>
) {
  const extras = state.project?.reviewedExtras
  if (!extras) return documents
  for (const { path, hash, value } of extras) {
    check(!Object.hasOwn(documents, path) && typeof value === 'string' && hash === sha(value))
    documents[path] = value
  }
  return documents
}

export function checkExtras(
  state: ReviewState & {
    project: { baseline: Record<string, string | null>; references: string[] }
    policy: { automation?: { autoDeliver?: boolean } }
    plan: { strategy: string; nodes: { writeScope: string[] }[] }
  },
  confirmations: { path: string; hash: string }[],
  actor: string,
  plan: boolean
) {
  const extras = state.project.reviewedExtras
  if (!extras) return
  if (
    actor !== 'desktop' ||
    !Array.isArray(confirmations) ||
    confirmations.length !== extras.length ||
    !extras.every(
      ({ path, hash }: { path: string; hash: string }, index: number) =>
        confirmations[index]?.path === path && confirmations[index]?.hash === hash
    )
  )
    throw Object.assign(Error('请在桌面逐项核对测试、依赖与其他补充文件。'), {
      status: 403,
      code: 'EXTRA_CONSENT',
    })
  check(state.planning?.native && !state.policy.automation?.autoDeliver && state.plan.strategy === 'team')
  for (const file of extras) {
    check(
      file.kind === reviewKind(file.path) &&
        sha(file.value) === file.hash &&
        state.project.baseline[file.path] === file.beforeHash &&
        state.project.files.includes(file.path) &&
        !state.plan.nodes.some((n) => n.writeScope.includes(file.path)) &&
        file.path !== state.project.test &&
        !state.project.references.includes(file.path)
    )
    if (!plan) check(state.documents?.[file.path] === file.value)
  }
}

// Preserve the exact test, package scope and entry points the user authorized.
// Supplemental test files get static checks only and never supply pass evidence.
export function acceptanceView<T extends ReviewState>(state: T): T {
  const p = state.project,
    extras = p.reviewedExtras
  if (!extras) return state
  check(state.planning?.native && !p.live && !p.python && !p.projectTests && !p.pytest)
  const names = new Set(extras.map((f: { path: string }) => f.path))
  const documents = { ...state.documents },
    source = { ...p.source }
  for (const file of extras) {
    check(file.hash === sha(file.value) && documents[file.path] === file.value && file.path !== p.test)
    delete documents[file.path]
    delete source[file.path]
  }
  return { ...state, documents, project: { ...p, source, files: p.files.filter((f) => !names.has(f)) } }
}
