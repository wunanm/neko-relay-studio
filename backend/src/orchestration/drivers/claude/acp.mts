import { lstat, mkdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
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
  environment: (cwd: string) => NodeJS.ProcessEnv
) {
  const file = await installedClaudeAdapter(env)
  if (!file || (!env.NEKO_CLAUDE_ACP_EXECUTABLE && env.NEKO_CLAUDE_ACP !== '1')) return
  return {
    async prepare(cwd: string) {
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
        'mcp__*',
      ]
      await writeFile(
        path.join(dir, 'settings.json'),
        JSON.stringify({ permissions: { deny }, disableAllHooks: true }),
        { flag: 'wx' }
      )
      return {
        file,
        args: [],
        env: { ...environment(cwd), CLAUDE_CODE_EXECUTABLE: exe, CLAUDE_AGENT_ACP_PROTOCOL: 'v1' },
      }
    },
  }
}
