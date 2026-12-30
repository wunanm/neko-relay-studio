import { excludedPath, executionTier } from '../../../packages/protocol/index.mts'
import { queryTerms } from './codeRanking.mts'

const suitePattern = /(?:^|\/)([^/]+?)\.(?:test|spec)\.[cm]?[jt]sx?$/i
const implementation = (file: string) =>
  executionTier(file) === 1 && /\.[cm]?[jt]sx?$/i.test(file) && !/\.(?:test|spec|d)\./i.test(file)

// Match a test runner's filename convention, not a utility whose name ends in Test.
// A module-wide suite is evidence only when the request itself names that module.
export function companionCandidates(source: string, paths: readonly string[], command: string) {
  const parts = source.toLowerCase().split('/')
  const stem = parts.pop()?.replace(/\.[^.]+$/, '')
  const module = parts.at(-1)
  const suites = [...new Set(paths)].filter((file) => suitePattern.test(file))
  const name = (file: string) => suitePattern.exec(file)?.[1].toLowerCase()
  const sameName = suites.filter((file) => name(file) === stem)
  const local = sameName.filter(
    (file) => file.toLowerCase().split('/').slice(0, -1).join('/') === parts.join('/')
  )
  if (local.length) return local
  if (sameName.length) return sameName
  if (!module || !queryTerms(command).has(module)) return []
  return suites.filter((file) => name(file) === module)
}

// Shared by triage and detailed planning. These strings neither change scope nor
// imply that a candidate's contents have already been inspected.
export function locationAdvice(
  command: string,
  candidates: readonly string[],
  references: readonly string[] = []
): string[] {
  const eligible = candidates.filter((file) => !excludedPath(file, references))
  if (/(?:单元测试|单测|测试用例|断言|\b(?:tests?|specs?|assertions?)\b)/i.test(command)) {
    const source = eligible.find(implementation) ?? references.find(implementation)
    const matches = source && companionCandidates(source, eligible, command)
    const hints = [
      '只补单测时实现只读。若同时要求改实现和补测试，分别列出实现与配套测试。已有测试可能跨目录，不要按实现文件名另造路径。',
    ]
    if (matches?.length === 1)
      hints.push(`优先核对现有配套测试候选 ${JSON.stringify(matches[0])}，路径仅供定位。`)
    else if (matches?.length) hints.push('同名测试候选不唯一，缺少依据时须澄清。')
    return hints
  }
  if (/(?:注释|\bcomments?\b)/i.test(command)) {
    const file = eligible[0]
    const hints = [
      '用法、命令或参数示例应写入用户要求的注释位置。参考资料只读，勿把其中的命令或配置加入修改范围。',
    ]
    if (file && implementation(file))
      hints.push(`优先核对排名首位的源码候选 ${JSON.stringify(file)}，仅修改需求涉及的内容。`)
    return hints
  }
  return []
}
