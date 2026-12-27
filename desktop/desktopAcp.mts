import type { AgentRun, RuntimeMember } from '../backend/src/contracts.mjs'
import type { NativeRequest } from '../backend/src/orchestration/drivers/runtime.mts'
import { buildCli } from '../backend/src/orchestration/drivers/shared/cli.mts'
import { cli as claude } from '../backend/src/orchestration/drivers/claude/cli.mts'
import { kimiCliAgents } from '../backend/src/orchestration/drivers/kimi/acp.mts'
import type { command } from '../backend/src/orchestration/projectProcess.mts'
import type { DriverTarget } from './driverDiscovery.mts'
import type { DriverRow } from './memberDrivers.mts'

// The public member record never contains a profile path, launch arguments,
// OAuth material or an executable. Opening the vault is asynchronous.
export function desktopAcp(
  row: DriverRow,
  isActive: () => boolean,
  unlock: () => Promise<DriverTarget>,
  execute: typeof command
) {
  const kimi = row.id === 'kimi-code'
  const connectionId = kimi ? 'kimi-code-acp' : 'claude-cli'
  const connection = { connectionId, configVersion: row.revision, accountKey: null as string | null }
  const health: { status: string; reason?: string; checkedAt?: string } = { status: 'checking' }
  const state = { protocol: 'acp', source: kimi ? 'native' : 'adapter', state: 'unchecked' }
  let closed = false,
    epoch = 0
  type Member = ReturnType<typeof kimiCliAgents>[number] | NonNullable<ReturnType<typeof buildCli>>
  let member: Member | undefined, opening: Promise<Member> | undefined
  const live = () => !closed && isActive()
  async function create() {
    const generation = epoch
    const target = await unlock()
    if (!live() || generation !== epoch || target.id !== row.id || process.env.NEKO_NATIVE_ACP === '0')
      throw Error('ACP 已停用。')
    const verify = async () => {
      const active = await unlock()
      if (!live() || generation !== epoch || active.fingerprint !== target.fingerprint)
        throw Error('ACP 授权已变更。')
    }
    const trusted = {
      files: true,
      current: () => generation === epoch && live(),
      verify,
      adapter: target.adapter,
    }
    function build() {
      if (target.id === 'kimi-code') {
        const env = {
          ...process.env,
          NEKO_KIMI_ACP: '1',
          NEKO_KIMI_ACP_EXECUTABLE: target.executable,
          NEKO_KIMI_ACP_PROFILE: target.profile,
          NEKO_KIMI_ACP_MODEL: row.model,
        }
        return kimiCliAgents(env, undefined, undefined, trusted)[0]
      }
      if (!target.adapter) return
      const env = {
        ...process.env,
        NEKO_CLAUDE_ENABLED: '1',
        NEKO_CLAUDE_ACP: '1',
        NEKO_CLAUDE_EXECUTABLE: target.executable,
        NEKO_CLAUDE_MODEL: row.model,
      }
      return buildCli(
        claude,
        env,
        async (file, args, options) => {
          await verify()
          if (file !== target.executable) throw Error('程序已变更。')
          return execute(file, args, options)
        },
        trusted
      )
    }
    const driver = build()
    if (!driver) throw Error('ACP 连接不可用。')
    driver.connection.configVersion = row.revision
    member = driver
    return driver
  }
  function get() {
    if (!live()) return Promise.reject(Error('连接已停用。'))
    if (member) return Promise.resolve(member)
    if (!opening) {
      const promise = create().finally(() => {
        if (promise === opening) opening = undefined
      })
      opening = promise
    }
    return opening
  }
  function sync(driver: Member) {
    if (driver !== member) return
    Object.assign(state, driver.capabilities.acp)
    connection.accountKey = driver.connection.accountKey ?? null
    Object.assign(health, driver.health)
  }
  async function prepare(force = false) {
    try {
      const active = await get()
      await active.preparePlanning(force)
      sync(active)
    } catch {
      Object.assign(health, {
        status: 'unavailable',
        reason: 'ACP_BINDING_CHANGED',
        checkedAt: new Date().toISOString(),
      })
    }
    return health
  }
  async function ready() {
    const active = await get().catch(() => undefined)
    if (!active || !live()) return
    const expected = connection.accountKey
    if (active.health.status !== 'available' && (await prepare(true)).status !== 'available') return
    if (expected && expected !== active.connection.accountKey) return
    return active === member && live() ? active : undefined
  }
  const unavailable = { status: 'not_started', reason: 'ACP_BINDING_CHANGED' }
  function invalidateTransport() {
    epoch++
    member?.invalidateTransport()
    void member?.closeTransport()
    member = undefined
    opening = undefined
  }
  const driver: RuntimeMember = {
    agentId: row.id,
    displayName: kimi ? 'Kimi Code' : '小克 · Claude Code',
    providerId: kimi ? 'kimi-code' : 'anthropic',
    modelId: row.model,
    connectionId,
    connection,
    accessMode: 'cli_session',
    desktopCli: true,
    explicit: true,
    metered: kimi,
    acpRelay: true,
    acpFiles: true,
    structuredConversation: true,
    capabilities: { acp: state, tags: ['text'], inputTypes: ['text'], tools: ['read', 'edit'] },
    health,
    current: live,
    prepare,
    preparePlanning: prepare,
    async run(request: AgentRun) {
      const active = await ready()
      if (!active) return unavailable
      try {
        return await active.run(request)
      } finally {
        sync(active)
      }
    },
    async runNative(request: NativeRequest) {
      const active = await ready()
      if (!active?.runNative) return unavailable
      try {
        return await active.runNative(request)
      } finally {
        sync(active)
      }
    },
    invalidateTransport,
    async closeTransport() {
      closed = true
      epoch++
      await member?.closeTransport()
    },
  }
  return driver
}
