import { acpDiscovery, type DiscoveryRoots, type DriverTarget } from './driverDiscovery.mts'
import { desktopAcp } from './desktopAcp.mts'
import { randomUUID } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import path from 'node:path'
import { command } from '../backend/src/orchestration/projectProcess.mts'
import { cli as claude } from '../backend/src/orchestration/drivers/claude/cli.mts'
import { cli as opencode } from '../backend/src/orchestration/drivers/opencode/cli.mts'
import { desktopKimi } from '../backend/src/orchestration/drivers/kimi/agent.mts'
import { buildCli, validCliModel } from '../backend/src/orchestration/drivers/shared/cli.mts'
import { hash } from '../backend/src/orchestration/drivers/shared/cliResult.mts'
import { registration } from '../backend/src/orchestration/drivers/catalog.mts'

const drivers = new Map()
drivers.set(claude.id, claude)
drivers.set(opencode.id, opencode)
drivers.set('kimi', null)
drivers.set('kimi-code', null)
const validModel = (id: string, model: string) =>
  id === 'kimi-code'
    ? typeof model === 'string' && /^kimi-code\/[a-zA-Z0-9][\w.-]{0,100}(?:,thinking)?$/.test(model)
    : id === 'kimi'
      ? typeof model === 'string' && /^[\w.-]{1,120}$/.test(model)
      : drivers.has(id) && validCliModel(drivers.get(id), model)
function localPath(file: unknown): file is string {
  return (
    typeof file === 'string' &&
    path.isAbsolute(file) &&
    path.normalize(file) === file &&
    !/[\r\n\0]/.test(file) &&
    (process.platform !== 'win32' || (/^[a-z]:\\[^:]+\.exe$/i.test(file) && !file.startsWith('\\\\')))
  )
}
async function verifyFile(file: string | undefined) {
  if (!localPath(file)) throw Error('请通过系统选择框选择本机程序。')
  try {
    if ((await lstat(file)).isFile() && (await realpath(file)) === file) return
  } catch {}
  throw Error('无法访问该程序，请重新选择本机应用程序。')
}
type DriverBinding = {
  id: string
  model: string
  revision: string
  accountKey?: string
  executable?: string
  acp?: boolean
}
import type { MemberConfig } from './memberCenter.mts'
export type DriverRow = DriverBinding & { secret: string }
type DriverChange = { model?: string; ticket?: string; key?: string; discovery?: string }
export type DriverOptions = {
  roots?: DiscoveryRoots
  pickExecutable?: () => Promise<string | undefined>
  execute?: typeof command
}
type Bindings = DriverOptions & {
  config: () => MemberConfig
  save: (cfg: MemberConfig) => void
  open: (secret: string) => Promise<string>
  seal: (value: string) => Promise<string>
}
function validateRow(row: DriverRow) {
  if (
    !row ||
    !validModel(row.id, row.model) ||
    typeof row.revision !== 'string' ||
    typeof row.secret !== 'string' ||
    !(row.acp === true
      ? (row.id === 'kimi-code' || row.id === 'claude') && !row.executable && !row.accountKey
      : row.id === 'kimi'
        ? /^[a-f0-9]{24}$/.test(row.accountKey ?? '')
        : row.id !== 'kimi-code' && localPath(row.executable))
  )
    throw Error('成员配置读取失败。')
}
export function ensureDriverRows(rows: unknown) {
  if (rows === undefined) return
  if (!Array.isArray(rows)) throw Error('成员配置读取失败。')
  for (const row of rows) validateRow(row)
  if (new Set(rows.map((r) => r.id)).size !== rows.length) throw Error('存在重复绑定。')
}

// Only a host-side scan or native picker may mint a short-lived choice. Persist a
// sealed binding so editing a path or swapping encrypted rows never launches code.
export function memberDrivers({
  config,
  save,
  open,
  seal,
  pickExecutable,
  roots,
  execute = command,
}: Bindings) {
  const discovery = acpDiscovery(roots)
  const cache = new WeakMap()
  const choices = new Map<string, { file: string; ticket: string; deadline: number }>()
  const all = () => config().drivers ?? []
  const rowFor = (id: string) => all().find((row: DriverRow) => row.id === id)
  async function choose(id: string) {
    if (!drivers.get(id) || !pickExecutable) throw Error('请在 Neko 桌面端选择本机程序。')
    choices.delete(id)
    const file = await pickExecutable()
    if (!file) return
    await verifyFile(file)
    const ticket = randomUUID()
    choices.set(id, { file, ticket, deadline: Date.now() + 300000 })
    return { id, file, ticket }
  }
  async function unseal(row: DriverRow) {
    let data: DriverBinding & { token?: string; target?: DriverTarget }
    try {
      data = JSON.parse(await open(row.secret))
    } catch {
      throw Error('系统未能解密此连接，请重新配置。')
    }
    if (
      data.id !== row.id ||
      data.model !== row.model ||
      data.revision !== row.revision ||
      data.executable !== row.executable ||
      data.acp !== row.acp ||
      data.accountKey !== row.accountKey
    )
      throw Error('本地绑定已变更，请重新配置。')
    return data
  }
  async function chooseFile(id: string, body: DriverChange, prior: DriverRow | undefined) {
    let executable: string | undefined
    if (Object.hasOwn(body, 'executable') || Object.hasOwn(body, 'path'))
      throw Error('请通过系统选择框选择本机程序。')
    const choice = choices.get(id)
    if (body.ticket !== undefined) {
      if (!choice || choice.deadline < Date.now() || choice.ticket !== body.ticket)
        throw Error('选择已失效，请重新选择程序。')
      choices.delete(id)
      executable = choice.file
    } else if (prior) executable = (await unseal(prior)).executable
    await verifyFile(executable)
    return executable
  }
  async function unlock(row: DriverRow) {
    const data = await unseal(row)
    if (!row.acp || !data.target || data.target.id !== row.id) throw Error('本机绑定已变化。')
    await discovery.verify(data.target, row.model)
    return data.target
  }
  function validateSource(body: DriverChange) {
    if (
      ['executable', 'path', 'profile', 'adapter', 'target', 'acp', 'command', 'args', 'env'].some((key) =>
        Object.hasOwn(body, key)
      )
    )
      throw Error('请通过系统选择框选择本机程序。')
    if (
      body.discovery !== undefined &&
      (typeof body.discovery !== 'string' || body.ticket !== undefined || body.key !== undefined)
    )
      throw Error('请重新探测本机程序。')
  }
  async function selectTarget(id: string, model: string, ticket?: string, prior?: DriverRow) {
    if (ticket !== undefined) return discovery.take(id, ticket, model)
    if (!prior?.acp) throw Error('请重新探测并选择本机程序。')
    const target = await unlock(prior)
    if (model !== prior.model) await discovery.verify(target, model)
    return target
  }
  async function configure(id: string, body: DriverChange) {
    validateSource(body)
    const model = typeof body.model === 'string' ? body.model.trim() : ''
    if (!validModel(id, model))
      throw Error(id === 'opencode' ? '请填写 服务商/模型 ID。' : '请填写有效的模型 ID。')
    const prior = rowFor(id)
    const revision = randomUUID()
    const binding: DriverBinding = { id, model, revision }
    let token: string | undefined
    let target: DriverTarget | undefined
    if (body.discovery !== undefined || (prior?.acp && !body.ticket)) {
      target = await selectTarget(id, model, body.discovery, prior)
      binding.acp = true
    } else if (id === 'kimi-code') throw Error('请先探测本机的 Kimi Code 登录配置。')
    else if (id === 'kimi') {
      token = typeof body.key === 'string' ? body.key.trim() : ''
      if (!token && prior) token = (await unseal(prior)).token
      if (typeof token !== 'string' || !token || token.length > 4096 || /\s/.test(token))
        throw Error('请填写 Moonshot API Key。')
      binding.accountKey = hash(`neko-moonshot:${token}`).slice(0, 24)
    } else {
      binding.executable = await chooseFile(id, body, prior)
    }
    const secret = await seal(JSON.stringify({ ...binding, token, target }))
    if (rowFor(id) !== prior) throw Error('成员配置已更新，请重新打开。')
    choices.delete(id)
    discovery.reset()
    const row = { ...binding, secret }
    validateRow(row)
    save({ ...config(), drivers: [...all().filter((item) => item.id !== id), row] })
  }
  function remove(id: string) {
    if (!rowFor(id)) throw Error('本地配置已移除。')
    choices.delete(id)
    discovery.reset()
    // An environment connection may reappear. Require explicit reactivation.
    save({
      ...config(),
      drivers: all().filter((item) => item.id !== id),
      disabled: [...new Set([...config().disabled, id])],
    })
  }
  function build(row: DriverRow) {
    const { id, model, revision, accountKey } = row
    const current = () => rowFor(id) === row && !config().disabled.includes(id)
    if (row.acp) return desktopAcp(row, current, () => unlock(row), execute)
    if (id === 'kimi') {
      if (!accountKey) throw new Error('缺少工友账户标识')
      return desktopKimi({
        model,
        revision,
        accountKey,
        current,
        getToken: async () => (await unseal(row)).token,
      })
    }
    const prefix = `NEKO_${id.toUpperCase()}_`
    const env = {
      ...process.env,
      [`${prefix}ENABLED`]: '1',
      [`${prefix}MODEL`]: model,
      [`${prefix}EXECUTABLE`]: row.executable,
    }
    const cli = buildCli(drivers.get(id), env, async (file, args, options) => {
      await unseal(row)
      await verifyFile(file)
      if (!current()) throw Error('连接已变化')
      return execute(file, args, options)
    })
    if (!cli) throw Error('连接已变化')
    cli.connection.configVersion = revision
    return Object.assign(cli, { desktopCli: true, current })
  }
  return {
    choose,
    discover: discovery.scan,
    configure,
    remove,
    agents: () =>
      all().map((row: DriverRow) => {
        if (!cache.has(row)) cache.set(row, build(row))
        return cache.get(row)
      }),
    view: () =>
      [...drivers.keys()].map((id) => {
        const row = rowFor(id)
        return {
          id,
          label: registration(id)?.label ?? id,
          experimental: true,
          configured: !!row,
          acp: row?.acp === true,
          model: row?.model,
          executable: row?.executable,
          hasKey: id === 'kimi' && !!row,
        }
      }),
  }
}
