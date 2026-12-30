import { stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { runtimePaths } from '../../localPaths.mts'

const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
const dirs = new Set(
  (process.env.PATH || '').split(path.delimiter).filter((x) => path.isAbsolute(x) && !x.startsWith('\\\\'))
)

async function isFile(file: string) {
  return (await stat(file).catch(() => null))?.isFile() ?? false
}

async function available(names: string[], extra?: string) {
  if (extra && (await isFile(extra))) return true
  for (const dir of dirs) {
    for (const name of names) if (await isFile(path.join(dir, name))) return true
  }
  return false
}

export async function desktopCliStatus() {
  const codex = await available(process.platform === 'win32' ? ['codex.exe', 'codex.cmd'] : ['codex'])
  return { codex, neko: !!runtimePaths.agy }
}

export async function agents() {
  const [cli, desktop, others] = await Promise.all([
    desktopCliStatus(),
    isFile(path.join(local, 'Programs/antigravity/resources/bin/language_server.exe')),
    Promise.all(
      ['claude', 'gemini', 'opencode', 'ollama', 'qwen', 'aider', 'cursor-agent', 'kiro-cli', 'copilot'].map(
        async (n) =>
          (await available(
            process.platform === 'win32' ? [`${n}.exe`, `${n}.cmd`, `${n}.bat`] : [n],
            path.join(os.homedir(), '.local/bin', process.platform === 'win32' ? `${n}.exe` : n)
          ))
            ? n
            : null
      )
    ),
  ])
  return { ...cli, desktop, others: others.filter(Boolean) }
}
