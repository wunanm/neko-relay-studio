import { lstatSync } from 'node:fs'
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Program } from '../shared/acpTransport.mts'
import { hash } from '../shared/cliResult.mts'

export type Installation = { file: string; model: string; profile: string }

export function configuredKimi(env: NodeJS.ProcessEnv): Installation | undefined {
  if (env.NEKO_KIMI_ACP !== '1' || env.NEKO_NATIVE_ACP === '0') return
  const file = env.NEKO_KIMI_ACP_EXECUTABLE,
    profile = env.NEKO_KIMI_ACP_PROFILE,
    model = env.NEKO_KIMI_ACP_MODEL
  if (!file || !model || !profile || !/^kimi-code\/[a-zA-Z0-9][\w.-]{0,100}(?:,thinking)?$/.test(model))
    return
  if (![file, profile].every((value) => path.isAbsolute(value) && !/^[\\/]{2}/.test(value))) return
  if (process.platform === 'win32' && !/\.exe$/i.test(file)) return
  return { file, model, profile }
}

// Only fingerprint login metadata. The token is never opened or copied by Neko.
// Replacement, sign-out and OAuth rotation invalidate any in-flight handshake.
export function loginVersion({ file, profile }: Installation) {
  try {
    const dir = path.join(profile, 'credentials')
    if (!lstatSync(profile).isDirectory() || !lstatSync(dir).isDirectory()) return
    const files = [file, path.join(dir, 'kimi-code.json'), path.join(profile, 'config.toml')]
    const stats = files.map((item) => lstatSync(item))
    if (
      !stats.every((entry) => entry.isFile() && entry.size > 0) ||
      stats[1].nlink !== 1 ||
      stats[2].size > 262144
    )
      return
    return hash(JSON.stringify([files, stats.map((entry) => [entry.ino, entry.size, entry.mtimeMs])]))
  } catch {
    return
  }
}

export function kimiEnvironment(env: NodeJS.ProcessEnv, cwd: string): NodeJS.ProcessEnv {
  const keep = ['PATH', 'SystemRoot', 'WINDIR', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'SSL_CERT_FILE']
  const inherited = Object.fromEntries(keep.filter((key) => env[key]).map((key) => [key, env[key]]))
  return {
    ...inherited,
    HOME: cwd,
    USERPROFILE: cwd,
    LOCALAPPDATA: cwd,
    APPDATA: cwd,
    TEMP: cwd,
    TMP: cwd,
    TMPDIR: cwd,
    KIMI_SHARE_DIR: path.join(cwd, 'profile'),
    NO_COLOR: '1',
    CI: 'true',
    PYTHONUTF8: '1',
  }
}

// Accept only the login-generated Kimi Code model entry. Never inherit an
// arbitrary provider, API key, service endpoint, local MCP server or hook.
export function managedModels(text: string) {
  const found = new Set<string>()
  for (const match of text.matchAll(/^\[models\.["'](kimi-code\/[\w.-]{1,100})["']\]/gm)) {
    if (found.size >= 40) break
    const model = match[1]
    try {
      restrictedConfig(text, model)
      found.add(model)
      if (/^default_thinking\s*=\s*true\s*$/m.test(text)) found.add(`${model},thinking`)
    } catch {}
  }
  const preferred = text.match(/^default_model\s*=\s*["']([^"']+)["']\s*$/m)?.[1]
  return [...found].sort(
    (a, b) => Number(b.split(',')[0] === preferred) - Number(a.split(',')[0] === preferred)
  )
}
export async function isolatedConfig({ profile, model }: Installation, mode?: 'native' | 'relay') {
  const text = await readFile(path.join(profile, 'config.toml'), 'utf8')
  return restrictedConfig(text, model, mode)
}
function restrictedConfig(text: string, model: string, mode?: 'native' | 'relay') {
  const [key, thinking] = model.split(',')
  const raw = key.slice('kimi-code/'.length)
  const block = text
    .split(/(?=^\[)/m)
    .find((section) => section.startsWith(`[models."${key}"]`) || section.startsWith(`[models.'${key}']`))
  const entry = (name: string) =>
    block?.match(new RegExp(`^${name}\\s*=\\s*["\\x27]([^"\\x27]+)["\\x27]\\s*$`, 'm'))?.[1]
  const limit = Number(block?.match(/^max_context_size\s*=\s*(\d+)\s*$/m)?.[1])
  if (
    entry('model') !== raw ||
    entry('provider') !== 'managed:kimi-code' ||
    !Number.isSafeInteger(limit) ||
    limit <= 0
  )
    throw Error('KIMI_ACP_MODEL_UNAVAILABLE')
  return [
    `default_model = ${JSON.stringify(key)}`,
    `default_thinking = ${Boolean(thinking)}`,
    '[loop_control]',
    `max_steps_per_turn = ${mode === 'native' ? 12 : mode === 'relay' ? 3 : 1}`,
    'max_retries_per_step = 1',
    `[models.${JSON.stringify(key)}]`,
    'provider = "managed:kimi-code"',
    `model = ${JSON.stringify(raw)}`,
    `max_context_size = ${limit}`,
    '[providers."managed:kimi-code"]',
    'type = "kimi"',
    'base_url = "https://api.kimi.com/coding/v1"',
    'api_key = ""',
    '[providers."managed:kimi-code".oauth]',
    'storage = "file"',
    'key = "oauth/kimi-code"',
    '',
  ].join('\n')
}

export async function prepareKimi(
  installation: Installation,
  env: NodeJS.ProcessEnv,
  cwd: string,
  config: string
): Promise<Program> {
  const home = path.join(cwd, 'home')
  const share = path.join(home, 'profile')
  const workspace = path.join(cwd, 'chat')
  await mkdir(workspace)
  await mkdir(share, { recursive: true, mode: 0o700 })
  await writeFile(path.join(share, 'config.toml'), config, { flag: 'wx', mode: 0o600 })
  // Kimi handles token refresh under its normal lock. Only the dedicated
  // credential directory is linked. All logs and transcripts stay disposable.
  await symlink(
    path.join(installation.profile, 'credentials'),
    path.join(share, 'credentials'),
    process.platform === 'win32' ? 'junction' : 'dir'
  )
  return {
    file: installation.file,
    args: ['acp'],
    env: kimiEnvironment(env, home),
    workspace,
    denyLocalTools: true,
  }
}
