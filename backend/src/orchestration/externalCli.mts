import { command } from './projectProcess.mjs'
import { buildCli } from './drivers/shared/cli.mjs'
import { cli as claude } from './drivers/claude/cli.mjs'
import { cli as opencode } from './drivers/opencode/cli.mjs'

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
