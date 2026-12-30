import path from 'node:path'
import { excludedPath, executionTier, pathKey } from '../../../packages/protocol/index.mts'
import type { JobState } from '../contracts.mjs'
import { channelFileAllowed } from '../workspaceFilePolicy.mts'
import type { nativeBuildAccess } from './exploration.mts'
import { browserCompiler } from './formatChecks.mts'
import { sha256 } from './workspace/manifest.mts'

export type DeclarationAccess = ReturnType<typeof nativeBuildAccess>

type Parser = {
  babelParse(
    text: string,
    options: object
  ): {
    program: { body: { type: string; source?: { value: string } }[] }
  }
}

// Take only syntax-level imports from the approved original. In particular,
// import-like text in a comment, dynamic imports and new draft paths grant no access.
export async function specifiers(file: string, source: string): Promise<string[]> {
  const parser = (await browserCompiler()) as Parser
  const plugins = ['typescript']
  if (/x$/i.test(file)) plugins.push('jsx')
  try {
    const ast = parser.babelParse(source, { sourceType: 'unambiguous', plugins })
    return ast.program.body.flatMap((node) =>
      node.source &&
      ['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration'].includes(node.type)
        ? [node.source.value]
        : []
    )
  } catch {
    // Keep unsupported syntax for tsc. Never guess an import by matching source text.
    return []
  }
}

// Only use a bundled tool's API for existing, type-only references. An
// executable import must not look installed just because the host ships it.
export async function compilerApiUse(file: string, source: string) {
  if (!source.includes('esbuild') && !source.includes('\\')) return 'none'
  const parser = (await browserCompiler()) as Parser
  const plugins = ['typescript']
  if (/x$/i.test(file)) plugins.push('jsx')
  let used = false
  try {
    const { program } = parser.babelParse(source, { sourceType: 'unambiguous', plugins })
    const stack: unknown[] = [program]
    while (stack.length) {
      const value = stack.pop()
      if (!value || typeof value !== 'object') continue
      const node = value as Record<string, unknown>
      for (const [field, child] of Object.entries(node)) {
        if (!child || typeof child !== 'object') continue
        const literal = child as { type?: string; value?: string }
        if (literal.type === 'StringLiteral' && literal.value === 'esbuild') {
          if (
            (node.type === 'TSImportType' && field === 'argument') ||
            (field === 'source' && (node.importKind === 'type' || node.exportKind === 'type'))
          )
            used = true
          else return 'unknown'
        } else if (field !== 'loc' && field !== 'extra') stack.push(child)
      }
    }
  } catch {
    return 'unknown'
  }
  return used ? 'type' : 'none'
}

function candidates(importer: string, specifier: string) {
  if (!/^\.{1,2}\//.test(specifier) || /[\\%?#:]/.test(specifier)) return
  const tail = specifier.replace(/^(?:\.\/|(?:\.\.\/)+)/, '')
  if (!channelFileAllowed(tail)) return
  const module = path.posix.join(path.posix.dirname(importer), specifier)
  const sibling = /^\.\/[^/]+$/.test(specifier)
  // Match the direct sibling boundary used by the local integration build.
  // Do not follow directories, package metadata or imports of these siblings.
  if (sibling && !path.posix.extname(module))
    return { module, files: [`${module}.ts`, `${module}.tsx`, `${module}.d.ts`], prefer: [] }
  if (/\.d\.[cm]?ts$/.test(module) || (sibling && /\.(?:[cm]?ts|tsx)$/.test(module)))
    return { module, files: [module], prefer: [] }
  const match = /^(.*)\.([cm]?)js$/.exec(module)
  if (!match) return
  const [, base, variant] = match
  const prefer = variant ? [`${base}.${variant}ts`] : [`${base}.ts`, `${base}.tsx`]
  const declaration = `${base}.d.${variant}ts`
  // Only .js has sibling TS aliases in the integration build. Elsewhere
  // an existing implementation still blocks fallback to its declaration.
  if (sibling && !variant) return { module, files: [...prefer, declaration], prefer: [] }
  return { module, files: [declaration], prefer }
}

function approvedCandidates(input: string, specifier: string, denied: string[], staged: Set<string>) {
  const target = candidates(input, specifier)
  if (!target) return
  const { module, files, prefer } = target
  if (prefer.some((name) => staged.has(pathKey(name)))) return
  if (!channelFileAllowed(module) || excludedPath(module, denied)) return
  if (path.posix.extname(module) && executionTier(module) !== 1) return
  // Check aliases together. Never substitute a lower priority file to
  // resolve a forbidden name or shadow an excluded implementation.
  if (
    [...files, ...prefer].some(
      (name) => executionTier(name) !== 1 || !channelFileAllowed(name) || excludedPath(name, denied)
    )
  )
    return
  return target
}

// These extra bytes stay in the host's two compiler directories only. Never
// append them to project.source, the conversation, or the returned diagnostics.
export async function typeDeclarations(
  state: JobState,
  files: string[],
  local?: DeclarationAccess,
  signal?: AbortSignal
) {
  const added = new Map<string, string>()
  if (!local) return added
  const { project, planning } = state
  const denied = planning.forbiddenPaths ?? []
  const inputs = [...(project.references ?? []), ...files.filter((f) => project.files.includes(f))]
  const staged = new Set([...inputs, ...project.files].map(pathKey))
  const probes = new Set<string>()
  let budget = 1024 * 1024
  function reserve(bytes: number) {
    if (budget < bytes) return false
    budget -= bytes
    return true
  }
  for (const input of inputs) {
    signal?.throwIfAborted()
    const source = project.source[input]
    if (!/\.[cm]?[jt]sx?$/i.test(input) || typeof source !== 'string' || excludedPath(input, denied)) continue
    const hash = sha256(source)
    if (hash !== project.baseline[input]) throw Error('源码与基线不一致')
    for (const specifier of await specifiers(input, source)) {
      const target = approvedCandidates(input, specifier, denied, staged)
      if (!target) continue
      for (const [index, file] of target.files.entries()) {
        signal?.throwIfAborted()
        if (probes.size >= 64 || !budget) return added
        const key = pathKey(file)
        if (staged.has(key)) break
        if (probes.has(key)) continue
        probes.add(key)
        const earlier = [...target.prefer, ...target.files.slice(0, index)]
        const body = await local.read(file, { input, hash, prefer: earlier, reserve })
        if (body === undefined) continue
        added.set(file, body)
        staged.add(key)
        break
      }
    }
  }
  return added
}
