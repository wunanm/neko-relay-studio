import { createHash } from 'node:crypto'
import { isBuiltin } from 'node:module'
import path from 'node:path'
import {
  type CompanionStamp,
  companionModuleLimit,
  excludedPath,
  validCompanionModule,
} from '../../../packages/protocol/index.mts'
import type { JobRecord } from '../contracts.mjs'
import { readRegularFileBounded } from '../security/safeFs.mts'
import { channelFileAllowed, singleFileLimit } from '../workspaceFilePolicy.mts'
import { browserCompiler } from './formatChecks.mts'
import { safeReconPath } from './recon.mts'

type Options = { protectedPaths?: string[] }
type Syntax = {
  type: string
  name?: string
  source?: { value?: string }
  importKind?: string
  specifiers?: { importKind?: string }[]
}
type Parser = {
  babelParse(body: string, options: object): unknown
  walk(tree: unknown, visitor: { enter(node: Syntax): void }): void
}

const byteLimit = 512 * 1024
export const testDigest = (body: string) => createHash('sha256').update(body).digest('hex')

export async function readTest(root: string, file: string, options: Options, limit = singleFileLimit) {
  const buffer = await readRegularFileBounded(root, file, options, Math.min(limit, singleFileLimit))
  if (buffer.includes(0)) throw Error('测试文件无效')
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer)
}

function outside(message: string): never {
  throw Object.assign(new Error(message), { code: 'COMPANION_SCOPE', status: 403 })
}

// An additional module must be an explicit ESM dependency of the selected
// test. No runtime resolution, re-exports, generated files or recursive reads.
// The isolated runner still enforces its own independent file and network limits.
async function imports(body: string) {
  const parser = (await browserCompiler()) as Parser
  const names = new Set<string>()
  try {
    const tree = parser.babelParse(body, { sourceType: 'module', plugins: ['typescript'] })
    parser.walk(tree, {
      enter(node) {
        if (node.type === 'ImportDeclaration') {
          if (
            node.importKind === 'type' ||
            (node.specifiers?.length && node.specifiers.every((s) => s.importKind === 'type'))
          )
            return
          const value = node.source?.value
          if (!value) outside('无法核对测试依赖。')
          if (!isBuiltin(value)) names.add(value)
        } else if (
          node.source ||
          node.type === 'Import' ||
          node.type === 'ImportExpression' ||
          node.type === 'TSImportEqualsDeclaration' ||
          (node.type === 'Identifier' &&
            ['require', 'createRequire', 'getBuiltinModule'].includes(node.name ?? ''))
        )
          outside('仅支持直接静态导入，不能确认动态加载或重新导出的测试依赖。')
      },
    })
  } catch {
    outside('无法核对导入范围。请选择只使用直接静态导入的独立测试及模块。')
  }
  return names
}

function relativePath(test: string, specifier: string) {
  const dir = path.posix.dirname(test)
  const name = path.posix.join(dir, specifier)
  const rel = path.posix.relative(dir, name)
  const request = rel.startsWith('../') ? rel : `./${rel}`
  if (
    specifier !== request ||
    !validCompanionModule(name) ||
    !safeReconPath(name) ||
    !channelFileAllowed(name)
  )
    outside('测试依赖必须是已有的普通 JS 或 TS 文件，使用明确的项目内相对路径和扩展名。')
  return name
}

async function directModules(task: JobRecord, test: string, body: string) {
  const { planning, project } = task.orchestration
  const files = planning.files ?? []
  const refs = planning.references ?? []
  const names: string[] = []
  let targets = 0
  for (const specifier of await imports(body)) {
    const file = relativePath(test, specifier)
    if (excludedPath(file, planning.forbiddenPaths ?? [])) outside('测试导入了本次禁用的文件。')
    if (files.includes(file)) targets++
    else if (!refs.includes(file)) {
      if (
        excludedPath(file, [
          ...files,
          ...refs,
          ...names,
          ...(project?.files ?? []),
          ...(project?.references ?? []),
        ])
      )
        outside('测试依赖和项目范围重叠或存在路径别名。')
      names.push(file)
      if (names.length > companionModuleLimit) outside('测试直接依赖过多，请改选独立单测。')
    }
  }
  if (targets !== 1) outside('请在需求里明确点名所选测试直接导入的一个实现文件。')
  return names
}

// Read only for an explicit desktop opt-in or a matching pinned manifest.
// Persist paths and digests, never the local-only module bodies.
export async function companionModules(
  task: JobRecord,
  test: CompanionStamp,
  body: string,
  options: Options,
  preview: boolean
) {
  const names = await directModules(task, test.path, body)
  if (
    !preview &&
    (test.modules?.length !== names.length || names.some((name, i) => test.modules?.[i].path !== name))
  )
    outside('测试依赖范围已变化。请重新核对计划。')
  let left = byteLimit
  const modules: Record<string, string> = {}
  for (const [i, name] of names.entries()) {
    const text = await readTest(task.workspacePath, name, options, left).catch(() => undefined)
    if (text === undefined || (!preview && testDigest(text) !== test.modules?.[i].hash)) {
      if (preview) outside('无法核对已有测试依赖，请检查路径、权限及文件大小。')
      throw Object.assign(new Error('测试依赖已变化或无法核验，请重新确认。'), {
        code: 'WORKSPACE_CHANGED',
        status: 409,
      })
    }
    if ((await imports(text)).size) outside('测试依赖还需加载其他模块。请改选独立测试，不会递归授权。')
    left -= Buffer.byteLength(text)
    modules[name] = text
  }
  return modules
}
