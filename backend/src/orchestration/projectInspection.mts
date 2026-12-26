import { required } from '../required.mjs'
import { hostTools } from './hostTools.mjs'
import { locateTool } from './projectProcess.mjs'
import { opendir } from 'node:fs/promises'
import path from 'node:path'
import { validateWorkspaceFile } from '../handoffBuilder.mjs'
import { exclusion, localDirectory } from './workspace/policy.mjs'
import { detectProject, identifyFile } from './adapterCatalog.mjs'

const maxEntries = 16000,
  maxDirs = 256,
  maxDepth = 8

// Local, read-only and independent of Git. Do not read manifest bodies, load
// configuration/plugins, install dependencies or invoke a project executable.
export async function inspectProject(
  root: string,
  options: { protectedPaths?: string[]; includeOutputs?: string[] } = {},
  host: { browser?: boolean; pythonConfigured?: boolean; pytestConfigured?: boolean } = {}
) {
  const base = await localDirectory(root).catch(() => {
    throw Object.assign(Error('请选择本地普通项目目录。'), { status: 400, code: 'INVALID_WORKSPACE' })
  })
  const queue = [''],
    files: string[] = []
  let entries = 0,
    partial = false
  for (let i = 0; i < queue.length; i++) {
    const dir = queue[i]
    if (dir && !(await validateWorkspaceFile(base, `${dir}neko-inspect-probe`, options).catch(() => null))) {
      partial = true
      continue
    }
    const handle = await opendir(path.join(base, dir)).catch(() => null)
    if (!handle) {
      partial = true
      continue
    }
    const children: string[] = [],
      sources = new Map()
    async function indexProjectEntry(
      entry: { isDirectory: () => unknown; isFile: () => unknown },
      file: string
    ) {
      if (entry.isDirectory()) {
        if (file.split('/').length >= maxDepth) {
          partial = true
          return
        }
        children.push(`${file}/`)
      } else if (entry.isFile()) {
        const hit = identifyFile(file)
        if (!hit) return
        // Validate all manifests. For source-only projects keep a bounded
        // representative per directory and language to avoid thousands of stats.
        function handleSource() {
          if (!sources.has(required(hit, 'hit').id)) sources.set(required(hit, 'hit').id, [])
          sources.get(required(hit, 'hit').id).push(file)
        }
        if (hit.kind === 'source') {
          handleSource()
        } else if (await validateWorkspaceFile(base, file, options).catch(() => null)) files.push(file)
      }
    }
    for await (const entry of handle) {
      if (++entries > maxEntries) {
        partial = true
        break
      }
      const { name } = entry
      if (
        name.startsWith('.') ||
        entry.isSymbolicLink() ||
        /^(?:vendor|venv)$/i.test(name) ||
        exclusion(name, entry.isDirectory(), options.includeOutputs ?? [])
      )
        continue
      const file = dir + name
      await indexProjectEntry(entry, file)
    }
    async function processNames(names: string[]) {
      for (const file of names.sort()) {
        if (await validateWorkspaceFile(base, file, options).catch(() => null)) {
          files.push(file)
          break
        }
      }
    }
    for (const names of sources.values()) {
      await processNames(names)
    }
    if (entries > maxEntries) break
    for (const child of children.sort()) {
      if (queue.length === maxDirs) {
        partial = true
        break
      }
      queue.push(child)
    }
  }
  const report = detectProject(files, host)
  // Detection reports presence only. Preflight resolves the real toolchain
  // in a private directory after the user explicitly selects a mode.
  function processCandidate(candidate: { id: string; tools?: unknown }) {
    const names =
      candidate.id === 'go' ? ['go'] : candidate.id === 'rust' ? ['cargo', 'rustc', 'rustdoc'] : []
    if (!names.length) return
    const tools = hostTools(base)
    candidate.tools = names.map((name) => ({ name, located: !!locateTool(tools, name) }))
  }
  for (const candidate of report.candidates) {
    processCandidate(candidate)
  }
  return {
    ...report,
    partial,
    pythonConfigured: host.pythonConfigured === true,
    ...(host.pytestConfigured && { pytestConfigured: true }),
  }
}
