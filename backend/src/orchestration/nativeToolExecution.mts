type ToolArguments = {
  index: number
  path: string
  prefix?: string
  to: string
  content: string
  line?: number
  lines?: number
  query: string
  position: string
  before: string
  after: string
  [name: string]: string | number | undefined
}
type ToolExecution = {
  local?: ReturnType<typeof import('./exploration.mts').nativeBuildAccess>
  root: string
  policy: { includeOutputs: string[]; protectedPaths: string[] }
  assigned: string[]
  test?: string
  testHash?: string | null
  signal: AbortSignal
  buildInputs: string[]
  invokeMcp?: (index: number) => unknown
  pytest?: () => unknown
  operations?: { from: string; to?: string; kind: string }[]
}

import { execFile } from 'node:child_process'
import { copyFile, mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { errorInfo } from '../errorInfo.mts'
import { validateWorkspaceFile } from '../handoffBuilder.mts'
import { required } from '../required.mts'
import { fishTools, integer, kind, requireValid } from './drivers/bailian/tools.mts'
import { buildModules } from './moduleBuild.mts'
import { sha256 } from './workspace/manifest.mts'
import { scanWorkspace } from './workspace/nativePool.mts'
import { checkName, exclusion } from './workspace/policy.mts'
export async function executeNativeTool(
  name: string,
  a: ToolArguments,
  {
    root,
    policy,
    assigned,
    test,
    testHash,
    signal,
    buildInputs,
    local,
    invokeMcp,
    pytest,
    operations = [],
  }: ToolExecution
) {
  const definition: { properties: Record<string, { type: string }>; required: string[] } | undefined =
    name === 'mcp_call' && a?.index !== undefined
      ? { properties: { index: integer }, required: ['index'] }
      : fishTools.find((t) => t.function.name === name)?.function.parameters
  requireValid(definition && a && typeof a === 'object' && !Array.isArray(a))
  for (const k of Object.keys(a)) {
    const value = a[k]
    requireValid(
      Object.hasOwn(required(definition, 'definition').properties, k) &&
        (required(definition, 'definition').properties[k].type === 'string'
          ? typeof value === 'string'
          : typeof value === 'number' && Number.isSafeInteger(value) && value >= 1)
    )
  }
  requireValid(required(definition, 'definition').required.every((k) => Object.hasOwn(a, k)))
  if (name === 'run_test' && pytest) return pytest()
  if (name === 'mcp_call') {
    requireValid(typeof invokeMcp === 'function')
    return invokeMcp(a.index)
  }
  if (name === 'build') {
    return compileInputs(root, policy, buildInputs, operations, assigned, signal, local)
  }
  if (name === 'list_files') {
    const m = await scanWorkspace(root, { ...policy, signal })
    return Object.entries<{ size: number }>(m.files)
      .filter(([p]) => p.startsWith(a.prefix ?? ''))
      .slice(0, 100)
      .map(([p, f]) => [p, f.size])
  }
  const file = name === 'run_test' ? test : a.path
  requireValid(
    typeof file === 'string' &&
      file.split('/').every((part: string, i: number, parts: string[]) => {
        checkName(part)
        return part && !exclusion(part, i < parts.length - 1, policy.includeOutputs)
      })
  )
  const { absolute, relative } = await validateWorkspaceFile(root, file, policy)
  requireValid(
    relative === file &&
      !policy.protectedPaths.some((p) => absolute.toLowerCase().startsWith(p.toLowerCase() + path.sep))
  )
  if (kind[name] === 'edit' && !assigned.includes(file)) throw Error('WRITE_OUT_OF_SCOPE')
  if (name === 'rename_file' || name === 'delete_file') {
    const op = operations.find((o) => o.from === file && `${o.kind}_file` === name)
    requireValid(op)
    if (required(op, 'op').to) {
      requireValid(a.to && assigned.includes(a.to) && a.to === required(op, 'op').to)
      const dest = await validateWorkspaceFile(root, a.to, policy)
      requireValid(
        dest.relative === a.to &&
          !policy.protectedPaths.some((p) =>
            dest.absolute.toLowerCase().startsWith(p.toLowerCase() + path.sep)
          )
      )
      await mkdir(path.dirname(dest.absolute), { recursive: true })
      await copyFile(absolute, dest.absolute, 1)
    }
    await unlink(absolute)
    return { removed: file, ...(required(op, 'op').to && { movedTo: required(op, 'op').to }) }
  }
  if (name === 'write_file' || name === 'submit_file') {
    if (name === 'submit_file') requireValid(assigned.length === 1 && a.content.trim())
    requireValid(Buffer.byteLength(a.content) <= 256 * 1024 && !a.content.includes('\0'))
    await mkdir(path.dirname(absolute), { recursive: true })
    await writeFile(absolute, a.content, { signal })
    return {
      saved: file,
      bytes: Buffer.byteLength(a.content),
      ...(name === 'submit_file' && { submitted: true }),
    }
  }

  return editOrInspect({ absolute, file, name, a, signal, root, testHash, buildInputs })
}
async function compileInputs(
  root: string,
  policy: { includeOutputs: string[]; protectedPaths: string[] },
  buildInputs: string[],
  operations: { from: string }[],
  assigned: string[],
  signal: AbortSignal,
  local?: ToolExecution['local']
) {
  const sources = Object.create(null)
  let size = 0
  for (const f of buildInputs) {
    const { absolute, relative } = await validateWorkspaceFile(root, f, policy)
    requireValid(relative === f)
    const data = await readFile(absolute, { signal }).catch((e) => {
      if (e.code === 'ENOENT' && operations.some((op: { from: unknown }) => op.from === f)) return null
      throw e
    })
    if (!data) continue
    size += data.length
    requireValid(size <= 2 * 1024 * 1024 && !data.includes(0) && Buffer.from(data.toString()).equals(data))
    sources[f] = data.toString()
  }
  const built = await buildModules(sources, assigned, signal, { local })
  return {
    passed: built.status === 'passed',
    compiler: built.compiler,
    outputs: built.outputs?.length,
    external: built.external?.slice(0, 12),
    detail: built.failure?.summary ?? built.detail,
  }
}

async function editOrInspect({
  absolute,
  file,
  name,
  a,
  signal,
  root,
  testHash,
  buildInputs,
}: {
  absolute: string
  file: string
  name: string
  a: ToolArguments
  signal: AbortSignal
  root: string
  testHash?: string | null
  buildInputs: string[]
}) {
  const data = await readFile(absolute, { signal })
  requireValid(
    data.length <= 2 * 1024 * 1024 && !data.includes(0) && Buffer.from(data.toString()).equals(data)
  )
  const text = data.toString()
  if (name === 'read_file') {
    const start = (a.line ?? 1) - 1
    const lines = text.split('\n'),
      chunk = lines.slice(start, start + Math.min(a.lines ?? 70, 120)).join('\n')
    return {
      line: start + 1,
      totalLines: lines.length,
      text: chunk.slice(0, 6000),
      ...(chunk.length > 6000 && { truncated: true }),
    }
  }
  if (name === 'search') {
    requireValid(a.query.length > 0)
    const matches = []
    for (const [i, line] of text.split('\n').entries()) {
      const at = line.indexOf(a.query)
      if (at >= 0) matches.push({ line: i + 1, text: line.slice(Math.max(0, at - 60), at + 120) })
      if (matches.length === 6) break
    }
    return matches
  }
  if (name === 'insert_edge') {
    requireValid(['start', 'end'].includes(a.position) && a.content.trim() && !a.content.includes('\0'))
    const bom = text.startsWith('\uFEFF') ? '\uFEFF' : ''
    const insert = a.content.replace(/\r?\n/g, text.includes('\r\n') ? '\r\n' : '\n')
    const value = a.position === 'end' ? text + insert : bom + insert + text.slice(bom.length)
    requireValid(Buffer.byteLength(value) <= 256 * 1024)
    await writeFile(absolute, value, { signal })
    return { saved: file, position: a.position, bytes: Buffer.byteLength(value) }
  }
  if (name === 'replace' || name === 'submit_replace') {
    requireValid(a.before && text.includes(a.before) && text.indexOf(a.before) === text.lastIndexOf(a.before))
    const value = text.replace(a.before, () => a.after)
    requireValid(Buffer.byteLength(value) <= 256 * 1024 && !value.includes('\0'))
    await writeFile(absolute, value, { signal })
    return {
      saved: file,
      bytes: Buffer.byteLength(value),
      ...(name === 'submit_replace' && { submitted: true }),
    }
  }
  requireValid(/\.[cm]?js$/i.test(file))

  return runCheck({ name, testHash, data, absolute, buildInputs, root, signal })
}
async function runCheck({
  name,
  testHash,
  data,
  absolute,
  buildInputs,
  root,
  signal,
}: {
  name: string
  testHash?: string | null
  data: Buffer
  absolute: string
  buildInputs: string[]
  root: string
  signal: AbortSignal
}) {
  if (name === 'run_test') requireValid(testHash && testHash === sha256(data))
  const args =
    name === 'check_js'
      ? ['--check', absolute]
      : [
          ...(buildInputs?.some((f: string) => /\.[cm]?ts$/i.test(f)) ? ['--experimental-strip-types'] : []),
          '--permission',
          `--allow-fs-read=${root}`,
          '--test-reporter=tap',
          absolute,
        ]
  try {
    const { stdout } = await promisify(execFile)(process.execPath, args, {
      cwd: root,
      signal,
      windowsHide: true,
      timeout: 20000,
      maxBuffer: 256 * 1024,
      env: { SystemRoot: process.env.SystemRoot, ELECTRON_RUN_AS_NODE: '1' },
    })
    return {
      passed: name === 'check_js' || /^# pass [1-9]/m.test(stdout),
      output: stdout
        .split('\n')
        .filter((line) => /^# (pass|fail)|^not ok/.test(line))
        .join('\n')
        .slice(-320),
    }
  } catch (e) {
    signal?.throwIfAborted()
    return {
      passed: false,
      output: String(errorInfo(e).stderr || errorInfo(e).stdout || errorInfo(e).code)
        .replaceAll(root, '.')
        .slice(-900),
    }
  }
}
