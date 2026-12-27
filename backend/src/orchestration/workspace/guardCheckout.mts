// The same signed-off native component used for checkout keeps read handles
// on the private copy. No polling, file paths, or credentials go to a member
// while it is waiting. A closed pipe or any unexpected reply revokes the grant.
import { spawn } from 'node:child_process'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { trustedPoolCommand } from './nativePool.mts'
import { fail } from './policy.mts'

export async function guardCheckout(root: string, records: string[], signal: AbortSignal) {
  signal.throwIfAborted()
  const file = trustedPoolCommand()
  const child = spawn(file, ['guard', root], {
    stdio: ['pipe', 'pipe', 'ignore'],
    cwd: path.dirname(file),
    env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
    windowsHide: true,
    timeout: 90000,
    signal,
  })
  const input = child.stdin
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const replies = lines[Symbol.asyncIterator]()
  let failed = false
  function stop() {
    failed = true
    if (child.exitCode === null && !child.killed) child.kill()
  }
  child.once('error', stop)
  input.on('error', stop)
  lines.on('error', stop)
  const closed = new Promise<boolean>((resolve) => {
    child.once('close', (code) => {
      lines.close()
      resolve(!failed && code === 0)
    })
  })
  function reject(): never {
    signal.throwIfAborted()
    fail('PREPARED_CHANGED', '预建工作区复核未通过，已停止交付。')
  }
  async function expect(word: string) {
    const line = await replies.next()
    signal.throwIfAborted()
    if (failed || line.done || line.value !== `${word} ${records.length}`) reject()
  }
  async function discard() {
    stop()
    await closed
  }
  try {
    input.write(`${records.join('\n')}\nSEAL\n`)
    await expect('SEALED')
    return {
      discard,
      async verify() {
        signal.throwIfAborted()
        input.write('CLAIM\n')
        await expect('CONFIRMED')
      },
      async release(authorize: () => void) {
        signal.throwIfAborted()
        input.write('RELEASE\n')
        await expect('RELEASED')
        authorize()
        signal.throwIfAborted()
        input.end('HANDOFF\n')
        await expect('HANDED')
        if (!(await closed)) reject()
      },
    }
  } catch (error) {
    await discard()
    throw error
  }
}
