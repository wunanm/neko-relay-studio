import { readdir, readFile } from 'node:fs/promises'

type Read = (file: string) => Promise<string>
type List = (dir: string) => Promise<string[]>

function number(value: string) {
  const n = Number(value)
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(n) || n <= 1) throw Error('Invalid Linux PID')
  return n
}
async function checked<T>(file: string, load: (file: string) => Promise<T>) {
  try {
    return await load(file)
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException)?.code ?? 'read failed'
    throw Error(`Linux PSS unavailable at ${file} (${code})`, { cause })
  }
}

// children belongs to a task, not the entire process. A Chromium worker
// thread can create a helper absent from the main thread's child list.
async function tree(root: number, read: Read, list: List) {
  const identity = new Map<number, string>()
  const pending = new Map<number, number>([[number(String(root)), 0]])
  for (const [pid, parent] of pending) {
    const base = `/proc/${pid}`
    const stat = await checked(`${base}/stat`, read)
    // comm may contain spaces and ')' characters. Fields 4 and 22 are
    // the real parent and the process start time in boot clock ticks.
    const end = stat.lastIndexOf(') ')
    const fields = stat
      .slice(end + 2)
      .trim()
      .split(/\s+/)
    if (
      !stat.startsWith(`${pid} (`) ||
      end < 0 ||
      !/^\d+$/.test(fields[1]) ||
      !/^\d+$/.test(fields[19]) ||
      (parent && Number(fields[1]) !== parent) ||
      /^[ZXx]$/.test(fields[0])
    ) {
      throw Error(`Invalid or changed Linux process ${pid}`)
    }
    identity.set(pid, `${fields[1]}/${fields[19]}`)
    const tasks = await checked(`${base}/task`, list)
    if (!tasks.includes(String(pid))) throw Error(`Missing task leader for PID ${pid}`)
    const groups = await Promise.all(
      tasks.map((tid) => checked(`${base}/task/${number(tid)}/children`, read))
    )
    for (const group of groups) {
      if (!group.trim()) continue
      for (const value of group.trim().split(/\s+/)) {
        const child = number(value)
        if (pending.has(child)) throw Error(`Duplicate Linux child PID ${child}`)
        pending.set(child, pid)
      }
    }
  }
  if (identity.size < 4) throw Error('Linux PSS needs at least four Electron processes')
  return identity
}

function pss(pid: number, text: string) {
  const rows = text.split('\n').filter((line) => /^Pss:/.test(line))
  const match = rows.length === 1 && /^Pss:[ \t]+(\d+)[ \t]+kB[ \t]*$/.exec(rows[0])
  const value = match ? Number(match[1]) : 0
  if (!Number.isSafeInteger(value) || value <= 0) throw Error(`Invalid Pss for PID ${pid}`)
  return value
}

export async function measureLinuxPss(
  rootPid: number,
  read: Read,
  list: List,
  required: number[] = []
): Promise<number> {
  const before = await tree(rootPid, read, list)
  if (required.some((pid) => !before.has(pid))) throw Error('Linux PSS omitted a measured Electron process')
  const values = await Promise.all(
    [...before.keys()].map(async (pid) => pss(pid, await checked(`/proc/${pid}/smaps_rollup`, read)))
  )
  const after = await tree(rootPid, read, list)
  if (before.size !== after.size || [...before].some(([pid, id]) => after.get(pid) !== id))
    throw Error('Linux process tree changed during PSS measurement')
  const total = values.reduce((sum, value) => sum + value, 0)
  if (!Number.isSafeInteger(total)) throw Error('Invalid Linux PSS total')
  return total
}

export async function linuxPssKiB(rootPid: number, required: number[]): Promise<number> {
  if (process.platform !== 'linux') throw Error('Linux PSS requires procfs on Linux')
  return measureLinuxPss(
    rootPid,
    (file) => readFile(file, 'utf8'),
    (dir) => readdir(dir),
    required
  )
}
