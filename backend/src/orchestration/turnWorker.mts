import { required } from '../required.mts'
import { readStoredTask, unpackTask } from './taskStorage.mts'
// A single pre-authorized turn. No scheduler, no retry loop, no next call.
import { recoverReply } from './codexReceipt.mts'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { binding, digest } from './flights.mts'
import { installTerminalJournal } from './terminalJournal.mts'
import { runNativeStep } from './native.mts'
import { startNativePreparation } from './nativePreparation.mts'
import { codexAgent } from './codexAgent.mts'
import { createCatTeam } from './catAgents.mts'
import { textAgents } from './textAgents.mts'
import { bailianResources } from './ledger.mts'
import { receiptId } from './settlement.mts'
import { claimReceiver, readPacket, consume, seal, exchange } from './inbox.mts'
import { nativeConsole } from './nativeConsole.mts'
import { fishTurn } from './fishTools.mts'
import { fileURLToPath } from 'node:url'

async function member(c: { agentId: string; modelId: string }, effort?: string) {
  if (c.agentId === 'codex') return codexAgent({ model: c.modelId, effort })
  if (c.agentId === 'dsh') {
    const r = await bailianResources(process.env)
    const a = textAgents({}, r?.accounts, r?.direct).find((a) => a.agentId === 'dsh')
    if (a && required(r, 'r').direct?.builtin) return { ...a, invoke: required(r, 'r').direct.invoke }
    return
  }
  return createCatTeam().members.find((a) => a.agentId === c.agentId)
}

import type { AccountBinding, NativeRequest } from './drivers/runtime.mts'
export type TurnRequest = {
  prompt: string
  images: string[] | undefined
  signal: AbortSignal
  kind: string
  quote: { outputLimit: number } | undefined
  outputSchema: object | undefined
  bindAccount: (account: AccountBinding) => boolean
  onRequestId: (id: string) => void
  onDelta: (event: { type?: string; summaryDelta?: unknown; textDelta?: unknown }) => void
}
/** Resolve only the channels used by this turn, including test-only text agents. */
export type TurnAgent = {
  modelId: string
  connection: { connectionId: string; configVersion?: string | number; accountKey?: string | null }
  run: (request: TurnRequest) => Promise<object>
  runNative?: (request: NativeRequest) => Promise<object>
  functionCalling?: boolean
  invoke?: (request: { signal: AbortSignal; onRequestId: (id: string) => void }) => Promise<object>
}

export async function executeTurn(
  {
    file,
    id,
    taskId,
    ticket,
    home,
    input,
    effort,
    context,
    role = 'executor',
    prepared,
  }: {
    file: string
    id: string
    taskId: string
    ticket: string
    home?: string
    effort?: string
    role?: string
    input: { images?: string[]; assembly?: boolean; markup?: boolean; [key: string]: unknown }
    context?: { images?: number; saved?: number; bytes?: number }
    prepared?: { native?: { workspacePath: string } }
  },
  resolve: (
    call: { agentId: string; modelId: string },
    effort?: string
  ) => Promise<TurnAgent | undefined> = member
) {
  const receiver = role === 'receiver',
    local = role === 'local'
  const db = new DatabaseSync(file)
  let timer: NodeJS.Timeout | undefined, limit: NodeJS.Timeout | undefined
  let preparation: ReturnType<typeof startNativePreparation>
  const ctl = new AbortController()
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON')
    const task = readStoredTask(db, taskId, (body) => unpackTask(db, body))
    if (!task) throw Error('任务记录损坏。')
    const state = task.orchestration,
      c = state.invocations.find((i: { id: string }) => i.id === id)
    if (
      c?.status !== 'running' ||
      c.taskId !== taskId ||
      state.nodeStates[c.nodeId]?.currentAttemptId !== c.attemptId ||
      !['running', 'planning', 'paused'].includes(state.status)
    )
      return
    const stamp = binding(task, c)
    const row = receiver
      ? claimReceiver(db, id, ticket, stamp)
      : db
          .prepare(`UPDATE core_flights SET executor=?,ticket=NULL,pulse=? WHERE id=? AND task=? AND binding=?
      AND ticket=? AND executor IS NULL AND stop=0 AND consumed IS NULL
      AND EXISTS(SELECT 1 FROM core_inbox WHERE id=core_flights.id)=? RETURNING deadline`)
          .get(process.pid, Date.now(), id, taskId, stamp, digest(ticket), Number(local))
    if (!row) return
    const deadline = Number(row.deadline)
    if (typeof row.deadline !== 'number' || !Number.isFinite(deadline)) throw Error('Invalid flight deadline')
    const output = installTerminalJournal(db)
    async function recoverLocalReceipt() {
      const signal = AbortSignal.timeout(Math.max(1, Math.min(16000, deadline - Date.now())))
      return recoverReply(db, id, stamp, readPacket(db, id, stamp), signal)
    }
    if (
      local &&
      c.agentId === 'codex' &&
      !db.prepare('SELECT sealed FROM core_inbox WHERE id=?').get(id)?.sealed
    ) {
      if (!(await recoverLocalReceipt())) return
    }
    const saved = local ? consume(db, id, stamp) : undefined
    if (local) {
      ;({ home, input } = saved)
      db.prepare('UPDATE core_inbox SET recovered=recovered+1 WHERE id=?').run(id)
    }
    function resolveP() {
      return local ? saved.progress : receiver ? readPacket(db, id, stamp) : { context }
    }
    const p = resolveP()
    context = p.context
    const owner = receiver
      ? '(SELECT receiver FROM core_inbox WHERE id=core_flights.id AND sealed IS NULL)'
      : 'executor'
    const pulse = db.prepare(
      `UPDATE core_flights SET pulse=? WHERE id=? AND ${owner}=? AND stop=0 AND consumed IS NULL`
    )
    const keep = () => {
      if (Date.now() >= deadline || !pulse.run(Date.now(), id, process.pid).changes) ctl.abort()
      return !ctl.signal.aborted
    }
    timer = setInterval(() => {
      try {
        keep()
      } catch {
        ctl.abort()
      }
    }, 1250)
    limit = setTimeout(() => ctl.abort(), Math.max(1, deadline - Date.now()))
    const save = db.prepare(`UPDATE core_flights SET rev=rev+1,packet=?,checksum=?,pulse=?,received=?
      WHERE id=? AND ${owner}=? AND consumed IS NULL AND received IS NULL`)
    function send(done = false) {
      const packet = JSON.stringify(p)
      if (
        !save.run(packet, digest(stamp + packet), Date.now(), done ? Date.now() : null, id, process.pid)
          .changes
      )
        throw Error('Flight no longer active')
    }
    const sent = db.prepare(
      `UPDATE core_flights SET sent=? WHERE id=? AND ${owner}=? AND sent IS NULL AND stop=0 AND consumed IS NULL`
    )
    const begin = () => !local && keep() && !!sent.run(Date.now(), id, process.pid).changes
    const request = {
      reopen: undefined as import('../contracts.mjs').RecordedCall['native'],
      providerSession: undefined as (() => object) | undefined,
      ...c,
      ...input,
      invocationId: id,
      signal: ctl.signal,
      bindAccount(info: { accountKey: unknown }) {
        if (!begin()) return false
        p.account = info
        if (p.session) p.session.accountKey = info.accountKey
        send()
        return true
      },
      onRequestId(value: string) {
        if (receiptId(value)) {
          p.requestId = value
          send()
        }
      },
      onDelta(e: { type?: string; summaryDelta?: unknown }) {
        if (
          e?.type === 'reasoning_delta' &&
          typeof e.summaryDelta === 'string' &&
          (p.preview?.length ?? 0) < 2000
        ) {
          p.preview = ((p.preview ?? '') + e.summaryDelta).slice(0, 2000)
          send()
        }
      },
      onPrompt(actual: string, images: number) {
        required(context, 'context').images = images
        const bytes = Buffer.byteLength(actual)
        required(context, 'context').saved =
          (required(context, 'context').saved ?? 0) +
          Math.max(0, required(required(context, 'context').bytes, 'context.bytes') - bytes)
        required(context, 'context').bytes = bytes
      },
      onTerminal(record: import('../contracts.mjs').TerminalEntry, workspaceId: string) {
        if (ctl.signal.aborted) return
        try {
          output.write({
            taskId,
            invocationId: id,
            agentId: c.agentId,
            nodeId: c.nodeId,
            workspaceId,
            row: record,
          })
          p.seq = record.seq
          send()
        } catch {
          p.degraded = true
        }
      },
    }
    function record(session: object, event: { kind?: string; usage?: unknown; [field: string]: unknown }) {
      if (!keep()) throw Error('Turn stopped')
      p.session = { ...session }
      if (event.kind === 'tokens') p.usage = event.usage
      else p.activity = [...(p.activity ?? []).slice(-49), { ...event, at: new Date().toISOString() }]
      send()
    }
    const native = c.effectivePermissions.exec === 'native'
    const node = state.plan?.nodes.find((n: { id: string }) => n.id === c.nodeId)
    if (receiver || resolve !== member) {
      const agent = await resolve(c, effort)
      const config = c.connection
      const valid =
        agent &&
        agent.modelId === c.modelId &&
        agent.connection.connectionId === config.connectionId &&
        agent.connection.configVersion === config.configVersion &&
        agent.connection.accountKey === config.accountKey &&
        keep()
      async function executeReceiver() {
        let result: object = { status: 'unknown' }
        try {
          async function applyFunctionCallingInAgent() {
            if (!begin()) throw Error('Dispatch rejected')
            if (!agent?.invoke) throw Error('Missing invoke')
            result = {
              response: await agent.invoke({
                ...prepared,
                signal: ctl.signal,
                onRequestId: request.onRequestId,
              }),
            }
          }
          if (!valid) result = { status: 'not_started', reason: 'CONNECTION_CHANGED' }
          else if (!native) result = await agent.run(request)
          else if ('functionCalling' in agent && agent.functionCalling && 'invoke' in agent) {
            await applyFunctionCallingInAgent()
          } else {
            const session = p.session
            const output = nativeConsole({
              root: required(required(prepared, 'prepared').native, 'prepared.native').workspacePath,
              structured: !!input.assembly || !!input.markup,
              emit: (r) => request.onTerminal(r, session.id),
            })
            function resolveControl() {
              return {
                ...required(prepared, 'prepared').native,
                output,
                onComplete({
                  turnId,
                  rawResponse,
                  usage,
                  totals,
                }: {
                  turnId: string
                  rawResponse: string
                  usage: unknown
                  totals: unknown
                }) {
                  if (turnId === p.requestId && turnId) {
                    p.completion = { turnId, hash: digest(rawResponse), usage, totals }
                    send()
                  }
                },
                onUsage:
                  node.duty === 'integrator'
                    ? (usage: unknown) => record(p.session, { kind: 'tokens', usage })
                    : undefined,
                onThread(value: string) {
                  if (
                    typeof value !== 'string' ||
                    !/^[\w.-]{1,150}$/.test(value) ||
                    (p.session.threadId && p.session.threadId !== value)
                  )
                    throw Error('Session mismatch')
                  record(
                    { ...p.session, threadId: value },
                    { kind: p.session.resumed ? 'resume' : 'start', status: 'completed' }
                  )
                },
                onEvent: (event: object) => record(p.session, { ...event }),
              }
            }
            const control = resolveControl()
            try {
              if (!agent.runNative) throw Error('Missing native runner')
              result = await agent.runNative({ ...request, ...prepared, native: control })
            } finally {
              output.close()
            }
          }
        } catch {
          result = { status: 'unknown' }
        }
        // Images and credentials never enter this envelope. Only the native
        // finalizer needs the original contract and attachment count.
        function resolveContract() {
          return native ? { ...input, images: input.images?.map(() => null) } : {}
        }
        const contract = resolveContract()
        seal(db, id, stamp, { home, input: contract, progress: p, result })
        return
      }
      if (receiver) {
        return await executeReceiver()
      }
      // In-process adapters injected by the offline protocol tests.
      if (!valid) p.result = { status: 'not_started', reason: 'CONNECTION_CHANGED' }
      else p.result = await agent.run(request)
    } else {
      const receive = async (data: object) => {
        if (saved) return saved.result
        send()
        const reply = await exchange(
          db,
          { file, id, taskId, home, input, effort, agentId: c.agentId },
          data,
          stamp,
          ctl.signal,
          native && c.agentId === 'codex'
        )
        Object.assign(p, reply.progress)
        return reply.result
      }
      if (!native) p.result = await receive({})
      else {
        if (local) request.reopen = p.session
        if (!local && !saved) {
          preparation = startNativePreparation(required(home, 'home'), task, c, ctl.signal, () => {
            if (!keep()) return
            return readStoredTask(db, taskId, (body) => unpackTask(db, body))
          })
        }
        request.providerSession = () => p.session
        const agent = {
          agentId: c.agentId,
          functionCalling: c.agentId === 'dsh',
          async runNative(r: NativeRequest) {
            if (c.agentId !== 'dsh') {
              const { output, ...native } = r.native
              return receive({
                prompt: r.prompt,
                images: r.images,
                previousAccount: r.previousAccount,
                native,
              })
            }
            if (!saved && (!r.quote || Buffer.byteLength(JSON.stringify(r.exchange)) > r.quote.inputLimit))
              return { status: 'not_started', reason: 'BUDGET_EXCEEDED' }
            if (!saved) r.native.onThread(r.native.threadId ?? randomUUID())
            const answer = await receive({
              ...r.exchange,
              maxOutputTokens: required(r.quote, 'quote').outputLimit,
            })
            if (!answer.response) return answer
            return fishTurn(async () => answer.response, { ...r, native: { ...r.native, onThread() {} } })
          },
        }
        p.result = await runNativeStep({
          home: required(home, 'home'),
          preparation,
          task,
          node,
          call: c,
          agent,
          request,
          record,
        })
      }
    }
    send(true)
  } finally {
    await preparation?.dispose().catch(() => {})
    clearInterval(timer)
    clearTimeout(limit)
    db.close()
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const parts = []
    for await (const chunk of process.stdin) parts.push(chunk)
    await executeTurn(JSON.parse(Buffer.concat(parts).toString()))
    process.exit(0)
  } catch {
    process.exit(1)
  }
}
