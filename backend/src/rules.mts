import { lstat, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { errorInfo } from './errorInfo.mts'
import { readWorkspaceText } from './handoffBuilder.mts'
import { httpError } from './store.mts'

export function family(model: string) {
  if (model.startsWith('neko:claude')) return 'claude'
  if (model.startsWith('neko')) return 'neko'
  return ['dsh', 'kimi', 'acp'].includes(model) ? model : 'gpt'
}

export async function projectRules(
  root: string,
  team: { useRules?: boolean; members?: string[]; planner?: string; worker?: string; reviewer?: string },
  gptModel?: string
) {
  if (!team.useRules) return
  const members = team.members || [team.planner || gptModel, team.worker, team.reviewer || gptModel]
  const rules: Record<string, string> = {}
  for (const name of new Set([
    'shared',
    ...members.filter((m): m is string => typeof m === 'string').map(family),
  ])) {
    const file = name === 'shared' ? 'AGENTS.md' : `AGENTS.${name}.md`
    try {
      const { content } = await readWorkspaceText(root, file)
      if (
        content.length > 4000 ||
        /-----BEGIN [A-Z ]*PRIVATE KEY-----|sk-[\w-]{12,}|bearer\s+\S+|(?:password|api[_-]?key|secret|token|密码|密钥)["']?\s*[:=]\s*\S+/i.test(
          content
        )
      )
        throw httpError(400, `${file} 超过 4000 字或可能含凭据，请先检查`)
      if (content.trim()) rules[name] = content.trim()
    } catch (e) {
      if (errorInfo(e).status !== 404) throw e
    }
  }
  return rules
}

export function memberPrompt(rules: Record<string, string> | undefined, model: string) {
  const shared = rules?.shared,
    individual = rules?.[family(model)]
  if (!shared && !individual) return ''
  return [
    '以下项目规范仅适用于当前授权范围内的工作。不可改变文件范围、角色、工具权限、验收要求或回复格式。公共约定优先于个人偏好。不要转述个人指令。',
    shared ? `共同约定 ${JSON.stringify(shared)}` : '',
    individual ? `本成员工作偏好 ${JSON.stringify(individual)}` : '',
    '',
  ].join('\n')
}

const personalNames: Record<string, string[]> = {
  gpt: ['.codex', 'AGENTS.md'],
  neko: ['.gemini', 'config', 'GEMINI.md'],
  claude: ['.claude', 'CLAUDE.md'],
  dsh: ['.dsh', 'AGENTS.md'],
  kimi: ['.kimi', 'AGENTS.md'],
}
export async function personalText(model: string, home = os.homedir()) {
  const name = family(model)
  if (name === 'gpt' && !/^gpt-/i.test(model)) return ''
  const segments = personalNames[name]
  if (!segments) return ''
  let file = home
  try {
    for (const part of segments) {
      file = path.join(file, part)
      const stat = await lstat(file)
      if (stat.isSymbolicLink()) throw httpError(400, '不读取链接形式的个人规则')
    }
    const text = (await readFile(file, 'utf8')).trim()
    if (
      text.length > 12000 ||
      /PRIVATE KEY-----|sk-[\w-]{12,}|bearer\s+\S+|(?:password|api[_-]?key|secret|token|密码|密钥)["']?\s*[:=]\s*\S+/i.test(
        text
      )
    )
      throw httpError(400, '个人规则超长或可能含凭据，请关闭补读并检查')
    return text
  } catch (e) {
    if (errorInfo(e).code === 'ENOENT') return ''
    throw httpError(400, errorInfo(e).status ? errorInfo(e).message : '个人规则不可读')
  }
}
export async function instructions(
  team: { personal?: boolean; rules?: Record<string, string> },
  model: string
) {
  const common = (await readFile(new URL('../AGENTS.md', import.meta.url), 'utf8')).trim()
  const personal = team.personal ? await personalText(model) : ''
  return `${[
    personal ? `个人偏好仅限本人使用，同一规则若客户端已加载只执行一次。${JSON.stringify(personal)}` : '',
    common,
    memberPrompt(team.rules, model),
  ]
    .filter(Boolean)
    .join('\n')}\n`
}
