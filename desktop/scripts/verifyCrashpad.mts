import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createReadStream } from 'node:fs'
import path from 'node:path'

// Only for standalone checks. Never alter the environment of a live Electron tree
// or discard the pipe it assigns to its own renderers and utility processes.
export function standaloneEnvironment(parent: NodeJS.ProcessEnv) {
  const env = { ...parent }
  for (const key of Object.keys(env))
    if (/^(?:CHROME_CRASHPAD_PIPE_NAME|ELECTRON_RUN_AS_NODE)$/i.test(key)) delete env[key]
  return env
}

export function terminalVerificationEnv(parent: NodeJS.ProcessEnv) {
  return { ...standaloneEnvironment(parent), ELECTRON_RUN_AS_NODE: '1' }
}

export function crashpadPipeObserver(report: () => void) {
  const parts = ['crashpad', 'transactnamedpipe', '(0xe9)']
  let next = 0
  let pending = ''
  return (chunk: string | Buffer) => {
    if (next === parts.length) return
    // Keep matched tokens on this line even if a long path or error message spans
    // several chunks. The only text to retain is a possible partial next token.
    const lines = (pending + chunk.toString().toLowerCase()).split(/[\r\n]/)
    for (const [i, line] of lines.entries()) {
      if (i > 0) next = 0
      let offset = 0
      for (;;) {
        const pos = line.indexOf(parts[next], offset)
        if (pos === -1) break
        offset = pos + parts[next].length
        if (++next === parts.length) return report()
      }
      pending = line.slice(Math.max(offset, line.length - parts[next].length + 1))
    }
  }
}

export function watchCrashpad(stage: string, ...streams: (NodeJS.ReadableStream | null)[]) {
  // stdout and stderr can interleave. Never join pieces from different channels.
  for (const stream of streams)
    stream?.on(
      'data',
      crashpadPipeObserver(() => {
        console.error(`[${stage}] Crashpad registration failed (TransactNamedPipe 0xE9)`)
        process.exitCode ||= 1
      })
    )
}

// Attach before startup, then call the returned check after 'close' to include
// every pending chunk. Do not concatenate output from different channels.
function monitor(child: ChildProcess) {
  let failed = false
  const report = () => {
    failed = true
  }
  child.stdout?.on('data', crashpadPipeObserver(report))
  child.stderr?.on('data', crashpadPipeObserver(report))
  return async (stage: string, file?: string) => {
    if (file) {
      const observe = crashpadPipeObserver(report)
      for await (const chunk of createReadStream(file)) observe(chunk)
    }
    if (failed) throw Error(`[${stage}] Crashpad registration failed (TransactNamedPipe 0xE9)`)
    if (file) console.log(`[${stage}] Crashpad stdout/stderr/file checked ${path.basename(file)}`)
    else console.log(`[${stage}] Crashpad stdout/stderr checked`)
  }
}

export async function verifyTerminal(exe: string, script: string) {
  const child = spawn(exe, [script], {
    env: terminalVerificationEnv(process.env),
    timeout: 120000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const check = monitor(child)
  child.stdout.pipe(process.stdout, { end: false })
  child.stderr.pipe(process.stderr, { end: false })
  const [code, signal] = await once(child, 'close')
  if (code !== 0) throw Error(`[verify-terminal] unexpected exit ${signal ?? code}`)
  await check('verify-terminal')
}

// Used for both a fresh installation and later migrations of the same profile.
// Install listeners before startup and consume each launch's evidence once.
export function watchInstalledLaunch(child: ChildProcess, file: string) {
  const check = monitor(child)
  let failure: Error | undefined
  child.once('error', (error) => {
    failure = error
  })
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()))
  let stopped = false
  return async () => {
    if (stopped) return
    stopped = true
    const killed = child.pid && child.exitCode === null && child.signalCode === null && child.kill()
    await closed
    if (failure) throw failure
    if (!killed && child.exitCode !== 0)
      throw Error(`[verify-win] unexpected exit ${child.signalCode ?? child.exitCode}`)
    await check('verify-win', file)
  }
}
