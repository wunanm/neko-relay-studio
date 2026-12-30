import { errorInfo } from './errorInfo.mts'

type ToolManifest = { hash: string; identity: string; names: string[] }
type ServerSnapshot = { name: string; url: string; pin?: ToolManifest }
type StoredServer = ServerSnapshot & { id: string; previous?: ServerSnapshot }

import { createHash, randomUUID } from 'node:crypto'
import { endpoint, session } from './mcpHttp.mts'
import { hostSettings } from './settings.mts'
import { httpError } from './storage.mts'

type State = { schema: number; servers: StoredServer[]; history: object[] }
type Client = ReturnType<typeof session>
type ToolResult = Awaited<ReturnType<Client['call']>>
type Tools = Awaited<ReturnType<Client['catalog']>>['tools']
type Live = {
  client: Client
  status: string
  connection: string
  grants: Set<string>
  epochs: Map<string, string>
  used: Set<string>
  results: Map<string, ToolResult>
  tools?: Tools
  version?: string
  manifest?: ToolManifest
  busy?: string
  cancel?: AbortController
}
type Binding = {
  id: string
  connection: string
  tool: string
  hash: string
  args: object
  name?: string
  queries?: object[]
  until?: number
  grant?: string
}
type Operation = {
  op: string
  name?: string
  url?: string
  hash?: string
  args?: object
  confirm?: boolean
  id?: string
  tool?: string
  connection?: string
}
type Scope = {
  binding: Binding
  signal: AbortSignal
  key?: string
  taskId: string
  invocationId: string
  index?: number
}
function check(ok: unknown, message: string, status = 400): asserts ok {
  if (!ok) throw httpError(status, message)
}
function manifest(
  url: string,
  result: Awaited<ReturnType<ReturnType<typeof session>['catalog']>>
): ToolManifest {
  const tools = result.tools.slice().sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const value = JSON.stringify([url, result.identity, result.version, tools], (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]])
        )
      : v
  )
  return {
    hash: createHash('sha256').update(value).digest('hex'),
    identity: result.identity,
    names: tools.map((t) => t.name),
  }
}
const snapshot = ({ name, url, pin }: ServerSnapshot): ServerSnapshot => ({ name, url, pin })

export function createMcpManager(
  dataFile: string,
  { readTools = [] }: { readTools?: Set<string> | string[] } = {}
) {
  // Only a host-configured manifest hash + exact tool name can grant multiple reads.
  const readers = readTools instanceof Set ? readTools : new Set(readTools)
  const canRead = (hash: string, tool: string) => readers.has(`${hash}:${tool}`)
  const settings = hostSettings(dataFile, 'mcp')
  const { file } = settings
  const live = new Map<string, Live>(),
    closing = new Set<Promise<void>>()
  let state: State,
    stopped = false,
    tail = Promise.resolve()
  async function load() {
    if (state) {
      settings.assertCurrent()
      return
    }
    try {
      state = settings.read((doc: State) => {
        if (
          doc.schema !== 1 ||
          !Array.isArray(doc.servers) ||
          !Array.isArray(doc.history) ||
          !doc.servers.every(
            (s: { id: string; name: string; url: string }) =>
              typeof s.id === 'string' && typeof s.name === 'string' && endpoint(s.url) === s.url
          )
        )
          throw Error()
        return doc
      })
    } catch (e) {
      if (errorInfo(e).code !== 'ENOENT')
        throw httpError(409, 'MCP 配置损坏，已停止连接。请检查本机设置文件。')
      state = { schema: 1, servers: [], history: [] }
    }
  }
  async function save(next: State) {
    settings.save(next)
    state = next
  }
  function serial<T>(fn: () => T | Promise<T>): Promise<T> {
    const next = tail.then(async () => {
      await load()
      return fn()
    })
    tail = next.then(
      () => {},
      () => {}
    )
    return next
  }
  function disconnect(id: string) {
    const entry = live.get(id)
    live.delete(id)
    if (!entry) return
    entry.cancel?.abort()
    const p = entry.client.close().finally(() => closing.delete(p))
    closing.add(p)
  }
  function view() {
    return {
      servers: state.servers.map((s) => {
        const entry = live.get(s.id)
        return {
          ...s,
          status: entry?.status || 'offline',
          version: entry?.version,
          connection: entry?.connection,
          manifest: entry?.manifest,
          changed: !!(s.pin && entry?.manifest && s.pin.hash !== entry.manifest.hash),
          tools:
            entry?.tools?.map((t: { name: string }) => ({
              ...t,
              ...(canRead(entry.manifest?.hash ?? '', t.name) && { repeatedRead: true }),
            })) || [],
          grants: [...(entry?.grants || [])],
          busy: entry?.busy,
        }
      }),
      history: state.history,
    }
  }
  function active(id: string, connection: unknown) {
    const entry = live.get(id)
    check(
      entry && entry.connection === connection && entry.status === 'online',
      '连接已变化，请刷新后重新授权。',
      409
    )
    check(entry.manifest && entry.tools, '连接清单未就绪。', 409)
    return entry as Live & { manifest: ToolManifest; tools: Tools }
  }
  // Per-task scope is supplied only by the host, never from HTTP input.
  function bind(input: Binding): Binding {
    const { id, connection, tool, hash, args } = input
    const entry = active(id, connection)
    const server = state.servers.find((s) => s.id === id)
    check(
      hash && hash === server?.pin?.hash && hash === entry.manifest.hash && entry.grants.has(tool),
      'MCP 工具未授权或清单已变更，请重新选择。',
      403
    )
    const spec = entry.tools.find((t: { name: string }) => t.name === tool)
    check(server && spec, '工具未登记。', 404)
    check(
      args &&
        typeof args === 'object' &&
        !Array.isArray(args) &&
        Buffer.byteLength(JSON.stringify(args)) <= 2048 &&
        (!Array.isArray(spec.schema.required) ||
          spec.schema.required.every((k: unknown) => typeof k === 'string' && Object.hasOwn(args, k))),
      '请提供 MCP 工具的必填参数，限 2 KiB 以内的 JSON 对象。'
    )
    if (input.queries !== undefined) {
      check(canRead(hash, tool), '宿主未将此工具登记为只读。', 403)
      check(
        Array.isArray(input.queries) && input.queries.length >= 1 && input.queries.length <= 8,
        '只读查询最多八项。'
      )
      const queries = input.queries.map((args: object) => bind({ id, connection, tool, hash, args }).args)
      check(
        new Set(queries.map((q: unknown) => JSON.stringify(q))).size === queries.length,
        '请合并重复查询。'
      )
      const until = input.grant ? input.until : Date.now() + 15 * 60000
      check(
        typeof until === 'number' && Number.isSafeInteger(until) && until > Date.now(),
        '本次只读工具授权已过期。',
        403
      )
      return {
        id,
        connection,
        tool,
        hash,
        args: queries[0],
        queries,
        until,
        name: server.name,
        grant: entry.epochs.get(tool),
      }
    }
    return {
      id,
      connection,
      tool,
      hash,
      args: structuredClone(args),
      name: server.name,
      grant: entry.epochs.get(tool),
    }
  }
  function verify(binding: Binding) {
    const current = bind(binding)
    check(binding.grant && binding.grant === current.grant, '工具授权已变化，请重新选择。', 403)
  }
  async function manage(input: Operation, scope?: Scope) {
    const { op, id = '', tool = '', connection } = input
    if (op === 'refresh') {
      const candidates = await serial(() =>
        [...live.entries()].filter(([, v]) => v.status === 'online' && !v.busy)
      )
      await Promise.all(
        candidates.map(async ([key, s]) => {
          try {
            await s.client.ping()
          } catch {
            await serial(() => {
              if (live.get(key) === s && !s.busy) disconnect(key)
            })
          }
        })
      )
      return serial(view)
    }
    const action = await serial(async () => {
      check(!stopped, '服务已关闭。', 409)
      if (op === 'list') return view()
      const target = op === 'add' ? undefined : state.servers.find((s) => s.id === id)
      if (op !== 'add') check(target, '未找到 MCP 服务。', 404)
      if (op === 'rollback') {
        check(target, '未找到 MCP 服务。', 404)
        check(
          target.previous && target.previous.url === endpoint(target.previous.url),
          '没有可回退的服务配置。'
        )
        check(
          !state.servers.some(
            (s) => s !== target && (s.url === target.previous?.url || s.name === target.previous?.name)
          ),
          '旧地址或名称已被使用。'
        )
        const previous = target.previous
        disconnect(id)
        await save({
          ...state,
          servers: state.servers.map((s) => (s === target ? { id, ...snapshot(previous) } : s)),
        })
        return view()
      }
      async function handleAdd() {
        const servers = state.servers.filter((s) => s !== target)
        if (op !== 'remove') {
          const name = typeof input.name === 'string' ? input.name.trim() : '',
            url = endpoint(input.url ?? '')
          check(name && name.length <= 48 && !/[^\x20-\uffff]/.test(name), '名称应为 1–48 个字符。')
          check(
            servers.length < 16 && !servers.some((s) => s.name === name || s.url === url),
            '服务重复或已达 16 个上限。'
          )
          servers.push({
            id: op === 'edit' ? id : randomUUID(),
            name,
            url,
            ...(target && {
              previous: snapshot(target),
              pin: target.pin,
            }),
          })
        }
        if (target) disconnect(id)
        await save({ ...state, servers })
        return view()
      }
      if (op === 'add' || op === 'edit' || op === 'remove') {
        return await handleAdd()
      }
      check(target, '未找到 MCP 服务。', 404)
      const current = target
      function manageConnection() {
        if (op === 'disable') {
          disconnect(id)
          return view()
        }
        if (op === 'connect') {
          check(!live.has(id), '请先停用已有连接。', 409)
          const entry: Live = {
            client: session(current.url),
            status: 'connecting',
            connection: randomUUID(),
            grants: new Set(),
            epochs: new Map(),
            used: new Set(),
            results: new Map(),
          }
          live.set(id, entry)
          return { entry, current }
        }
      }
      const manageConnectionResult = manageConnection()
      if (manageConnectionResult) return manageConnectionResult

      check(['grant', 'revoke', 'call', 'trust'].includes(op), '未知操作。')
      const entry = active(id, connection)
      async function pinManifest() {
        check(!entry.busy, '请等待本次调用结束。')
        if (op === 'trust') check(input.hash === entry.manifest.hash, '清单已变化，请刷新。', 409)
        else
          check(
            entry.tools.some((t: { name: string }) => t.name === tool),
            '工具未登记。',
            404
          )
        const edited =
          current.previous &&
          current.previous.url !== current.url &&
          current.previous.pin?.hash === current.pin?.hash
        function resolvePrevious() {
          return edited || !current.pin ? current.previous : snapshot(current)
        }
        const previous = resolvePrevious()
        const next = { ...current, pin: entry.manifest, previous }
        await save({ ...state, servers: state.servers.map((s) => (s === current ? next : s)) })
        entry.grants.clear()
      }
      async function authorizeManifest() {
        if (op === 'trust' || (op === 'grant' && !current.pin)) {
          await pinManifest()

          if (op === 'trust') return view()
        } else if (op !== 'revoke' && current.pin)
          check(current.pin.hash === entry.manifest.hash, '工具清单或来源已变化，请先核对指纹。', 409)
      }
      const authorizeManifestResult = await authorizeManifest()
      if (authorizeManifestResult) return authorizeManifestResult

      if (op === 'call') check(entry.grants.has(tool), '该工具尚未授权。', 403)
      const found = entry.tools.find((t: { name: string }) => t.name === tool)
      check(found, '工具未登记。', 404)
      const spec = found
      function authorizeTool() {
        if (op === 'grant') {
          if (!entry.grants.has(tool)) entry.epochs.set(tool, randomUUID())
          entry.grants.add(tool)
          return view()
        }
        if (op === 'revoke') {
          entry.grants.delete(tool)
          if (entry.busy === tool) entry.cancel?.abort()
          return view()
        }
        function cachedToolResult() {
          if (scope?.binding.queries) {
            verify(scope.binding)
            check(!scope.signal.aborted, '任务已取消。', 409)
            const saved = scope.key && entry.results.get(scope.key)
            if (saved) return { result: saved }
          }
        }
        const cachedToolResultResult = cachedToolResult()
        if (cachedToolResultResult) return cachedToolResultResult

        check(!entry.busy, '此连接正在执行调用。', 409)
        const args = input.args
        check(
          input.confirm === true &&
            args &&
            typeof args === 'object' &&
            !Array.isArray(args) &&
            Buffer.byteLength(JSON.stringify(args)) <= 16384,
          '请确认调用，参数必须是 16 KiB 以内的 JSON 对象。'
        )
        if (Array.isArray(spec.schema.required))
          check(
            spec.schema.required.every((k: unknown) => typeof k === 'string' && Object.hasOwn(args, k)),
            '缺少工具必填参数。'
          )
        function applyScope(scope: Scope) {
          verify(scope.binding)
          check(
            !scope.signal.aborted && !entry.used.has(scope.key ?? scope.taskId),
            '任务的 MCP 调用已取消或已使用。',
            409
          )
          entry.used.add(scope.key ?? scope.taskId)
        }
        if (scope) {
          applyScope(scope)
        }
        entry.busy = tool
        entry.cancel = new AbortController()
        return { entry, current }
      }
      return authorizeTool()
    })
    if (!('entry' in action)) return action
    const { entry, current } = action
    if (op === 'connect') {
      try {
        const result = await entry.client.connect()
        return await serial(() => {
          check(live.get(id) === entry, '连接已取消。', 409)
          Object.assign(entry, result, { status: 'online', manifest: manifest(current.url, result) })
          return view()
        })
      } catch (e) {
        if (live.get(id) === entry) disconnect(id)
        throw e
      }
    }
    const started = Date.now()
    let result: ToolResult | undefined, err: unknown
    try {
      check(entry.cancel && entry.manifest && input.args, '工具未登记。', 404)
      const signal = scope ? AbortSignal.any([entry.cancel.signal, scope.signal]) : entry.cancel.signal
      if (scope?.binding.queries) {
        const currentList = await entry.client.catalog(signal, entry.manifest.identity)
        check(manifest(current.url, currentList).hash === scope.binding.hash, '清单变更，需重新授权。', 409)
        verify(scope.binding)
        signal.throwIfAborted()
      }
      result = await entry.client.call(tool, input.args, signal)
    } catch (e) {
      err = e
    }
    return serial(async () => {
      const canceled = scope?.signal.aborted || entry.cancel?.signal.aborted || live.get(id) !== entry
      delete entry.busy
      delete entry.cancel
      if (err && !canceled) disconnect(id)
      const record = {
        name: current.name,
        tool,
        ...(scope && {
          taskId: scope.taskId,
          invocationId: scope.invocationId,
          ...(scope.key && { query: scope.index, manifest: scope.binding.hash }),
        }),
        at: new Date(started).toISOString(),
        ms: Date.now() - started,
        status: canceled ? '取消' : err || result?.error ? '失败' : '成功',
      }
      await save({ ...state, history: [record, ...state.history].slice(0, 100) })
      check(!canceled, '调用已取消，已发出的请求可能仍在服务端生效。', 409)
      if (err) throw err
      check(result, '工具未返回结果。')
      if (scope?.key) {
        if (entry.results.size >= 128) entry.results.delete(entry.results.keys().next().value ?? '')
        entry.results.set(scope.key, result)
      }
      return { ...view(), result }
    })
  }
  async function close() {
    stopped = true
    for (const id of live.keys()) disconnect(id)
    await Promise.allSettled([tail, ...closing])
  }
  return {
    file,
    manage: (input: Operation) => manage(input),
    close,
    bindTask: (input: Binding) => serial(() => bind({ ...input, grant: undefined, until: undefined })),
    verifyTask: (binding: Binding) => serial(() => verify(binding)),
    async callTask(
      binding: Binding,
      taskId: string,
      invocationId: string,
      signal: AbortSignal,
      index?: number
    ) {
      check(taskId && invocationId && signal, '缺少任务授权。', 403)
      const { id, connection, tool, queries } = binding
      const scope: {
        binding: typeof binding
        taskId: string
        invocationId: string
        signal: AbortSignal
        key?: string
        index?: number
      } = { binding, taskId, invocationId, signal }
      if (queries) {
        check(
          typeof index === 'number' && Number.isInteger(index) && index >= 1 && index <= queries.length,
          '查询编号超出授权。',
          403
        )
        scope.key = JSON.stringify([
          taskId,
          binding.grant,
          binding.hash,
          index,
          JSON.stringify(queries[index - 1]),
        ])
        scope.index = index
        scope.signal = AbortSignal.any([
          signal,
          AbortSignal.timeout(Math.max(1, Math.min(30000, (binding.until ?? 0) - Date.now()))),
        ])
      } else check(index === undefined, '固定授权不接受额外参数。')
      const args = queries && index !== undefined ? queries[index - 1] : binding.args
      const response = await manage({ op: 'call', id, connection, tool, args, confirm: true }, scope)
      check('result' in response && response.result, '工具未返回结果。')
      const { result } = response
      return {
        passed: !result.error,
        text: result.text.slice(0, 2000),
        truncated: result.truncated || result.text.length > 2000,
      }
    },
  }
}
