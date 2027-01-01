import { buildVersion } from '../../../productVersion.mts'

type CodexThread = {
  id: string
  cwd: string
  turns?: {
    id: string
    status: string
    error?: unknown
    items?: { type: string; phase?: string; text?: string }[]
  }[]
}
type CodexPacket = {
  requestId?: string
  session?: { threadId?: string }
  account?: { accountKey?: string | null }
  completion?: { turnId: string; hash: string; usage?: object; totals?: object }
}

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
// A recovery lookup is strictly read-only. No turn/start, thread/resume, or
// inference from a partially edited file. Only the original account, directory,
// thread and latest completed turn are admissible.
import path from 'node:path'
import type { SqlStore } from '../../../contracts.mjs'
import { required } from '../../../required.mts'
import { resolveCodexCommand } from './limits.mts'

const sha = (value: string) => createHash('sha256').update(value).digest('hex')
type CodexTurn = NonNullable<CodexThread['turns']>[number]

function finalAnswer(turn: CodexTurn) {
  if (turn.status !== 'completed' || turn.error || !Array.isArray(turn.items)) return
  const text = turn.items.findLast((x) => x?.type === 'agentMessage' && x.phase === 'final_answer')?.text
  if (typeof text === 'string' && text.trim() && text.length <= 2000000) return text
}

// Legacy servers can omit phases entirely. Once the terminal packet labels
// agent messages, its commentary must never promote a partial delta to final.
export function textAnswer(turn: CodexTurn, streamed: string) {
  if (Array.isArray(turn.items) && turn.items.some((x) => x?.type === 'agentMessage' && x.phase))
    return finalAnswer(turn)
  return streamed?.trim() ? streamed : undefined
}

export function completedTurn(thread: CodexThread, p: CodexPacket, workspacePath: string) {
  const turn = thread?.turns?.at(-1)
  if (
    !p.requestId ||
    !p.session?.threadId ||
    thread?.id !== p.session.threadId ||
    !thread.cwd ||
    !path.isAbsolute(thread.cwd) ||
    path.relative(workspacePath, thread.cwd) ||
    turn?.id !== p.requestId
  )
    return
  const final = finalAnswer(turn)
  if (!final) return
  const proof = p.completion
  if (proof && (proof.turnId !== turn.id || proof.hash !== sha(final))) return
  // Never substitute an interim token sample for a final meter.
  return { status: 'succeeded', summary: final, receipt: turn.id, usage: proof?.usage, totals: proof?.totals }
}

export async function readCodexTurn(p: CodexPacket, workspacePath: string, signal: AbortSignal) {
  const { command, prefixArgs } = resolveCodexCommand()
  if (prefixArgs.length || signal?.aborted || !p.account?.accountKey || !p.session?.threadId || !p.requestId)
    return
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      /^(PATH|PATHEXT|SystemRoot|WINDIR|COMSPEC|TEMP|TMP|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|CODEX_HOME|LANG|HOMEDRIVE|HOMEPATH)$/i.test(
        key
      )
    )
  )
  const child = spawn(command, ['app-server', '--listen', 'stdio://'], {
    windowsHide: true,
    env,
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  return new Promise<ReturnType<typeof completedTurn>>((resolve) => {
    let buffer = '',
      finished = false,
      step = 0
    const stop = () => done()
    const timer = setTimeout(stop, 15000)
    function done(result?: ReturnType<typeof completedTurn>) {
      if (finished) return
      finished = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      child.stdin.destroy()
      child.stdout.destroy()
      child.kill()
      resolve(result)
    }
    const send = (method: string, params: unknown) =>
      child.stdin.write(`${JSON.stringify({ id: ++step, method, params })}\n`)
    signal?.addEventListener('abort', stop, { once: true })
    child.once('error', stop)
    child.once('close', stop)
    child.stdin.on('error', stop)
    child.stdout.on('error', stop)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      buffer += chunk
      if (buffer.length > 32 * 1024 * 1024) return done()
      function receiveResponse(line: string) {
        const msg = JSON.parse(line)
        if (msg.id !== step || msg.method) return
        if (msg.error) return done()
        if (step === 1) send('account/read', { refreshToken: false })
        else if (step === 2) {
          const a = msg.result?.account
          if (
            a?.type !== 'chatgpt' ||
            !a.email ||
            sha(`codex:${a.email.toLowerCase()}`).slice(0, 24) !== required(p.account, 'p.account').accountKey
          )
            return done()
          send('thread/read', { threadId: required(p.session, 'p.session').threadId, includeTurns: true })
        } else if (step === 3) done(completedTurn(msg.result?.thread, p, workspacePath))
      }
      try {
        while (!finished) {
          const end = buffer.indexOf('\n')
          if (end < 0) break
          const line = buffer.slice(0, end)
          buffer = buffer.slice(end + 1)
          if (!line.trim()) continue
          receiveResponse(line)
        }
      } catch {
        done()
      }
    })
    send('initialize', { clientInfo: { name: 'neko', title: 'Neko', version: buildVersion } })
  })
}

export function rememberLookup(
  db: SqlStore,
  id: string,
  stamp: string,
  contract: { home: string; input: object; workspacePath: string }
) {
  const body = JSON.stringify(contract)
  db.prepare('INSERT INTO core_lookup(id,contract,checksum) VALUES(?,?,?)').run(id, body, sha(stamp + body))
}

// The same one-shot fence applies when only the receiver died and when
// every original process has exited. No raw thread transcript enters SQLite.
export async function recoverReply(
  db: SqlStore,
  id: string,
  stamp: string,
  p: CodexPacket,
  signal: AbortSignal,
  read = readCodexTurn
) {
  if (!p.requestId || !p.session?.threadId || !p.account?.accountKey || signal?.aborted) return false
  const row = db
    .prepare(`UPDATE core_lookup SET queried=? WHERE id=? AND queried IS NULL
    AND EXISTS(SELECT 1 FROM core_flights f JOIN core_inbox i ON f.id=i.id
      WHERE f.id=? AND f.binding=? AND f.executor=? AND f.sent IS NOT NULL AND f.deadline>?
      AND f.received IS NULL AND f.consumed IS NULL AND f.stop=0 AND i.sealed IS NULL AND i.applying IS NULL)
    RETURNING contract,checksum`)
    .get(Date.now(), id, id, stamp, process.pid, Date.now())
  if (typeof row?.contract !== 'string' || !row.contract || sha(stamp + row.contract) !== row.checksum)
    return false
  const { home, input, workspacePath } = JSON.parse(row.contract)
  const result = await read(p, workspacePath, signal)
  if (!result || result.receipt !== p.requestId || signal?.aborted) return false
  const reply = JSON.stringify({ home, input, progress: { ...p, lookup: true }, result })
  const claimed = db
    .prepare(`UPDATE core_inbox SET reply=?,checksum=?,sealed=? WHERE id=? AND sealed IS NULL AND applying IS NULL
    AND EXISTS(SELECT 1 FROM core_flights WHERE id=? AND binding=? AND executor=? AND consumed IS NULL AND received IS NULL
      AND stop=0 AND deadline>?)`)
    .run(reply, sha(stamp + reply), Date.now(), id, id, stamp, process.pid, Date.now())
  if (claimed.changes) db.prepare('UPDATE core_lookup SET matched=? WHERE id=?').run(Date.now(), id)
  return !!claimed.changes
}
