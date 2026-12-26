// Public, bounded native streams. Neither raw CLI/JSON nor arbitrary stdout is a log format.
import path from 'node:path'

const secret =
  /(?:pass(?:word|wd)|private.?key|authorization|bearer|api.?key|secret|cookies?|tokens?\b|credential|\.env\b|sk[-_]|gh[pousr]_|AKIA|-----BEGIN|[A-Za-z\d+_/-]{32,}|密钥|口令|密码|凭据|令牌|[\w.+-]+@[\w.-]+|https?:|[a-z]:[\\/]|(?:^|\s)\/(?:home|users|tmp|etc|mnt|root)\/)/i
const unsafe = /[^\t\r\n\x20-\uffff]|[\x7f\u202a-\u202e\u2066-\u2069]/
const strip = (s: string) => s.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g'), '').trim()
const safe = (text: string) => !secret.test(text) && !unsafe.test(text)
export function publicPath(root: string, name: string | undefined) {
  if (typeof name !== 'string' || !name || unsafe.test(name) || /[\r\n\t]/.test(name)) return
  const rel = path.relative(root, path.resolve(root, name)).replaceAll('\\', '/')
  if (
    rel &&
    !path.isAbsolute(rel) &&
    !rel.includes(':') &&
    !rel.startsWith('/') &&
    !rel.split('/').some((p) => p.startsWith('.')) &&
    safe(rel)
  )
    return rel.slice(0, 160)
}

// Only accept entire records. A credential, JSON reply or code block can span provider deltas.
function lines(accept: (arg1: string) => void) {
  let pending = '',
    overflow = false
  return (chunk = '', flush = false) => {
    if (typeof chunk !== 'string') return
    const parts = chunk.split(/\r\n?|\n/)
    for (let i = 0; i < parts.length; i++) {
      if (!overflow && pending.length + parts[i].length <= 640) pending += parts[i]
      else overflow = true
      if (i === parts.length - 1 && !flush) break
      if (!overflow && pending) accept(strip(pending))
      pending = ''
      overflow = false
    }
  }
}
const modes: Record<string, string> = {
  read: '读取文件',
  list: '列出目录',
  search: '搜索',
  edit: '编辑文件',
  command: '运行命令',
  test: '执行测试',
  build: '构建',
  mcp: '调用 MCP',
}
const tools = new Set([
  'list_files',
  'search',
  'read_file',
  'write_file',
  'delete_file',
  'rename_file',
  'submit_file',
  'submit_replace',
  'insert_edge',
  'replace',
  'check_js',
  'run_test',
  'build',
  'mcp_call',
])
// Keep the most recent output. Sequence numbers never restart inside a call.
export function appendTerminal(rows: { text: string }[], row: { text: string }) {
  rows.push(row)
  let size = 0
  for (let i = rows.length - 1; i >= 0; i--) {
    size += rows[i].text.length
    if (size > 6144 || rows.length - i > 64) {
      rows.splice(0, i + 1)
      break
    }
  }
}

export function nativeConsole({
  root,
  emit,
  structured = false,
}: {
  root: string
  emit: (arg1: { seq: number; channel: string; text: string; at: string }) => void
  structured?: boolean
}) {
  let sealed = false,
    seq = 0,
    received = 0,
    next = 1,
    fence = false,
    muted = structured
  const commands = new Map()
  function send(channel: string, text: string) {
    if (sealed || !text || !safe(text)) return
    emit({ seq: ++seq, channel, text: text.slice(0, 280), at: new Date().toISOString() })
  }
  const prose = lines((line: string) => {
    if (/^(?:\x60{3}|~~~)/.test(line)) {
      fence = !fence
      return
    }
    if (fence || muted || !safe(line) || line.length > 280 || !line) return
    if (/^[[{]/.test(line)) {
      muted = true
      return
    }
    if (
      /[{}<>]|=>|^\s*["'$]|(?:^|\s)(?:import|export|const|let|var|class|def|return)\s|[=;]|^diff |^@@/.test(
        line
      )
    )
      return
    if (/[\p{L}]/u.test(line)) send('message', line)
  })
  function message(delta: string, finish = false) {
    if (typeof delta !== 'string' || sealed) return
    received += delta.length
    if (received >= next) {
      send('stream', `正在接收${structured ? '结构化' : '成员'}输出 · ${received} 字符`)
      next = received + 1024
    }
    if (!structured) prose(delta, finish)
  }
  function result(line: string) {
    // Test counters and compiler locations only. Read/grep output is private.
    if (
      /^(?:TAP version \d+|# (?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) \d+(?:\.\d+)?|(?:Tests|Test Files):?\s+(?:\d+\s+(?:passed|failed|skipped|total)[, |]*)+|\d+ (?:passed|failed) in [\d.]+s)$/i.test(
        line
      )
    )
      send('stdout', line)
    else {
      const m = line.match(/^(.+?)\((\d+),(\d+)\): error (TS\d+):/)
      const file = m && publicPath(root, m[1])
      if (file) send('stdout', `${file} (${m[2]},${m[3]}) · ${m[4]}`)
    }
  }
  function command(
    item: {
      id: string
      command: string
      type: string
      aggregatedOutput?: unknown
      exitCode?: unknown
      durationMs?: number
    },
    event: { kind: string; file?: string; status?: string } | undefined,
    done: boolean
  ) {
    if (!event || !item || sealed) return
    const key = item.id,
      kind = event.kind,
      file = publicPath(root, event.file)
    // A single shell invocation can combine several operations. Show only known
    // executable names, in order, without pairing the first one with a later action.
    const names = new Set()
    if (!done && typeof item.command === 'string') {
      for (const match of item.command.matchAll(
        /(?:^|[\s"';&|])(node|npm|pnpm|cargo|pytest|tsc|python|git|rg|Get-Content|Get-ChildItem)(?:\.exe)?(?=[\s"';&|]|$)/gi
      )) {
        names.add(match[1])
        if (names.size === 4) break
      }
    }
    if (!done) {
      if (
        key &&
        commands.size < 24 &&
        item.type === 'commandExecution' &&
        !['read', 'list', 'search'].includes(kind)
      )
        commands.set(key, { write: lines(result), seen: false })
      send(
        'command',
        [names.size > 1 ? '组合命令' : modes[kind], [...names].join(' / '), file].filter(Boolean).join(' · ')
      )
      return
    }
    const stream = commands.get(key)
    if (stream) {
      stream.write(
        !stream.seen && typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput.slice(-4096) : '',
        true
      )
      commands.delete(key)
    }
    send(
      'exit',
      [
        modes[kind],
        event.status === 'failed' ? '失败' : '完成',
        file,
        Number.isInteger(item.exitCode) ? `退出码 ${item.exitCode}` : null,
        Number.isSafeInteger(item.durationMs) ? `${item.durationMs} ms` : null,
      ]
        .filter(Boolean)
        .join(' · ')
    )
  }
  return {
    command,
    message,
    messageEnd(text = '') {
      if (!received && typeof text === 'string') message(text, true)
      else prose('', true)
    },
    delta(id: string, value: string) {
      const stream = commands.get(id)
      if (stream && typeof value === 'string') {
        stream.seen = true
        stream.write(value)
      }
    },
    step(kind: string, status: string, info: { file?: string; exitCode?: number } = {}) {
      const file = publicPath(root, info.file)
      send(
        status === 'running' ? 'command' : 'exit',
        [
          modes[kind],
          file,
          status === 'running' ? '开始' : status === 'failed' ? '失败' : '完成',
          Number.isInteger(info.exitCode) ? `退出码 ${info.exitCode}` : null,
        ]
          .filter(Boolean)
          .join(' · ')
      )
    },
    tool(
      name: string,
      ok: boolean,
      info: { file?: string; to?: string; bytes?: number; output?: string } = {}
    ) {
      if (!tools.has(name)) return
      send(
        'tool',
        [
          name,
          publicPath(root, info.file),
          publicPath(root, info.to),
          ok ? '成功' : '失败',
          Number.isSafeInteger(info.bytes) ? `${info.bytes} B` : null,
        ]
          .filter(Boolean)
          .join(' · ')
      )
      if (name === 'run_test' && typeof info.output === 'string') lines(result)(info.output, true)
    },
    close() {
      if (sealed) return
      prose('', true)
      for (const c of commands.values()) c.write('', true)
      commands.clear()
      if (received) send('stream', `收到输出 · ${received} 字符`)
      sealed = true
    },
  }
}
