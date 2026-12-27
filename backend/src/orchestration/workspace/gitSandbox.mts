import { required } from '../../required.mts'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { pipeline } from 'node:stream/promises'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fail, localDirectory } from './policy.mts'

const run = promisify(execFile)
const identity = 'Neko Workspace <workspace@neko.invalid> 946684800 +0000'
const attributes = '* -text -crlf -ident -filter -working-tree-encoding !eol\n'
const identityConfig = `[core]
    longpaths = true
    autocrlf = false
    safecrlf = false
    hooksPath = .git/hooks
[commit]
    gpgSign = false
[gc]
    auto = 0
[user]
    name = Neko Workspace
    email = workspace@neko.invalid
`

// Only invoke host Git in a fresh private repository. Do not inherit selectors,
// user/system config, credential helpers, hooks, filters or repository history.
export function privateGit(git: string, signal?: AbortSignal) {
  if (git !== 'git' && !path.isAbsolute(git)) fail('INVALID_GIT', 'Git 程序需使用绝对路径。')
  const env: NodeJS.ProcessEnv = {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: '',
    GIT_NO_REPLACE_OBJECTS: '1',
    LC_ALL: 'C',
  }
  for (const name of ['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'PATHEXT'])
    if (process.env[name]) env[name] = process.env[name]
  return async (root: string, args: string[], input?: AsyncIterable<Uint8Array | string> | Buffer[]) => {
    signal?.throwIfAborted()
    const child = run(git, ['-C', root, '-c', 'core.longpaths=true', ...args], {
      env,
      windowsHide: true,
      signal,
      timeout: 120000,
      maxBuffer: 32 * 1024 * 1024,
      encoding: 'buffer',
    })
    const stream = required(child.child.stdin, 'Git stdin')
    if (input === undefined) stream.end()
    else {
      const outcomes = await Promise.allSettled([pipeline(input, stream, { signal }), child])
      for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason
    }
    const { stdout } = await child
    return stdout
  }
}

export function localGitConfig(bare: boolean) {
  // Member-side Git commands may run after the private host Git process has
  // exited. Keep the default transport and credential policy in the checkout.
  const memberConfig = bare ? '' : '[protocol]\n    allow = never\n[credential]\n    helper =\n'
  return { config: `${identityConfig}\n[core]\n    bare = ${String(bare)}\n${memberConfig}`, attributes }
}

export async function writeLocalConfig(dir: string, bare: boolean) {
  // git init already created the bare host configuration. A fresh worker
  // must have no configuration at all before we install the fixed one.
  await writeFile(path.join(dir, 'config'), localGitConfig(bare).config, { flag: bare ? 'w' : 'wx' })
  const info = path.join(dir, 'info')
  await mkdir(info, { recursive: true })
  await writeFile(path.join(info, 'attributes'), attributes, { flag: 'wx' })
}

export async function withTemporaryGit<T>(
  parent: string,
  command: ReturnType<typeof privateGit>,
  operation: (dir: string) => Promise<T>
) {
  const dir = await mkdtemp(path.join(parent, '.neko-git-'))
  try {
    await command(dir, ['init', '--bare', '--quiet', '--template=', '--initial-branch=main'])
    await writeLocalConfig(dir, true)
    return await operation(dir)
  } finally {
    if ((await localDirectory(dir)) === dir)
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 })
  }
}

// Blob lengths delimit untrusted content. Branch names and marks come exclusively
// from the host. File names have already passed the baseline policy.
type GitEntry = { name: string; data: Buffer; executable?: boolean }
export async function* importTree(
  branch: string,
  mark: number,
  files: AsyncIterable<GitEntry> | Iterable<GitEntry>,
  from?: number
) {
  yield Buffer.from(
    `commit refs/heads/${branch}\nmark :${mark}\ncommitter ${identity}\ndata 4\nneko\n${from ? `from :${from}\n` : ''}`
  )
  for await (const { name, data, executable } of files) {
    const quoted = JSON.stringify(name)
    yield Buffer.from(`M ${executable ? '100755' : '100644'} inline ${quoted}\ndata ${data.length}\n`)
    yield data
    yield Buffer.from('\n')
  }
  yield Buffer.from('\n')
}
