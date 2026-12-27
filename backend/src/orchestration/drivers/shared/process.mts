import { spawn } from 'node:child_process'
import { required } from '../../../required.mts'

export function runProcess(
  executable: string,
  args: string[],
  {
    input = '',
    timeout = 15000,
    env = process.env,
    windowsVerbatimArguments = false,
    ignoreExitCode = false,
    onOutput,
    signal,
  }: {
    input?: string
    timeout?: number
    env?: NodeJS.ProcessEnv
    windowsVerbatimArguments?: boolean
    ignoreExitCode?: boolean
    signal?: AbortSignal
    onOutput?: (chunk: { stream: string; text: string }) => void
  } = {}
) {
  return new Promise((resolve, reject) => {
    let child: import('node:child_process').ChildProcess
    let settled = false
    let stderr = ''
    let timedOut = false
    let timer: NodeJS.Timeout

    function finish(error: unknown, result?: { code: number | null; stderr: string }) {
      if (settled) return

      settled = true

      if (timer) {
        clearTimeout(timer)
      }

      if (error) {
        reject(error)
      } else {
        resolve(result)
      }
    }

    try {
      child = spawn(executable, args, {
        windowsHide: true,
        windowsVerbatimArguments,
        env,
        shell: false,
        stdio: ['pipe', onOutput ? 'pipe' : 'ignore', 'pipe'],
        signal,
      })
    } catch (error) {
      finish(error)
      return
    }

    timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, timeout)

    timer.unref()

    if (onOutput && child.stdout) {
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk) => {
        try {
          onOutput({ stream: 'stdout', text: chunk })
        } catch {
          // ignore listener error
        }
      })
    }

    required(child.stderr, 'child.stderr').setEncoding('utf8')

    required(child.stderr, 'child.stderr').on('data', (chunk) => {
      if (stderr.length < 8000) {
        stderr += chunk.slice(0, 8000 - stderr.length)
      }
      if (onOutput) {
        try {
          onOutput({ stream: 'stderr', text: chunk })
        } catch {
          // ignore listener error
        }
      }
    })

    child.once('error', (error) => {
      finish(error)
    })

    child.once('close', (code, exitSignal) => {
      if (timedOut) {
        finish(new Error(`进程执行超时：${executable}`))
        return
      }

      if (code !== 0 && !ignoreExitCode) {
        const message = stderr.trim() || `${executable} 退出码 ${code ?? exitSignal}`

        finish(Object.assign(new Error(message.slice(0, 4000)), { exitCode: code }))
        return
      }

      finish(null, {
        code,
        stderr: stderr.trim(),
      })
    })

    required(child.stdin, 'child.stdin').on('error', (error) => {
      if (!('code' in error) || (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_DESTROYED')) {
        child.kill()
        finish(error)
      }
    })

    required(child.stdin, 'child.stdin').end(Buffer.from(input, 'utf8'))
  })
}
