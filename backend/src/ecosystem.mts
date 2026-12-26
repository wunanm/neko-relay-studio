import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { realpath } from 'node:fs/promises'
import path from 'node:path'
import { acpPool } from './acpPool.mjs'
import { errorInfo } from './errorInfo.mjs'
import { hostSettings } from './settings.mjs'

function requireValue(test: unknown, message: string): asserts test {
  if (!test) throw Error(message)
}
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const short = (s: unknown, n: number): s is string =>
  typeof s === 'string' && !!s.trim() && s.length <= n && !/[^\x20-\uffff]/.test(s)
const version = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/
const newer = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true }) > 0
const rights = ['tasks.count', 'tasks.draft']
const acpRights = ['agent.launch', 'agent.prompt']

type PluginBody = {
  schema: 1
  id: string
  name: string
  publisher: string
  source: string
  permissions: string[]
  description: string
  checklist?: string[]
  draft?: string
  version: string
}
type PluginInfo = PluginBody & {
  file?: never
  args?: never
  kind: 'plugin'
  fingerprint: string
  hash: string
}
type AcpInfo = {
  publisher?: never
  source?: never
  description?: never
  checklist?: never
  draft?: never
  kind: 'acp'
  id: string
  name: string
  version: string
  file: string
  args: string[]
  permissions: string[]
  fingerprint: string
  hash: string
}
type ExtensionPackage = { info: PluginInfo | AcpInfo; raw?: string }
type Installed = ExtensionPackage & {
  revision: string
  enabled: boolean
  grants: string[]
  agentId?: string
  previous?: ExtensionPackage
}
type Request = {
  op: string
  id?: string
  name?: string
  args?: string[]
  version?: string
  token?: string
  raw?: string
  confirm?: boolean
  revision?: string
  permission?: string
}
type Prompt = { signal?: AbortSignal; prompt?: string; taskId?: string; onDelta?: (delta: object) => void }
type Host = {
  dataFile: string
  pickProgram: () => Promise<string | undefined | null> | string | undefined
  counts: () => unknown
  onAgents: (agents: import('./orchestration/drivers/runtime.mjs').Driver[]) => void
}
export function inspectPackage(raw: string): PluginInfo {
  requireValue(typeof raw === 'string' && Buffer.byteLength(raw) <= 65536, '请选择 64 KiB 以内的插件包。')
  let body: PluginBody, fingerprint: string
  try {
    const { payload, publicKey, signature } = JSON.parse(raw)
    const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' })
    if (
      key.asymmetricKeyType !== 'ed25519' ||
      typeof payload !== 'string' ||
      !verify(null, Buffer.from(payload), key, Buffer.from(signature, 'base64'))
    )
      throw Error()
    body = JSON.parse(payload)
    fingerprint = digest(key.export({ type: 'spki', format: 'der' }))
  } catch {
    throw Error('插件签名无效或文件已损坏。')
  }
  const { schema, id, name, publisher, source, permissions, description, checklist, draft } = body
  requireValue(
    schema === 1 &&
      short(id, 64) &&
      /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/.test(id) &&
      short(name, 48) &&
      short(publisher, 80) &&
      short(description, 300) &&
      short(body.version, 24) &&
      version.test(body.version),
    '请检查插件标识、发布者、说明和三段式版本号。'
  )
  requireValue(
    Object.keys(body).every((k) =>
      [
        'schema',
        'id',
        'name',
        'publisher',
        'source',
        'version',
        'permissions',
        'description',
        'checklist',
        'draft',
      ].includes(k)
    ),
    '插件包含不支持的字段，仅接受声明式扩展。'
  )
  requireValue(
    short(source, 300) && /^https:\/\/[^/?#@]+(?:\/[^?#]*)?$/.test(source) && !new URL(source).username,
    '请提供发布者的 HTTPS 来源地址。'
  )
  requireValue(
    Array.isArray(permissions) &&
      permissions.every((k) => rights.includes(k)) &&
      new Set(permissions).size === permissions.length,
    '插件声明了不支持或重复的权限。'
  )
  requireValue(
    checklist === undefined ||
      (Array.isArray(checklist) &&
        checklist.length > 0 &&
        checklist.length <= 16 &&
        checklist.every((x) => short(x, 120))),
    '检查清单只允许 1 到 16 条短文本。'
  )
  requireValue(
    permissions.includes('tasks.draft')
      ? typeof draft === 'string' && draft.trim() && draft.length <= 3000
      : draft === undefined,
    '任务草稿与所需权限不一致。'
  )
  requireValue(checklist || permissions.length, '插件没有可用动作。')
  return { ...body, kind: 'plugin', fingerprint, hash: digest(raw) }
}

async function hashProgram(file: string) {
  const hash = createHash('sha256')
  for await (const buf of createReadStream(file)) hash.update(buf)
  return hash.digest('hex')
}
async function checkProgram(info: { file: string; fingerprint: string }) {
  requireValue(
    path.isAbsolute(info.file) && (await hashProgram(info.file)) === info.fingerprint,
    'ACP 程序内容已变化，请重新核对版本与指纹。'
  )
}
function describe(row: Installed) {
  const {
    kind,
    id,
    name,
    version: ver,
    publisher,
    source,
    description,
    permissions,
    fingerprint,
    hash,
    checklist,
    draft,
    file,
    args,
  } = row.info
  return {
    kind,
    id,
    name,
    version: ver,
    publisher,
    source,
    description,
    permissions,
    fingerprint,
    hash,
    checklist,
    draft,
    file,
    args,
    enabled: row.enabled,
    grants: row.grants,
    revision: row.revision,
    previous: row.previous?.info.version,
    previousHash: row.previous?.info.hash,
    agentId: row.agentId,
  }
}
function readRelease(release: ExtensionPackage): ExtensionPackage {
  const info = release.raw !== undefined ? inspectPackage(release.raw) : release.info
  if (release.raw === undefined) {
    const { file, args, fingerprint, name, id, version: ver } = info
    requireValue(
      info.kind === 'acp' && info.hash === digest(JSON.stringify([file, args, fingerprint, name, id, ver])),
      'ACP 设置损坏。'
    )
    return { info: { ...info, permissions: acpRights } }
  }
  return { info, raw: release.raw }
}
function sameSource(old: ExtensionPackage['info'], info: ExtensionPackage['info']) {
  if (!old) return
  requireValue(info.kind === old.kind && info.id === old.id, '扩展标识已变化。')
  if (info.kind === 'plugin')
    requireValue(
      info.fingerprint === old.fingerprint && info.publisher === old.publisher && info.source === old.source,
      '发布者、公钥或来源与已安装版本不符。'
    )
}
function enabled(row: Installed, key: string) {
  return row?.enabled && row.grants.includes(key)
}

// Management stays on the desktop IPC bridge. External packages are data, never imported as JS.
export function createEcosystem({ dataFile, pickProgram, counts, onAgents }: Host) {
  const settings = hostSettings(dataFile, 'ecosystem')
  const { file } = settings
  const active = new Map<AbortController, Installed>()
  const sessions = acpPool()
  let closing: ReturnType<typeof sessions.close>
  let state: Installed[] = [],
    tail = Promise.resolve(),
    pending: null | { token: string; release: ExtensionPackage; revision?: string; until: number },
    closed = false,
    broken = false
  const list = () => state.map(describe)
  async function start() {
    try {
      state = settings.read((doc: { schema: number; items: Installed[] }) => {
        if (doc.schema !== 1 || !Array.isArray(doc.items) || doc.items.length > 64) throw Error()
        return doc.items.map((row) => {
          const release = readRelease(row)
          const previous = row.previous && readRelease(row.previous)
          if (previous) sameSource(release.info, previous.info)
          if (
            typeof row.enabled !== 'boolean' ||
            !Array.isArray(row.grants) ||
            row.grants.some((p: string) => !row.enabled || !release.info.permissions.includes(p))
          )
            throw Error()
          return {
            ...release,
            previous,
            revision: row.revision,
            enabled: row.enabled,
            grants: row.grants,
            agentId: row.agentId,
          }
        })
      })
      refresh()
    } catch (err) {
      if (errorInfo(err).code !== 'ENOENT') {
        state = []
        broken = true
      }
    }
  }
  async function save(items: Installed[]) {
    settings.save({ schema: 1, items })
    state = items
    refresh()
  }
  function allowed(row: Installed, probe: boolean) {
    return (
      !closed &&
      state.includes(row) &&
      enabled(row, 'agent.launch') &&
      (probe || enabled(row, 'agent.prompt'))
    )
  }
  async function invoke(
    row: Installed,
    { prompt = undefined, signal = undefined, onDelta = undefined, taskId = '' }: Prompt,
    probe = false
  ) {
    requireValue(allowed(row, probe), '请先授权此 ACP 程序。')
    const controller = new AbortController()
    active.set(controller, row)
    try {
      requireValue(row.info.kind === 'acp', '请选择 ACP 程序。')
      await checkProgram(row.info)
      settings.assertCurrent()
      requireValue(allowed(row, probe), '授权已变化，请重新确认。')
      const { file, args } = row.info
      // No relay credentials, project directory or inherited tool servers.
      const env = Object.fromEntries(
        Object.entries(process.env).filter(([k]) =>
          /^(systemroot|windir|path|pathext|temp|tmp|home|userprofile|appdata|localappdata|lang)$/i.test(k)
        )
      )
      const result = await sessions.run(
        row,
        taskId,
        { file, args, env },
        {
          handoffPrompt: prompt,
          onDelta,
          probe,
          signal: AbortSignal.any([
            controller.signal,
            signal ?? AbortSignal.timeout(15000),
            AbortSignal.timeout(180000),
          ]),
        }
      )
      if (!allowed(row, probe))
        throw Object.assign(Error('授权已撤销。'), { submitted: !probe, code: 'ACP_REVOKED' })
      return result
    } finally {
      active.delete(controller)
    }
  }
  function refresh() {
    sessions.retain((row) => state.some((item) => item === row) && !closed)
    for (const [controller, row] of active) if (!state.includes(row) || closed) controller.abort()
    onAgents(
      state
        .filter(
          (row): row is Installed & { agentId: string } =>
            row.info.kind === 'acp' && typeof row.agentId === 'string' && allowed(row, false)
        )
        .map((row) => ({
          agentId: row.agentId,
          modelId: `${row.info.name} ${row.info.version}`,
          displayName: row.info.name,
          providerId: 'acp',
          explicit: true,
          connectionId: row.agentId,
          health: { status: 'available' },
          capabilities: { tags: ['text'], tools: [], inputTypes: ['text'] },
          async run(args: Prompt) {
            try {
              const { rawResponse, usage } = await invoke(row, args)
              return { status: 'succeeded', summary: rawResponse, usage }
            } catch (error) {
              const reason = /^ACP_[A-Z_]+$/.test(String(errorInfo(error).code))
                ? errorInfo(error).code
                : 'ACP_UNAVAILABLE'
              return {
                status: errorInfo(error).submitted ? 'unknown' : 'not_started',
                reason,
                ...(Number.isSafeInteger(errorInfo(error).rpcCode) && { rpcCode: errorInfo(error).rpcCode }),
              }
            }
          },
        }))
    )
  }
  async function preview(input: Request) {
    let release: ExtensionPackage
    pending = null
    if (input.op === 'preview') {
      requireValue(typeof input.raw === 'string', '请选择插件包。')
      release = { info: inspectPackage(input.raw), raw: input.raw }
    } else {
      const name = input.name?.trim(),
        ver = input.version
      requireValue(short(name, 48) && short(ver, 24) && version.test(ver), '请填写名称和三段式版本号。')
      const args = input.args
      requireValue(
        Array.isArray(args) &&
          args.length <= 12 &&
          args.every(
            (arg) => short(arg, 200) && !/(token|password|secret|api[-_]?key|bearer|^sk-)/i.test(arg)
          ),
        '仅允许最多 12 个非敏感的短参数，不能包含凭据。'
      )
      const selected = await pickProgram()
      if (!selected) return { items: list() }
      const file = await realpath(selected)
      requireValue(!file.startsWith('\\\\'), '请选择本机程序。')
      const fingerprint = await hashProgram(file)
      const id = input.id || `acp.${randomUUID()}`
      const info: AcpInfo = {
        kind: 'acp',
        file,
        args,
        fingerprint,
        id,
        name,
        version: ver,
        permissions: acpRights,
        hash: digest(JSON.stringify([file, args, fingerprint, name, id, ver])),
      }
      release = { info }
    }
    const info = release.info,
      old = state.find((row) => row.info.id === info.id)
    if (input.id) requireValue(old && input.id === info.id, '请选择同一个扩展的新版本。')
    if (old) {
      sameSource(old.info, info)
      requireValue(newer(info.version, old.info.version), '升级需要更高的版本号。')
    }
    const token = randomUUID()
    pending = { token, release, revision: old?.revision, until: Date.now() + 300000 }
    return {
      items: list(),
      preview: {
        ...info,
        token,
        previous: old?.info.version,
        added: info.permissions.filter((p) => !old?.info.permissions.includes(p)),
      },
    }
  }
  async function manage(input: Request) {
    requireValue(!closed && !broken, '扩展配置无法读取，请检查本机扩展库。')
    settings.assertCurrent()
    const { op, id, permission } = input
    if (op === 'list') return { items: list() }
    if (op === 'preview' || op === 'program') return preview(input)
    async function handleInstall() {
      requireValue(
        pending && input.token === pending.token && Date.now() < pending.until && input.confirm === true,
        '请重新核对来源与授权。'
      )
      const { release, revision } = pending
      pending = null
      const old = state.find((row) => row.info.id === release.info.id)
      requireValue(old?.revision === revision && (old || state.length < 64), '扩展已变化或达到 64 个上限。')
      if (release.info.kind === 'acp') await checkProgram(release.info)
      const changed: Installed = {
        ...release,
        previous: old && { info: old.info, raw: old.raw },
        revision: randomUUID(),
        enabled: false,
        grants: [],
      }
      await save([changed, ...state.filter((row) => row !== old)])
      return { items: list() }
    }
    if (op === 'install') {
      return await handleInstall()
    }
    const selected = state.find((row) => row.info.id === id)
    requireValue(selected && selected.revision === input.revision, '扩展版本已变化，请刷新。')
    const current = selected
    const { info } = current
    async function handleRun() {
      requireValue(info.kind === 'plugin' && current.enabled, '请先启用插件。')
      const allowed = (key: string) => enabled(current, key) && info.permissions.includes(key)
      return {
        items: list(),
        result: {
          id,
          checklist: info.checklist,
          stats: allowed('tasks.count') ? await counts() : undefined,
          draft: allowed('tasks.draft') ? info.draft : undefined,
        },
      }
    }
    if (op === 'run') {
      return await handleRun()
    }
    if (op === 'probe') {
      requireValue(info.kind === 'acp', '请选择 ACP 程序。')
      // Do not hold the configuration queue while waiting for the child process.
      return { probe: current }
    }
    let next: Installed | null = { ...current, revision: randomUUID() }
    async function handleRollback() {
      requireValue(current.previous, '没有可回退版本。')
      const release = readRelease(current.previous)
      if (info.kind === 'acp' && release.info.kind === 'acp') await checkProgram(release.info)
      next = { ...release, enabled: false, grants: [], revision: randomUUID() }
    }
    async function handleEnable() {
      requireValue(next, '未知扩展操作。')
      if (op === 'enable' && info.kind === 'acp') await checkProgram(info)
      next.enabled = op === 'enable'
      next.grants = []
    }
    function handleGrant() {
      requireValue(next && permission, '权限无效或扩展未启用。')
      requireValue(current.enabled && info.permissions.includes(permission), '权限无效或扩展未启用。')
      next.grants = current.grants.filter((key: string) => key !== permission)
      if (op === 'grant') next.grants.push(permission)
    }
    if (op === 'remove') next = null
    else if (op === 'rollback') {
      await handleRollback()
    } else if (op === 'enable' || op === 'disable') {
      await handleEnable()
    } else if (op === 'grant' || op === 'revoke') {
      handleGrant()
    } else throw Error('未知扩展操作。')
    if (next && info.kind === 'acp') next.agentId = `acp-${randomUUID()}`
    await save(state.flatMap((row) => (row === current ? (next ? [next] : []) : [row])))
    return { items: list() }
  }
  return {
    file,
    start,
    close() {
      if (closing) return closing
      closed = true
      refresh()
      closing = sessions.close()
      return closing
    },
    async desktop(input: Request): Promise<{
      items: ReturnType<typeof list>
      preview?: Awaited<ReturnType<typeof preview>>['preview']
      message?: string
      result?: { id?: string; checklist?: string[]; stats?: unknown; draft?: string }
    }> {
      const job = tail.then(() => manage(input))
      tail = job.then(
        () => {},
        () => {}
      )
      const result = await job
      if (!('probe' in result)) return result
      const probe = await invoke(result.probe, {}, true)
      return { items: list(), message: `ACP v1 握手成功 · ${probe.name}` }
    },
  }
}
