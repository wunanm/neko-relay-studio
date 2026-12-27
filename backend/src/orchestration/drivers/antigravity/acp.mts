import { mkdtemp } from 'node:fs/promises'
import path from 'node:path'
import { runtimePaths } from '../../../localPaths.mts'
import { childEnv } from '../../../runtimeSafety.mts'
import { acpHelp } from '../shared/acpDiscovery.mts'
import { bindAcpModel, includesOption } from '../shared/acpSessionConfig.mts'
import { consultationArgs } from './cli.mts'

export async function detectAntigravity() {
  const file = runtimePaths.agy
  if (!file) return
  const environment = () => childEnv('AGY_CONFIG_DIR', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY')
  const text = await acpHelp(file, environment)
  const flags = ['--stdio', '--sandbox', '--disable-telemetry', '--agent', '--include-default-customizations']
  if (!/\bagy(?:\.exe)? acp\b/i.test(text) || !flags.every((flag) => text.includes(flag))) return
  return {
    configure: bindAntigravityModel,
    shared: {
      binary: file,
      async prepareSession(base: string) {
        const cwd = await mkdtemp(path.join(base, 'chat-'))
        await consultationArgs(cwd)
        return cwd
      },
    },
    async prepare(cwd: string) {
      const args = [
        'acp',
        '--stdio',
        '--sandbox',
        '--disable-telemetry',
        '--include-default-customizations=false',
        ...(await consultationArgs(cwd)),
      ]
      return { file, args, env: environment() }
    },
  }
}

// agy 1.6 exposes full CLI ids in models, but splits its session selectors.
// The available thought levels depend on the selected model and must be
// checked against the new config, not the previous model's choices.
export const bindAntigravityModel: typeof bindAcpModel = async (rpc, session, model) => {
  const selector = session.configOptions?.find((item) => item.id === 'model')
  if (!selector || includesOption(selector, model) || selector.currentValue === model)
    return bindAcpModel(rpc, session, model)

  const split = /^(.*)-(low|medium|high|xhigh)$/.exec(model)
  if (
    !split ||
    !includesOption(selector, split[1]) ||
    (session.models?.availableModels &&
      !session.models.availableModels.some(({ modelId }) => modelId === model))
  )
    throw Object.assign(Error('猫猫未提供此型号或推理档。'), { code: 'ACP_MODEL_UNAVAILABLE' })
  const [, base, level] = split
  let options = session.configOptions
  const change = async (configId: string, value: string) => {
    const selected = options?.find((item) => item.id === configId)
    if (!selected) throw Object.assign(Error('猫猫未确认型号选项。'), { code: 'ACP_MODEL_UNCONFIRMED' })
    if (selected.currentValue === value) return
    if (!includesOption(selected, value))
      throw Object.assign(Error('猫猫未提供此推理档。'), { code: 'ACP_MODEL_UNAVAILABLE' })
    const reply = await rpc('session/set_config_option', { sessionId: session.sessionId, configId, value })
    options = reply?.configOptions
    if (!options?.some((item) => item.id === configId && item.currentValue === value))
      throw Object.assign(Error('猫猫未确认指定档位。'), { code: 'ACP_MODEL_UNCONFIRMED' })
  }
  await change('model', base)
  await change('thought_level', level)
  if (!options?.some((item) => item.id === 'model' && item.currentValue === base))
    throw Object.assign(Error('猫猫切换档位时更换了型号。'), { code: 'ACP_MODEL_UNCONFIRMED' })
}
