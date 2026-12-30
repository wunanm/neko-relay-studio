import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { isValidGptModelId } from '../backend/src/bridges.mts'
import { desktopCliStatus } from '../backend/src/orchestration/drivers/discovery.mts'
import { completion } from '../backend/src/orchestration/drivers/shared/completion.mts'
import type { DriverOptions, DriverRow } from './memberDrivers.mts'
import { ensureDriverRows, memberDrivers } from './memberDrivers.mts'
export type Vault = {
  isEncryptionAvailable: () => boolean
  getSelectedStorageBackend?: () => string | undefined
  encryptString?: (text: string) => Uint8Array | Promise<Uint8Array>
  decryptString?: (data: Buffer) => string | Promise<string>
}
type Profile = { id: string; model: string; label: string; base: string; effort?: string; secret?: string }
export type MemberConfig = {
  done: boolean
  profiles: Profile[]
  disabled: string[]
  drivers?: DriverRow[]
  options: object
}
type MemberInput = {
  action: string
  id?: string
  task?: unknown
  bindings?: string[]
  key?: string
  name?: string
  model?: string
  base?: string
  effort?: string
  enabled?: boolean
  allTiers?: boolean
  ticket?: string
  discovery?: string
  executable?: string
  path?: string
}
const exec = promisify(execFile)
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const now = () => new Date().toISOString()

function endpoint(value: string) {
  const url = new URL(value)
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))
  )
    throw Error('请使用 HTTPS 或本机 HTTP 地址，不要在地址中填写密钥。')
  return url.href.replace(/\/+$/, '').replace(/\/chat\/completions$/, '')
}

export function secureVault(encryption: Vault) {
  return encryption.isEncryptionAvailable() && encryption.getSelectedStorageBackend?.() !== 'basic_text'
}
export function memberCenter(
  profile: string,
  encryption: Vault,
  { pickExecutable, execute, roots }: DriverOptions = {}
) {
  const file = path.join(profile, 'members.json')
  let config: MemberConfig = { done: false, disabled: [], profiles: [], options: {} }
  let unreadable = false
  try {
    if (existsSync(file)) {
      const saved = JSON.parse(readFileSync(file, 'utf8'))
      if (!Array.isArray(saved.profiles) || !Array.isArray(saved.disabled) || !saved.options) throw Error()
      if (saved.profiles.some((row: Profile) => typeof row?.id !== 'string' || !row.id.startsWith('api-')))
        throw Error()
      ensureDriverRows(saved.drivers)
      config = saved
    }
  } catch {
    unreadable = true
  }
  const pending = new Map<string, { deadline: number; bindings: string }>()
  const checks = new Map()
  type Runtime = typeof import('../backend/src/orchestration/drivers/runtime.mts')
  type Hub = NonNullable<Parameters<Runtime['driverRuntime']>[0]['memberHub']>
  type Hooks = Parameters<Hub['bind']>[0]
  type Member = ReturnType<Hooks['list']>[number] & {
    capabilities?: { cli?: boolean }
    reasoningEffort?: string
    desktopCli?: boolean
    health?: { status?: string; reason?: string; checkedAt?: string; remaining?: number | null }
    testConnection?: () => Promise<object>
    preparePlanning?: (force: boolean) => Promise<object>
    current?: () => boolean
    endpoint?: string
  }
  type MemberApi = Omit<Hooks, 'list' | 'refreshCats'> & {
    list: () => Member[]
    refreshCats?: Hooks['refreshCats']
  }
  let core: MemberApi
  function save(next: MemberConfig) {
    if (unreadable) throw Error('成员配置读取失败，已保留原文件。')
    writeFileSync(`${file}.tmp`, JSON.stringify(next), { encoding: 'utf8', mode: 0o600 })
    renameSync(`${file}.tmp`, file)
    config = next
    pending.clear()
    sync()
  }
  async function open(secret: string | undefined) {
    if (!secret) return ''
    if (!secureVault(encryption) || !encryption.decryptString) throw Error('系统凭据加密不可用。')
    return encryption.decryptString(Buffer.from(secret, 'base64'))
  }
  async function seal(value: string) {
    if (!secureVault(encryption) || !encryption.encryptString) throw Error('系统凭据加密不可用，未写入配置。')
    const encrypted = await encryption.encryptString(value)
    return Buffer.from(encrypted).toString('base64')
  }
  const drivers = memberDrivers({ config: () => config, save, open, seal, pickExecutable, execute, roots })
  const key = (row: Profile) => open(row.secret)
  function adapter(row: Profile) {
    const { id, model, label, base, effort } = row
    return {
      agentId: id,
      providerId: 'compatible',
      displayName: label,
      modelId: model,
      reasoningEffort: effort,
      explicit: true,
      connectionId: id,
      accessMode: 'api_key',
      connection: { connectionId: id, accountKey: id, configVersion: id },
      health: checks.get(id)?.status === 'unavailable' ? checks.get(id) : { status: 'available' },
      capabilities: {
        tags: ['text'],
        inputTypes: ['text', 'image'],
        tools: [],
        skills: [],
        cancelMode: 'best_effort',
      },
      async run({
        prompt,
        images = [],
        signal,
        onRequestId,
      }: {
        prompt: string
        images?: string[]
        signal: AbortSignal
        onRequestId?: (id: string | null) => void
      }) {
        if (!config.profiles.includes(row) || config.disabled.includes(id))
          return { status: 'not_started', reason: 'CONNECTION_CHANGED' }
        try {
          const token = await key(row)
          if (!config.profiles.includes(row) || config.disabled.includes(id))
            return { status: 'not_started', reason: 'CONNECTION_CHANGED' }
          const result = await completion(
            `${base}/chat/completions`,
            token,
            model,
            {
              handoffPrompt: prompt,
              images,
              signal,
              onRequestId,
              reasoningEffort: effort,
              maxOutputTokens: 8192,
            },
            '兼容 API'
          )
          const ok =
            typeof result.rawResponse === 'string' &&
            result.rawResponse.trim() &&
            !result.truncated &&
            result.rawResponse.length <= 2000000
          return {
            status: ok ? 'succeeded' : 'failed',
            summary: ok ? result.rawResponse : undefined,
            usage: result.usage,
            receipt: result.receipt,
            reason: ok ? undefined : 'INVALID_MODEL_OUTPUT',
          }
        } catch {
          return { status: 'unknown', reason: 'EXTERNAL_OUTCOME_UNKNOWN' }
        }
      },
    }
  }
  function sync() {
    if (!core) return
    core.apply({
      disabled: config.disabled,
      custom: [...config.profiles.map(adapter), ...drivers.agents()],
      options: config.options,
    })
  }
  function snapshot() {
    const members = core.list().map((a) => {
      const row = config.profiles.find((r) => r.id === a.agentId)
      const health = checks.get(a.agentId) ?? a.health
      return {
        cli: a.capabilities?.cli,
        id: a.agentId,
        name: a.displayName,
        model: a.modelId,
        provider: a.providerId,
        custom: !!row,
        enabled: !config.disabled.includes(a.agentId),
        checkedAt: health?.checkedAt,
        remaining: health?.remaining,
        status: health?.checkedAt ? health.status : 'unknown',
        reason: health?.reason,
        effort: a.reasoningEffort,
        base: row?.base,
        hasKey: !!row?.secret,
      }
    })
    return {
      members,
      drivers: drivers.view(),
      done: config.done,
      encryption: secureVault(encryption),
      unreadable,
    }
  }
  async function test(a: Member) {
    const row = config.profiles.find((r) => r.id === a.agentId)
    if (a.providerId === 'antigravity') {
      if (!core.refreshCats) throw Error('缺少连接检测')
      await core.refreshCats(true)
      return a.health
    }
    if (a.testConnection) return a.testConnection()
    if (a.preparePlanning) return a.preparePlanning(a.explicit === true)
    async function applyAProviderIdBailian() {
      if (!row && a.providerId === 'bailian') {
        // Use the existing adapter's account binding. Do not send a paid inference.
        if (!a.current?.()) throw Error('连接已变化')
        return { status: 'configured', reason: '已绑定百炼账号。实际用量以任务回执为准。', checkedAt: now() }
      }
      const base = row ? row.base : a.endpoint
      if (!base) throw Error('没有可用地址')
      const token = row ? await key(row) : ''
      const res = await fetch(`${base}/models`, {
        signal: AbortSignal.timeout(9000),
        redirect: 'error',
        headers: token ? { authorization: `Bearer ${token}` } : {},
      })
      if (!res.ok)
        return {
          status: res.status === 401 || res.status === 403 ? 'unavailable' : 'unknown',
          reason: `模型目录返回 HTTP ${res.status}，请检查地址、密钥及模型权限。`,
          checkedAt: now(),
        }
      const json = await res.json()
      const found = Array.isArray(json.data) && json.data.some((m: { id: string }) => m.id === a.modelId)
      return {
        status: found ? 'available' : 'unknown',
        reason: found ? '模型目录已确认' : '目录未列出此模型，请核对模型 ID。',
        checkedAt: now(),
      }
    }
    if (a.providerId === 'bailian' || row || a.agentId === 'local-text') {
      return await applyAProviderIdBailian()
    }
    return { status: 'unknown', checkedAt: now() }
  }
  async function invoke({ action, id = '', ...body }: MemberInput) {
    async function handleEnvironment() {
      const [cli, git] = await Promise.all([
        desktopCliStatus().catch(() => ({ codex: false, neko: false })),
        exec(process.platform === 'win32' ? 'git.exe' : 'git', ['--version'], {
          windowsHide: true,
          timeout: 4000,
        })
          .then((x) => x.stdout.trim())
          .catch(() => null),
      ])
      return {
        codex: !!cli.codex,
        agy: !!cli.neko,
        git,
        node: process.versions.node,
        shell:
          process.platform !== 'win32'
            ? existsSync('/bin/bash')
              ? 'bash'
              : 'sh'
            : existsSync(path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'PowerShell/7/pwsh.exe'))
              ? 'PowerShell 7'
              : 'Windows PowerShell',
      }
    }
    if (action === 'environment') {
      return await handleEnvironment()
    }
    function handlePermit() {
      for (const [k, grant] of pending) if (grant.deadline < Date.now()) pending.delete(k)
      const bindings = body.bindings ?? []
      if (
        !Array.isArray(bindings) ||
        bindings.some((id) => typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id))
      )
        throw Error('请重新确认工友连接。')
      pending.set(hash(body.task), { deadline: Date.now() + 60000, bindings: hash([...bindings].sort()) })
      return
    }
    if (action === 'permit') {
      return handlePermit()
    }
    if (action === 'discoverDrivers') {
      const discovery = await drivers.discover(id)
      return { ...snapshot(), discovery }
    }
    if (action === 'chooseDriver') {
      const choice = await drivers.choose(id)
      return { ...snapshot(), choice }
    }
    if (action === 'saveDriver' || action === 'removeDriver') {
      if (action === 'saveDriver') await drivers.configure(id, body)
      else drivers.remove(id)
      checks.delete(id)
      return snapshot()
    }
    if (action === 'finish') save({ ...config, done: true })
    async function handleSave() {
      const old = config.profiles.find((r) => r.id === id)
      const base = endpoint((body.base ?? '').trim())
      const model = (body.model ?? '').trim(),
        label = (body.name ?? '').trim()
      if (!label || label.length > 40 || !model || model.length > 160 || /[\r\n]/.test(label + model))
        throw Error('请填写名称与模型 ID')
      let secret = old?.base === base ? old.secret : undefined
      const token = body.key?.trim()
      if (token) {
        secret = await seal(token)
        if (old && !config.profiles.includes(old)) throw Error('成员配置已更新，请重新打开。')
      } else if (old?.secret && old.base !== base) throw Error('地址已变更，请为新地址重新输入密钥')
      const effort = ['low', 'medium', 'high'].includes(body.effort ?? '') ? body.effort : undefined
      // A new binding cannot receive calls from a plan approved for the old address.
      const entry = { id: `api-${randomUUID()}`, label, base, model, secret, effort }
      save({
        ...config,
        disabled: config.disabled.filter((v) => v !== id),
        profiles: [...config.profiles.filter((r) => r.id !== id), entry],
      })
      checks.delete(id)
    }
    if (action === 'save') {
      await handleSave()
    }
    async function applyTestToggleRemove() {
      const a = core.list().find((a) => a.agentId === id)
      if (!a) throw Error('此成员已变更，请重新打开接入中心。')
      const handleTest = async () => {
        let result: Member['health'],
          failed = false
        try {
          result = await test(a)
        } catch {
          failed = true
          result = {
            status: 'unavailable',
            checkedAt: now(),
            reason: '连接未成功，请检查网络、客户端登录和接口地址。',
          }
        }
        if (a.providerId === 'antigravity') {
          // One CLI refresh updates every tier. Do not mask later health changes with per-ID cache entries.
          for (const cat of core.list().filter((m) => m.providerId === 'antigravity')) {
            if (failed) checks.set(cat.agentId, result)
            else checks.delete(cat.agentId)
          }
        } else if (!a.desktopCli) checks.set(id, result)
        if (a.providerId === 'openai') a.health = result
        sync()
      }
      if (action === 'test') {
        await handleTest()
      }
      const handleToggle = () => {
        const ids =
          body.allTiers === true && a.providerId === 'antigravity'
            ? core
                .list()
                .filter((m) => m.providerId === 'antigravity')
                .map((m) => m.agentId)
            : [id]
        const disabled = config.disabled.filter((v) => !ids.includes(v))
        if (!body.enabled) disabled.push(...ids)
        save({ ...config, disabled })
      }
      if (action === 'toggle') {
        handleToggle()
      }
      if (action === 'remove' && a.explicit)
        save({
          ...config,
          profiles: config.profiles.filter((r) => r.id !== id),
          disabled: config.disabled.filter((v) => v !== id),
        })
      function handleConfigure() {
        if (
          id !== 'codex' ||
          !body.model ||
          !isValidGptModelId(body.model) ||
          !['', 'low', 'medium', 'high', 'xhigh'].includes(body.effort ?? '')
        )
          throw Error('请检查 Codex 模型和思考档位。')
        checks.delete(id)
        save({
          ...config,
          options: {
            ...config.options,
            codex: { model: (body.model ?? '').trim(), effort: body.effort || undefined },
          },
        })
      }
      if (action === 'configure') {
        handleConfigure()
      }
    }
    if (['test', 'toggle', 'remove', 'configure'].includes(action)) {
      await applyTestToggleRemove()
    } else if (!['list', 'save', 'finish'].includes(action)) {
      throw Error('不支持的接入中心操作。')
    }
    return snapshot()
  }
  return {
    file,
    invoke,
    bind(api: MemberApi) {
      core = api
      sync()
    },
    consume(input: unknown, bindings: string[] = []) {
      const key = hash(input),
        grant = pending.get(key)
      pending.delete(key)
      return !!grant && grant.deadline > Date.now() && grant.bindings === hash([...bindings].sort())
    },
  }
}
