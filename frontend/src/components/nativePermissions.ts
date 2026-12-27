// The picker previews possible writers. Approval lists only the assigned writers.
export function nativePermissions(
  members: string[],
  acp: string[],
  checks: { projectTests?: boolean; pytest?: boolean; python?: boolean }
) {
  const notes: string[] = []
  if (members.some((id) => acp.includes(id)))
    notes.push('ACP 成员仅可通过宿主读写授权的文本文件，不能使用终端、删除、重命名或调用额外 MCP。')
  const shell = []
  if (members.includes('codex')) shell.push('Codex')
  if (members.some((id) => id.startsWith('neko:gemini-'))) {
    if (checks.pytest) notes.push('猫猫使用文件工具，由 Neko 代为编译。')
    else shell.push('猫猫')
  }
  if (shell.length) notes.push(`${shell.join('、')}${shell.at(-1) === 'Codex' ? ' ' : ''}可运行本地命令。`)
  if (members.includes('dsh')) {
    let tests = ''
    if (checks.pytest) tests = '，可调用 pytest'
    else if (!checks.projectTests && !checks.python) tests = '，可试构建和运行指定 Node 测试'
    notes.push(`大肥鱼使用文件工具${tests}，百炼直连每轮请求单独计费。`)
  }
  if (checks.projectTests) notes.push('Neko 在干净副本中统一构建和测试。')
  else if (checks.pytest) notes.push('集成后由 Neko 统一运行 pytest。')
  else if (checks.python) notes.push('Neko 在独立副本中编译并运行函数用例。')
  return notes.join('')
}
