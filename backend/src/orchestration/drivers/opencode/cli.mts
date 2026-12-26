import { lstat } from 'node:fs/promises'
import path from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { required } from '../../../required.mjs'
import { hash, tokens } from '../shared/cliResult.mjs'
import { detectAcp } from './acp.mjs'

const id = 'opencode'
function identity(model: string, data: { providers?: unknown; credentials?: unknown }) {
  const provider = model.split('/')[0]
  const rows = Array.isArray(data) ? data : (data?.providers ?? data?.credentials)
  const entry = Array.isArray(rows)
    ? rows.find((r) => [r?.id, r?.provider, r?.providerID, r?.providerId].includes(provider))
    : undefined
  if (!entry || entry.authenticated === false || entry.connected === false) return
  return entry.accountId ? hash(JSON.stringify([id, provider, entry.accountId])) : null
}

// The 1.19.6 CLI has a private in-process run command and a text-only
// credential inventory. Bind its exact provider label and local file version,
// without reading credential contents or accepting environment-variable hints.
async function legacyIdentity(model: string, text: string, env: NodeJS.ProcessEnv) {
  const provider = model.split('/')[0]
  const label =
    new Map([
      ['openai', 'OpenAI'],
      ['anthropic', 'Anthropic'],
      ['google', 'Google'],
      ['opencode', 'OpenCode Zen'],
      ['github-copilot', 'GitHub Copilot'],
    ]).get(provider) ?? provider
  const matches = stripVTControlCharacters(text)
    .split(/\r?\n/)
    .map((line) => /^●\s+(.+?)\s+(api|oauth)\s*$/i.exec(line.trim()))
    .filter((row) => row && row[1] === label)
  if (matches.length !== 1) return
  const home = env.HOME || env.USERPROFILE
  const data = env.XDG_DATA_HOME || (home && path.join(home, '.local', 'share'))
  if (!data || !path.isAbsolute(data)) return
  const file = path.join(data, 'opencode', 'auth.json')
  const info = await lstat(file)
  if (!info.isFile() || info.nlink !== 1) return
  return hash(
    JSON.stringify([provider, required(matches[0], 'value')[2], file, info.ino, info.size, info.mtimeMs])
  )
}

export const cli = {
  detectAcp,
  acpSource: 'native' as const,
  id,
  displayName: 'OpenCode',
  providerId: 'opencode',
  modelParts: 2,
  keep: [],
  environment: (cwd: string) => ({
    XDG_CONFIG_HOME: cwd,
    XDG_CACHE_HOME: cwd,
    XDG_STATE_HOME: cwd,
    OPENCODE_DISABLE_PROJECT_CONFIG: 'true',
    OPENCODE_DISABLE_AUTOUPDATE: 'true',
    OPENCODE_DISABLE_MODELS_FETCH: 'true',
    OPENCODE_DISABLE_DEFAULT_PLUGINS: 'true',
    OPENCODE_DISABLE_CLAUDE_CODE: 'true',
    OPENCODE_DISABLE_EXTERNAL_SKILLS: 'true',
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      permission: { '*': 'deny' },
      share: 'disabled',
      plugin: [],
      mcp: {},
      autoupdate: false,
      compaction: { auto: false },
      agent: { build: { steps: 1 }, title: { disable: true }, summary: { disable: true } },
    }),
  }),
  args: (model: string, legacy: unknown) => [
    'run',
    ...(legacy ? ['--pure'] : ['--standalone']),
    '--model',
    model,
    '--format',
    'json',
    '--title',
    'Neko',
  ],
  help: ['run', '--help'],
  required: ['--format', '--model', '--title'],
  result(stdout: string) {
    let summary = '',
      usage: ReturnType<typeof tokens>,
      finished = 0
    for (const line of stdout.split(/\r?\n/).filter((s) => s.trim())) {
      const row = JSON.parse(line)
      if (['error', 'tool_use', 'tool_call'].includes(row.type) || row.error || row.part?.type === 'tool')
        throw Error()
      if (row.type === 'text' && typeof row.part?.text === 'string') summary += row.part.text
      if (row.type === 'step_finish') {
        if (++finished !== 1 || row.part?.reason !== 'stop') throw Error()
        const t = row.part.tokens
        usage = tokens(t?.input, t?.output, t?.cache?.read)
      }
    }
    if (!finished || !summary.trim()) throw Error()
    return { summary, usage }
  },
  async authenticate(
    run: import('../shared/cli.mjs').RunCli,
    flags: { has: (arg1: string) => unknown },
    model: string,
    env: NodeJS.ProcessEnv
  ) {
    const legacy = !flags.has('--standalone')
    const mark = (reason: string) => ({ reason })
    if (legacy) {
      if (!flags.has('--pure')) return mark('CLI_FEATURE_MISSING')
      const version = await run(['--version'])
      if (version.exitCode !== 0 || version.stdout.trim() !== '1.19.6') return mark('CLI_FEATURE_MISSING')
    }
    const auth = await run(['auth', 'list', ...(legacy ? ['--pure'] : ['--format', 'json'])])
    if (auth.exitCode !== 0)
      return mark(
        /unknown option|unknown argument/i.test(auth.stderr ?? '')
          ? 'CLI_FEATURE_MISSING'
          : 'CLI_LOGIN_REQUIRED'
      )
    const next = legacy
      ? await legacyIdentity(model, auth.stdout, env)
      : identity(model, JSON.parse(auth.stdout))
    if (next === undefined) return mark('CLI_LOGIN_REQUIRED')
    if (legacy) {
      const catalog = await run(['models', model.split('/')[0], '--pure'])
      if (
        catalog.exitCode !== 0 ||
        !stripVTControlCharacters(catalog.stdout)
          .split(/\r?\n/)
          .some((row) => row.trim() === model)
      )
        return mark('CLI_MODEL_UNAVAILABLE')
    }

    return { account: next, legacy }
  },
}
