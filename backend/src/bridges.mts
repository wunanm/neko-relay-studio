import { codexModels } from './orchestration/drivers/codex/cli.mts'
import { NEKO_MODEL_CATALOG } from './storage.mts'
export async function loadAvailableModels() {
  return { nekoModels: NEKO_MODEL_CATALOG, ...(await codexModels()) }
}
export function getBridgeHealth(env = process.env) {
  const connected = Boolean(env.ANTIGRAVITY_LS_ADDRESS?.trim() && env.ANTIGRAVITY_CSRF_TOKEN?.trim())

  return {
    neko: {
      connected,
      mode: connected ? 'antigravity-http-rpc' : 'workspace-contract',
      lsAddress: connected ? env.ANTIGRAVITY_LS_ADDRESS?.trim() : null,
    },
    gpt: {
      mode: 'chatgpt-desktop-web-bridge',
      platform: process.platform,
      clipboardSupported: process.platform === 'win32',
    },
  }
}

export * from './orchestration/drivers/codex/cli.mts'
