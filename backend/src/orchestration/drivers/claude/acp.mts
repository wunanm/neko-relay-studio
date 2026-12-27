import { lstat, mkdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import type { TrustedAcp } from '../shared/acpTurns.mts'
import path from 'node:path'
// Detection is passive. Only the host can opt in to launching a separately
// installed adapter. Ignore cwd, network paths, shell wrappers and project bins.
export async function installedClaudeAdapter(env: NodeJS.ProcessEnv) {
  const explicit = env.NEKO_CLAUDE_ACP_EXECUTABLE
  const name = process.platform === 'win32' ? 'claude-agent-acp.exe' : 'claude-agent-acp'
  const dirs = [path.join(os.homedir(), '.local', 'bin'), ...(env.PATH ?? '').split(path.delimiter)]
  const candidates = explicit
    ? [explicit]
    : dirs.filter((d) => path.isAbsolute(d)).map((d) => path.join(d, name))
  for (const file of candidates) {
    if (
      !path.isAbsolute(file) ||
      /^[\\/]{2}/.test(file) ||
      path.dirname(file) === process.cwd() ||
      (process.platform === 'win32' && !/\.exe$/i.test(file))
    )
      continue
    if ((await lstat(file).catch(() => undefined))?.isFile()) return file
  }
}
export async function detectAcp(
  exe: string,
  env: NodeJS.ProcessEnv,
  environment: (cwd: string) => NodeJS.ProcessEnv,
  trusted?: TrustedAcp
) {
  const file = trusted?.adapter?.file ?? (await installedClaudeAdapter(env))
  if (!file || (!trusted?.adapter && !env.NEKO_CLAUDE_ACP_EXECUTABLE && env.NEKO_CLAUDE_ACP !== '1')) return
  return {
    modes: trusted?.files ? (['relay', 'native'] as const) : trusted ? (['relay'] as const) : undefined,
    async prepare(cwd: string, mode?: 'native' | 'relay') {
      await trusted?.verify()
      if (mode && !trusted?.adapter) throw Error('未获授权的 ACP 工具模式。')
      const dir = path.join(cwd, '.claude')
      await mkdir(dir)
      const deny = [
        'Bash',
        'Read',
        'Edit',
        'Write',
        'Glob',
        'Grep',
        'WebSearch',
        'WebFetch',
        'Task',
        'Agent',
        'Skill',
        'PowerShell',
        'NotebookEdit',
        'ToolSearch',
        ...(!mode ? ['mcp__*'] : []),
      ]
      const allow =
        mode === 'relay'
          ? ['mcp__neko__submit_relay']
          : mode === 'native'
            ? ['mcp__neko__read_text_file', 'mcp__neko__write_text_file']
            : []
      const settings = { permissions: { deny, allow }, disableAllHooks: true }
      await writeFile(path.join(dir, 'settings.json'), JSON.stringify(settings), { flag: 'wx' })
      return {
        file,
        args: trusted?.adapter?.entry ? [trusted.adapter.entry] : [],
        fileServer: mode === 'native',
        sessionMeta: {
          disableBuiltInTools: true,
          claudeCode: {
            options: {
              tools: [],
              settingSources: [],
              allowedTools: allow,
              disallowedTools: deny,
              strictMcpConfig: true,
              allowDangerouslySkipPermissions: false,
              persistSession: false,
              settings,
              promptSuggestions: false,
              maxTurns: mode === 'native' ? 12 : mode === 'relay' ? 3 : 1,
            },
          },
        },
        env: { ...environment(cwd), CLAUDE_CODE_EXECUTABLE: exe, CLAUDE_AGENT_ACP_PROTOCOL: 'v1' },
      }
    },
  }
}
