import { errorInfo } from '../../errorInfo.mjs'
import { tmpdir } from 'node:os'
import { realpath } from 'node:fs/promises'
import { hostTools } from '../hostTools.mjs'
import { privateGit, withTemporaryGit, importTree } from './gitSandbox.mjs'

const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

// Use virtual paths, never project filenames, attributes, hooks, or commands.
// One tree for the entire pair leaves the original index and all members alone.
async function* candidateTrees(rows: Parameters<typeof mergeCandidateTrees>[1]) {
  function files(field: 'left' | 'right' | 'base') {
    return rows.flatMap((row, index) =>
      row[field] === null ? [] : [{ name: `f${index}`, data: Buffer.from(row[field]) }]
    )
  }
  yield* importTree('base', 1, files('base'))
  yield* importTree('left', 2, files('left'), 1)
  yield* importTree('right', 3, files('right'), 1)
}

async function mergeTree(dir: string, command: ReturnType<typeof privateGit>) {
  const args = [
    'merge-tree',
    '--write-tree',
    '--name-only',
    '-z',
    '--no-messages',
    'refs/heads/left',
    'refs/heads/right',
  ]
  let output: Buffer
  let conflicted = false
  try {
    output = await command(dir, args)
  } catch (error) {
    const failure = errorInfo(error)
    if (failure.code !== 1 || !failure.stdout) throw error
    conflicted = true
    output = failure.stdout
  }
  const [tree, ...paths] = output.toString('utf8').split('\0')
  const conflicts = new Set<string>(paths.filter(Boolean))
  if (
    conflicted !== conflicts.size > 0 ||
    !oid.test(tree) ||
    [...conflicts].some((name) => !/^f\d+$/.test(name))
  )
    throw Error('Unexpected Git merge output')
  return { tree, conflicts }
}

function readBlobs(buffer: Buffer, rows: { file: string; key: string }[]) {
  let start = 0
  return rows.map((row) => {
    const end = buffer.indexOf(10, start)
    if (end < 0) throw Error('Missing Git blob')
    const [name, type, size] = buffer.toString('ascii', start, end).split(' ')
    if (!oid.test(name) || type !== 'blob' || !/^\d+$/.test(size)) throw Error('Invalid Git blob header')
    const data = buffer.subarray(end + 1, end + 1 + Number(size))
    const text = data.toString('utf8')
    if (
      buffer[end + 1 + Number(size)] !== 10 ||
      data.length !== Number(size) ||
      !Buffer.from(text).equals(data)
    )
      throw Error('Invalid Git blob size')
    start = end + data.length + 2
    return { file: row.file, key: row.key, text }
  })
}

export async function mergeCandidateTrees(
  root: string,
  rows: (
    | { file: string; key: string; base: string; left: string; right: string }
    | { file: string; key: string; base: null; left: string; right: string }
  )[],
  signal?: AbortSignal
) {
  if (!rows.length) return []
  const git = hostTools(root).find('git')
  if (!git) return []
  const command = privateGit(git, signal)
  try {
    return await withTemporaryGit(await realpath(tmpdir()), command, async (dir: string) => {
      await command(dir, ['fast-import', '--quiet', '--depth=0'], candidateTrees(rows))
      const { tree, conflicts } = await mergeTree(dir, command)
      const merged = [],
        unresolved = [],
        queries = []
      for (const [index, row] of rows.entries()) {
        const filename = `f${index}`
        if (conflicts.has(filename)) unresolved.push({ file: row.file, key: row.key, conflict: true })
        else {
          merged.push(row)
          queries.push(Buffer.from(`${tree}:${filename}\n`))
        }
      }
      if (!queries.length) return unresolved
      const result = await command(dir, ['cat-file', '--batch'], queries)
      return [...unresolved, ...readBlobs(result, merged)]
    })
  } catch (error) {
    signal?.throwIfAborted()
    // Older Git without --write-tree uses the same conservative merge and
    // conflict UI as projects on systems with no Git installed.
    if (errorInfo(error).code === 129 || errorInfo(error).code === 'ENOENT') return []
    throw error
  }
}
