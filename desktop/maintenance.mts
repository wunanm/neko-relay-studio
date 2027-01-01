import { lstatSync, readFileSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import path from 'node:path'
import { installFromFolder, installMemory, memoryInstalled } from './memoryAssets.mts'
import { trimPackages } from './packageRetention.mts'
import { archiveRuntime, inspectRuntime, inspectStartupRuntime } from './portableRuntime.mts'
import { exists, profileStore, readJson, writeJson } from './profileStore.mts'
import type { ReleaseConfig } from './updates.mts'
import { checkSetup, compare, feedAddress, installOnExit, updateStore } from './updates.mts'

type Action = {
  action: string
  version?: string
  enabled?: boolean
  local?: boolean
  id?: string
  url?: string
}
type Options = {
  onChange?: () => void
  profile: string
  configuredProfile?: string
  version: string
  config?: ReleaseConfig
  origin?: string
  exe?: string
  pick: (kind: string) => Promise<string | false | undefined>
  confirm: (detail: string) => Promise<boolean>
  openFolder: (dir: string) => unknown
  idle: () => Promise<unknown>
  shutdown: () => Promise<unknown>
  relaunch: () => void
  quit: () => void
  install?: typeof installOnExit
}
export function maintenance({
  onChange,
  profile,
  configuredProfile = profile,
  version,
  config,
  origin,
  exe = process.execPath,
  pick,
  confirm,
  idle,
  shutdown,
  relaunch,
  quit,
  openFolder,
  install = installOnExit,
}: Options) {
  const store = profileStore(profile, version)
  const settings = path.join(store.root, 'settings.json')
  const updates = updateStore({ root: store.root, version, config, origin })
  type ReleaseState = {
    version?: string
    installed?: string
    source?: string
    auto?: boolean
    previous?: { version: string; source: string; backup: string }
    checkedAt?: number
    message?: string
    pending?: {
      target: string
      from: string
      source?: string
      installed: string
      runtimeSha256?: string
      executableSha256?: string
      backup: string
      restore?: string
      prepared: boolean
    } | null
  }
  type Candidate = Awaited<ReturnType<typeof updates.load>> & { file: string; restore?: string }
  let state: ReleaseState = {},
    candidate: Candidate | undefined,
    selected: Awaited<ReturnType<typeof store.importData>> | undefined,
    busy = false,
    cleanup = Promise.resolve(),
    timer: NodeJS.Timeout,
    booting = false,
    finished = false,
    progress = ''
  async function persist(patch: Partial<ReleaseState>) {
    const next = { ...state, ...patch }
    await writeJson(settings, next)
    state = next
  }
  function verifySwitch() {
    // Validate the installed tree before moving a database, accepting a pending
    // release or advertising it as the new rollback point.
    const pending = state.pending?.target === version ? state.pending : undefined
    if (pending?.runtimeSha256 || (config?.runtimeFormat === 1 && (pending || state.version !== version))) {
      const args: Parameters<typeof inspectRuntime> = [
        exe,
        config,
        version,
        pending?.runtimeSha256,
        pending?.executableSha256,
      ]
      if (process.platform === 'darwin') return inspectStartupRuntime(...args)
      inspectRuntime(...args)
    }
  }
  function failureMessage(error: unknown) {
    return error instanceof Error ? error.message : String(error)
  }
  function recoverInstallation() {
    // An older installer may have been cancelled after preparing the previous
    // task database. Do not open that database in the still-installed version.
    return store.recover(!!state.pending?.prepared && state.pending.target !== version)
  }
  async function beforeStart(waitForReady?: () => Promise<void>) {
    // Async fs callbacks can wait on Chromium. Start macOS codesign before
    // that wait, reading only small, regular bootstrap files inline.
    const early = process.platform === 'win32' || process.platform === 'darwin'
    const info = early ? lstatSync(settings, { throwIfNoEntry: false }) : undefined
    if (info?.isFile() && info.size <= 65536)
      state = JSON.parse(readFileSync(settings, 'utf8').replace(/^\uFEFF/, ''))
    else if (early ? info : await exists(settings)) state = await readJson(settings)
    else state = { source: config?.feed || '', auto: !!config?.feed }
    const verification = verifySwitch()
    if (verification) await verification
    if (waitForReady) await waitForReady()
    await acceptInstallation(early)
  }
  async function acceptInstallation(early: boolean) {
    booting = await recoverInstallation()
    if (state.pending) {
      const { target, source, backup, restore, from, installed } = state.pending
      if (target === version) {
        if (restore && !booting) {
          try {
            await store.swap(restore)
            booting = await store.recover()
          } catch (e) {
            await store.recover(true)
            await persist({
              pending: null,
              message: `版本已切换，对应任务备份恢复失败。${failureMessage(e)}`,
            })
            throw Error(
              `回退数据失败，已保留当前任务库。请重新安装 v${from} 或检查备份。${failureMessage(e)}`
            )
          }
        }
        await persist({
          installed,
          previous: source ? { version: from, source, backup } : undefined,
          pending: null,
          message: `已切换到 v${version}${restore ? '，已恢复对应任务备份。' : '。'}`,
        })
      } else await persist({ pending: null, message: `安装未完成，仍在运行 v${version}。原任务备份已保留。` })
    } else if (
      !booting &&
      state.version !== version &&
      (early ? lstatSync(store.live, { throwIfNoEntry: false }) : await exists(store.live)) &&
      (await readdir(store.live)).length
    ) {
      await store.save('before-upgrade')
    }
  }
  async function ready() {
    if (booting) await store.finish()
    if (state.version !== version) await persist({ version })
    const poll = async () => {
      if (
        !config ||
        busy ||
        finished ||
        !state.auto ||
        !state.source ||
        candidate ||
        Date.now() - (state.checkedAt || 0) < 6 * 3600000
      )
        return
      try {
        await run({ action: 'check' })
      } catch {}
    }
    timer = setInterval(poll, 5 * 60000)
    timer.unref()
    if (config && !busy && !finished && !candidate && !state.pending && state.previous) {
      // Cache collection runs in the background. An explicit action waits for it
      // without competing with the initial automatic check.
      cleanup = trimPackages(
        store.root,
        state,
        updates.load,
        candidate,
        path.join(configuredProfile, 'maintenance')
      ).then(
        () => {},
        () => {}
      )
      void cleanup.then(() => {
        if (!busy && !finished) void poll()
      })
    } else void poll()
  }
  async function failed() {
    if (booting) await store.recover(true)
  }
  async function view() {
    return {
      version,
      mode: config?.mode || 'unsigned',
      localMemory: await memoryInstalled(profile),
      auto: !!state.auto,
      source: state.source || '',
      previous: state.previous?.version,
      checkedAt: state.checkedAt,
      message: state.message,
      candidate: candidate?.release.version,
      canRestore: !!candidate?.restore,
      cached: !!candidate?.file,
      progress,
      selected,
      backups: await store.list(),
    }
  }
  async function check(source: string | undefined, manual = false, restore?: string) {
    if (!config) throw Error('源码和未签名构建无法使用安装更新。')
    if (!source) throw Error('请先指定更新目录或 HTTPS 清单。')
    progress = '正在核验更新清单'
    onChange?.()
    candidate = undefined
    const next = await updates.load(source)
    const direction = compare(next.release.version, version)
    if (!direction && manual && !restore) {
      await updates.stage(next)
      await persist({
        installed: next.release.sha256,
        checkedAt: Date.now(),
        message: '已核验并缓存当前版本，可用于下次升级后的回退。',
      })
      return
    }
    if (!direction || (direction < 0 && !manual)) {
      await persist({
        checkedAt: Date.now(),
        message: direction ? '更新源版本较旧，未自动降级。' : '已是当前通道的最新版本。',
      })
      return
    }
    if (restore) await store.verify(restore)
    progress = '正在下载安装包并校验签名'
    onChange?.()
    const file = await updates.stage(next)
    candidate = { ...next, file, restore }
    await persist({
      checkedAt: Date.now(),
      message: `已核验 v${next.release.version}，确认后重启安装。`,
    })
  }
  async function change(input: Action) {
    const { action } = input
    async function handleImport() {
      const dir = await pick('data')
      if (dir) selected = await store.importData(dir)
    }
    async function handleAuto() {
      if (!state.source) throw Error('请先设置更新源。')
      await persist({ auto: input.enabled === true, checkedAt: 0 })
    }
    async function handleCheck() {
      try {
        await check(state.source)
      } catch (e) {
        await persist({
          message: `更新检查失败。${failureMessage(e)}`,
          checkedAt: Date.now(),
        })
        throw e
      }
    }
    async function handlePackage() {
      const file = await pick('package')
      if (file) await check(file, true)
    }
    async function handlePrevious() {
      if (!state.previous) throw Error('没有可用的旧安装包。')
      await check(state.previous.source, true, state.previous.backup)
    }
    function retirePreviousRuntime(candidate: Candidate) {
      if (!candidate.release.runtimeSha256) return
      archiveRuntime({
        exe,
        config,
        version,
        root: store.root,
        setup: candidate.file,
        release: candidate.release,
      })
    }
    async function installPreparedRelease(candidate: Candidate, source: string | undefined) {
      const backup = await store.save('before-install')
      if (backup.busy) throw Error('仍有未结束的任务。')
      // Versions before 3.0 reject data/native when swapping databases.
      // Prepare the legacy-compatible switch journal now. The old build
      // will boot the staged data and finish the switch once it is ready.
      const prepared =
        !!candidate.restore &&
        compare(candidate.release.version, '3.0.0') < 0 &&
        (await exists(path.join(store.live, 'native')))
      await persist({
        pending: {
          from: version,
          target: candidate.release.version,
          installed: candidate.release.sha256,
          ...(candidate.release.runtimeSha256 && {
            runtimeSha256: candidate.release.runtimeSha256,
            executableSha256: candidate.release.executableSha256,
          }),
          source,
          backup: backup.id,
          restore: candidate.restore,
          prepared,
        },
      })
      if (prepared && candidate.restore) await store.swap(candidate.restore)
      await install(candidate.file, candidate.release, exe)
      quit()
    }
    function resolveDetail(data: { tasks: number } | null, source: string | undefined) {
      if (data) return `将当前任务和项目记忆替换为所选备份，包含 ${data.tasks} 个任务。`
      if (!candidate) throw Error('请重新检查更新。')
      return (
        '准备安装 v' +
        candidate.release.version +
        '。' +
        (candidate.restore ? '同时恢复当时的任务备份。' : '') +
        (process.platform !== 'win32' ? '将打开系统安装界面。请手动完成安装并重新启动应用。' : '') +
        (source
          ? '已缓存当前版本，可从此处回退。'
          : '找不到当前安装包及签名清单，请保留原安装包以便手动回退。')
      )
    }
    async function verifyCandidate() {
      if (!candidate?.file || input.version !== candidate.release.version) throw Error('请重新检查更新。')
      await checkSetup(candidate.file, candidate.release)
      if (candidate.restore) await store.verify(candidate.restore)
      try {
        return await updates.previous(state.installed)
      } catch {
        return undefined
      }
    }
    async function installOrRestore() {
      const data = action === 'restore' ? await store.verify(input.id ?? '') : null
      const source = data ? undefined : await verifyCandidate()
      await idle()
      const detail = resolveDetail(data, source)
      if (!(await confirm(detail))) return
      await idle()
      if (!data && candidate) retirePreviousRuntime(candidate)
      finished = true
      clearInterval(timer)
      try {
        await shutdown()
        if (data) {
          await store.swap(data.id)
          await persist({ message: '已恢复备份，原数据已另存。' })
          relaunch()
        } else {
          if (!candidate) throw Error('请重新检查更新。')
          await installPreparedRelease(candidate, source)
        }
      } catch (e) {
        if (data || state.pending?.prepared) await store.recover(true)
        await persist({
          pending: null,
          message: `切换失败，已保留原数据。${failureMessage(e)}`,
        }).catch(() => {})
        relaunch()
      }
    }
    if (action === 'localMemory') {
      progress = '正在验证本机语义模型'
      onChange?.()
      if (input.local) {
        const folder = await pick('model')
        if (folder) await installFromFolder(profile, folder)
      } else await installMemory(profile)
    } else if (action === 'backup') {
      const result = await store.save()
      await persist({ message: `已创建备份，包含 ${result.tasks} 个任务。` })
    } else if (action === 'import') {
      await handleImport()
    } else if (action === 'open') {
      await openFolder(store.root)
    } else if (action === 'feed' || action === 'folder') {
      if (!config) throw Error('当前构建没有更新公钥。')
      const folder = action === 'folder' && (await pick('folder'))
      if (action === 'folder' && !folder) return
      function resolveSource() {
        return folder ? path.join(folder, 'latest.json') : feedAddress(input.url ?? '')
      }
      const source = resolveSource()
      await updates.load(source)
      candidate = undefined
      await persist({ source, checkedAt: 0, message: '已验证更新源。' })
    } else if (action === 'auto') {
      await handleAuto()
    } else if (action === 'check') {
      await handleCheck()
    } else if (action === 'package') {
      await handlePackage()
    } else if (action === 'previous') {
      await handlePrevious()
    } else if (action === 'dismiss') {
      candidate = undefined
      selected = undefined
      await persist({ message: '已取消待确认的操作。' })
    } else if (action === 'restore' || action === 'install') {
      await installOrRestore()
    } else throw Error('未知维护操作。')
  }
  async function run(input: Action) {
    if (input.action === 'status') return view()
    if (busy || finished) throw Error('另一项维护操作正在进行。')
    busy = true
    try {
      await cleanup
      await change(input)
    } finally {
      progress = ''
      busy = false
      onChange?.()
    }
    return view()
  }
  return {
    beforeStart,
    ready,
    failed,
    run,
    close() {
      finished = true
      clearInterval(timer)
    },
  }
}
