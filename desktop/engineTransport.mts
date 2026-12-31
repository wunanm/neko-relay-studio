import { fork } from 'node:child_process'

// The host and child must agree on Node IPC vs Electron's utility port.
export function standaloneEngine(platform = process.platform) {
  return platform === 'win32' || platform === 'darwin'
}

// Only the standalone engine uses this environment. Electron owns
// the IPC and crash reporting settings for Chromium's own child processes.
export function forkEnvironment(parent: NodeJS.ProcessEnv) {
  const env = { ...parent }
  for (const name of Object.keys(env)) {
    if (
      /^(?:CHROME_CRASHPAD_PIPE_NAME|ELECTRON_.*|NODE_(?:OPTIONS|PATH|CHANNEL_FD|CHANNEL_SERIALIZATION_MODE|UNIQUE_ID))$/i.test(
        name
      )
    )
      delete env[name]
  }
  return { ...env, ELECTRON_RUN_AS_NODE: '1' }
}

// The desktop launcher and the recovery check must agree on the exact Electron
// command line. Prefer idle GC and delay feedback for rarely called handlers.
export const engineFlags = Object.freeze([
  '--optimize-for-size',
  '--invocation-count-for-feedback-allocation=256',
  '--gc-memory-reducer-start-delay-ms=1000',
  '--memory-reducer-delay-ms=1000',
  '--efficiency-mode',
])

export function forkEngine(entry: string) {
  // Use exactly the parent's V8 version. The protocol sends binary values
  // which are not preserved by JSON or by mismatched V8 serializers.
  const child = fork(entry, [], {
    execPath: process.execPath,
    // Standalone Node 22 lacks Electron's memory-reducer-delay-ms flag.
    execArgv: process.versions.electron ? [...engineFlags] : ['--optimize-for-size'],
    env: forkEnvironment(process.env),
    serialization: 'advanced',
    windowsHide: true,
    detached: false,
  })
  let exited = false
  function disconnect() {
    if (child.connected) child.disconnect()
  }
  // A failed send is not proof of exit. Do not open a replacement writer
  // until the original process has actually gone away.
  const done = new Promise<number>((resolve) => {
    function finish(code: number | null) {
      exited = true
      resolve(code ?? 1)
    }
    child.once('exit', finish)
    child.on('error', () => {
      if (child.pid == null) finish(1)
      else disconnect()
    })
  })
  return {
    pid: child.pid,
    on(event: 'message', listener: (message: object) => void) {
      child.on(event, listener)
    },
    once(_event: 'exit', listener: (code: number) => void) {
      void done.then(listener)
    },
    postMessage(message: object) {
      if (exited || !child.connected) throw Error('引擎进程已断开')
      child.send(message, (error) => {
        if (error) disconnect()
      })
    },
    kill() {
      // Never signal a saved PID. The handle also covers a failed fork.
      if (!exited && child.pid != null && !child.killed) child.kill()
    },
  }
}

export function engineParent(): {
  postMessage(message: object): void
  on(event: 'message', listener: (event: { data: object }) => void): void
} {
  if (!standaloneEngine()) return process.parentPort
  const lost = () => process.exit(1)
  process.once('disconnect', lost)
  if (!process.send || !process.connected) return lost()
  return {
    postMessage(message) {
      if (!process.connected || !process.send) return lost()
      process.send(message, (error: Error | null) => {
        if (error) lost()
      })
    },
    on(event, listener) {
      process.on(event, (data: object) => listener({ data }))
    },
  }
}
