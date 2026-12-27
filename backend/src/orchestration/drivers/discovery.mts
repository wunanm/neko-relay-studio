import { stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { runtimePaths } from '../../localPaths.mts'

const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
const dirs = (process.env.PATH || '')
  .split(path.delimiter)
  .filter((x) => path.isAbsolute(x) && !x.startsWith('\\\\'))
async function find(names: string[], extra: string[] = []) {
  for (const file of [...extra, ...dirs.flatMap((d) => names.map((n) => path.join(d, n)))])
    if ((await stat(file).catch(() => null))?.isFile()) return file
}
export async function agents() {
  const [codex, neko, desktop, others] = await Promise.all([
    find(process.platform === 'win32' ? ['codex.exe', 'codex.cmd'] : ['codex']),
    runtimePaths.agy,
    find([], [path.join(local, 'Programs/antigravity/resources/bin/language_server.exe')]),
    Promise.all(
      ['claude', 'gemini', 'opencode', 'ollama', 'qwen', 'aider', 'cursor-agent', 'kiro-cli', 'copilot'].map(
        async (n) =>
          (await find(process.platform === 'win32' ? [`${n}.exe`, `${n}.cmd`, `${n}.bat`] : [n], [
            path.join(os.homedir(), '.local/bin', process.platform === 'win32' ? `${n}.exe` : n),
          ]))
            ? n
            : null
      )
    ),
  ])
  return { codex: !!codex, neko: !!neko, desktop: !!desktop, others: others.filter(Boolean) }
}
