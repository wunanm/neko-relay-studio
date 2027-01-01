import { mkdirSync, realpathSync } from 'node:fs'
import path from 'node:path'

export function desktopProfile(directory: string, platform = process.platform) {
  if (!path.isAbsolute(directory)) throw new Error('NEKO_HOME 需要指定绝对路径')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  // A redirected Windows AppData path can reject exclusive temporary files on a junction.
  return platform === 'win32' ? realpathSync.native(directory) : directory
}

// Reduce idle heap retention on macOS and Windows software rendering. Leave raster
// concurrency, heap limits and the accelerated path unchanged.
export const compactRenderer = [
  '--optimize-for-size',
  '--memory-saver-mode',
  // Like the engine, avoid allocating V8 feedback vectors for infrequent
  // startup handlers. Repeated interactions still get normal JIT feedback.
  '--invocation-count-for-feedback-allocation=256',
  '--gc-memory-reducer-start-delay-ms=1000',
  '--memory-reducer-delay-ms=1000',
].join(' ')

// This policy applies to normal launches and hidden probes alike. Keep the
// accelerated path available for workspaces that need WebGL previews.
export function desktopStartup(
  app: Pick<Electron.App, 'disableHardwareAcceleration' | 'whenReady'> & {
    commandLine: Pick<Electron.CommandLine, 'hasSwitch' | 'appendSwitch'>
  },
  platform = process.platform,
  env = process.env
) {
  const windows = platform === 'win32'
  const managedGraphics = windows || platform === 'darwin'
  const software = managedGraphics && env.NEKO_HARDWARE_ACCELERATION !== '1'
  if (software) {
    app.disableHardwareAcceleration()
    // Share the browser process for CPU compositing. Leave hardware GPU
    // drivers isolated and allow independent software compositing on demand.
    if (env.NEKO_SEPARATE_GPU !== '1' && !app.commandLine.hasSwitch('in-process-gpu'))
      app.commandLine.appendSwitch('in-process-gpu')
  }
  if (managedGraphics && !app.commandLine.hasSwitch('js-flags')) {
    app.commandLine.appendSwitch('js-flags', software ? compactRenderer : '--optimize-for-size')
  }
  const start = performance.now()
  const milestonesMs: Record<string, number> = {}
  function markBoot(key: string) {
    milestonesMs[key] = Math.round(performance.now() - start)
    if (env.NEKO_VERIFY_BUDGET === '1') console.info(`[neko-budget] stage ${key} ${milestonesMs[key]}`)
  }

  async function ready(
    maintenance: (waitForReady?: () => Promise<void>) => Promise<void>,
    preload: () => void
  ) {
    // Observe a rejected ready promise immediately. Let an in-flight
    // maintenance operation finish before its caller can start rollback.
    let failed: { error: unknown } | undefined
    const chromium = app.whenReady().then(
      () => markBoot('ready'),
      (error: unknown) => {
        failed = { error }
      }
    )
    async function requireReady() {
      await chromium
      if (failed) throw failed.error
    }
    // On macOS codesign can run while Chromium starts. Profile recovery
    // waits for both the authenticated runtime and Chromium to be ready.
    if (platform === 'darwin') await maintenance(requireReady)
    else {
      if (!windows) await requireReady()
      await maintenance()
    }
    markBoot('maintenance')
    if (windows && !failed) preload()
    await requireReady()
  }
  return { ready, markBoot, milestonesMs }
}
