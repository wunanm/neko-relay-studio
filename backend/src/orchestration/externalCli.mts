import { command } from './projectProcess.mts'
import { buildCli } from './drivers/shared/cli.mts'
import { cli as claude } from './drivers/claude/cli.mts'
import { cli as opencode } from './drivers/opencode/cli.mts'

export function externalCliAgents(
  env: NodeJS.ProcessEnv = process.env,
  execute: (
    exe: string,
    args: string[],
    options: Parameters<typeof command>[2]
  ) => Promise<{ exitCode: number; stdout: string; stderr?: string }> = command
) {
  return [claude, opencode].map((driver) => buildCli(driver, env, execute)).filter(Boolean)
}
