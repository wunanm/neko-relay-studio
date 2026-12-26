import { hash, tokens } from '../shared/cliResult.mjs'
import { detectAcp } from './acp.mjs'

const id = 'claude'
export const cli = {
  detectAcp,
  acpSource: 'adapter' as const,
  id,
  displayName: '小克 · Claude Code',
  providerId: 'anthropic',
  modelParts: 1,
  keep: ['CLAUDE_CONFIG_DIR'],
  environment: () => ({ DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }),
  args: (model: string) => [
    '--safe-mode',
    '-p',
    '--model',
    model,
    '--tools',
    '',
    '--strict-mcp-config',
    '--no-session-persistence',
    '--disable-slash-commands',
    '--output-format',
    'json',
    '--max-turns',
    '1',
  ],
  help: ['--help'],
  required: [
    '--safe-mode',
    '--tools',
    '--model',
    '--strict-mcp-config',
    '--no-session-persistence',
    '--disable-slash-commands',
    '--output-format',
  ],
  result(stdout: string, model: string) {
    const data = JSON.parse(stdout)
    if (
      data.type !== 'result' ||
      data.is_error ||
      data.subtype !== 'success' ||
      typeof data.result !== 'string' ||
      !data.result.trim() ||
      (data.model && data.model !== model) ||
      data.num_turns > 1
    )
      throw Error()
    const usage = data.usage
    return {
      summary: data.result,
      usage: tokens(usage?.input_tokens, usage?.output_tokens, usage?.cache_read_input_tokens),
    }
  },
  async authenticate(run: import('../shared/cli.mjs').RunCli) {
    const auth = await run(['--safe-mode', '--max-turns', '1', 'auth', 'status', '--json'])
    if (auth.exitCode !== 0)
      return {
        reason: /unknown option|unknown argument/i.test(auth.stderr ?? '')
          ? 'CLI_FEATURE_MISSING'
          : 'CLI_LOGIN_REQUIRED',
      }
    const data = JSON.parse(auth.stdout)
    if (data?.loggedIn !== true) return { reason: 'CLI_LOGIN_REQUIRED' }
    return {
      account:
        data.email || data.accountId || data.orgId
          ? hash(JSON.stringify([id, data.email, data.accountId, data.orgId]))
          : null,
      legacy: false,
    }
  },
}
