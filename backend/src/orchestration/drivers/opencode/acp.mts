import { acpHelp } from '../shared/acpDiscovery.mjs'
export async function detectAcp(
  exe: string,
  _env: NodeJS.ProcessEnv,
  environment: (cwd: string) => NodeJS.ProcessEnv
) {
  const help = await acpHelp(exe, environment)
  if (!/\bopencode(?:\.exe)? acp\b/i.test(help)) return
  return {
    async prepare(cwd: string) {
      return { file: exe, args: ['acp'], env: environment(cwd) }
    },
  }
}
