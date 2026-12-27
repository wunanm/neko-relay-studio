import { useState, useRef, useEffect, useMemo } from 'react'
import { FileCode2, Folder, Search } from 'lucide-react'
import { relayApi } from '../services/api'
import { channels, type Channel } from './api'
import { projectQuote, type Attachment } from './composer.ts'
import './source.css'

export function ProjectBinding({
  channel,
  update,
  open,
}: {
  channel: Channel
  update: (channel: Channel) => void
  open?: () => void
}) {
  const [error, warn] = useState('')
  const [saving, save] = useState(false)
  const project = channel.preferences?.project
  if (channel.kind !== 'group') return null
  async function bind(clear: boolean) {
    save(true)
    try {
      const path = clear ? null : await relayApi.pickLocalDirectory(true)
      if (!clear && !path) return
      const result = await channels.preferences(channel.id, { action: 'project', path })
      update(result.channel)
      warn('')
      if (path) open?.()
    } catch (error) {
      warn((error as Error).message)
    } finally {
      save(false)
    }
  }
  return (
    <div className="n-binding">
      <div className="n-row">
        <Folder size={15} />
        <span className="n-fill n-cut">{project?.label ?? '无需创建任务'}</span>
        <button type="button" className="n-btn" disabled={saving} onClick={() => bind(false)}>
          {project ? '更换目录' : '绑定只读目录'}
        </button>
        {project && (
          <button type="button" disabled={saving} onClick={() => bind(true)}>
            解绑
          </button>
        )}
      </div>
      {error && <small role="alert">{error}</small>}
    </div>
  )
}

type Tree = { folders: Map<string, Tree>; files: string[] }
function tree(paths: string[]) {
  const root: Tree = { folders: new Map(), files: [] }
  for (const file of paths) {
    let cursor = root
    for (const part of file.split('/').slice(0, -1)) {
      const folder: Tree = cursor.folders.get(part) ?? { folders: new Map(), files: [] }
      cursor.folders.set(part, folder)
      cursor = folder
    }
    cursor.files.push(file)
  }
  return root
}
type BranchProps = { node: Tree; current: string; pick: (file: string) => void; expanded: boolean }
function Branch({ node, current, pick, expanded }: BranchProps) {
  return (
    <>
      {[...node.folders].map(([name, child]) => (
        <details key={name} open={expanded || current.split('/').includes(name)}>
          <summary>
            <Folder size={13} /> {name}
          </summary>
          <div>
            <Branch node={child} current={current} pick={pick} expanded={expanded} />
          </div>
        </details>
      ))}
      {node.files.map((file) => (
        <button
          type="button"
          key={file}
          aria-current={current === file}
          title={file}
          onClick={() => pick(file)}
        >
          <FileCode2 size={14} />
          {file.split('/').at(-1)}
        </button>
      ))}
    </>
  )
}
const tokens =
  /(\/\/.*|^\s*#.*|\/\*.*?\*\/)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\x60[^\x60]*\x60)|(\b(?:async|await|def|class|type|enum|return|function|const|let|var|new|if|else|try|catch|throw|from|export|import|for|in|of|while|interface|public|private|static|package|func|fn|impl|use|struct|extends|as|default|void|true|false|null|None)\b)|(\b\d+(?:\.\d+)?\b)/g
function colorLine(line: string) {
  if (line.length > 3000) return line
  let start = 0
  const pieces = []
  for (const match of line.matchAll(tokens)) {
    pieces.push(line.slice(start, match.index))
    pieces.push(
      <span key={match.index} className={`tok-${match.slice(1).findIndex(Boolean)}`}>
        {match[0]}
      </span>
    )
    start = match.index + match[0].length
  }
  return [...pieces, line.slice(start)]
}
function SourceCode({ text, highlight }: { text: string; highlight: (part: string) => void }) {
  const node = useRef<HTMLElement>(null)
  useEffect(() => {
    const onSelection = () => {
      const selection = window.getSelection()
      if (
        selection &&
        node.current?.contains(selection.anchorNode) &&
        node.current.contains(selection.focusNode)
      )
        highlight(selection.toString())
    }
    document.addEventListener('selectionchange', onSelection)
    return () => document.removeEventListener('selectionchange', onSelection)
  }, [highlight])
  const lines = useMemo(() => {
    const rows = text.split(/\r?\n/)
    if (text.length > 180000 || rows.length > 5000) return text
    return rows.map((line, index) => (
      <span className="n-line" key={String(index + 1)} data-line={index + 1}>
        {colorLine(line)}
        {index + 1 < rows.length ? '\n' : ''}
      </span>
    ))
  }, [text])
  return (
    <section ref={node} aria-label="只读源码" className="n-code">
      <code>{lines}</code>
    </section>
  )
}
type SourceProps = { channel: Channel; taskId?: string; go: () => void; attach: (file: Attachment) => void }
export function ProjectFiles({ channel, taskId, go, attach }: SourceProps) {
  const binding = taskId ? undefined : channel.preferences?.project?.id
  const channelId = channel.id
  const [query, filter] = useState('')
  const [files, setFiles] = useState<string[]>([])
  const [path, select] = useState('')
  const [text, display] = useState('')
  const [selection, highlight] = useState('')
  const [status, report] = useState('正在读取目录…')
  useEffect(() => {
    let cancelled = false
    channels
      .files(channelId, taskId, undefined, binding)
      .then(({ files = [], truncated }) => {
        if (cancelled) return
        setFiles(files)
        select(files[0] ?? '')
        report(files.length ? (truncated ? '目录较大，仅列出部分文件' : '') : '暂无可查看的文件')
      })
      .catch((error) => {
        if (!cancelled) report(error.message)
      })
    return () => {
      cancelled = true
    }
  }, [channelId, taskId, binding])
  const [failure, fail] = useState('')
  useEffect(() => {
    if (!path) return
    let cancelled = false
    channels
      .files(channelId, taskId, path, binding)
      .then(({ content }) => {
        if (!cancelled) display(content ?? '')
      })
      .catch((error) => {
        if (!cancelled) fail(error.message)
      })
    return () => {
      cancelled = true
    }
  }, [channelId, taskId, path, binding])
  const matching = useMemo(
    () => files.filter((file) => file.toLowerCase().includes(query.toLowerCase().trim())),
    [files, query]
  )
  const listing = useMemo(() => tree(matching), [matching])
  const excerpt = selection || text
  return (
    <div className="n-source-reader">
      {status && <output>{status}</output>}
      {!!files.length && (
        <>
          <label className="n-row n-file-filter">
            <Search size={15} />
            <input
              type="search"
              placeholder="搜索目录或文件…"
              aria-label="搜索项目文件"
              value={query}
              onChange={(event) => filter(event.target.value)}
            />
            <small>{matching.length}</small>
          </label>
          <nav aria-label="项目文件" className="n-tree">
            {matching.length === 0 && <small>没有匹配的路径</small>}
            <Branch
              expanded={!!query}
              node={listing}
              current={path}
              pick={(file) => {
                if (file === path) return
                display('')
                highlight('')
                fail('')
                select(file)
              }}
            />
          </nav>
          <small className="n-cut" title={path}>
            {path}
          </small>
          <SourceCode key={path} text={text} highlight={highlight} />
          {failure && <small role="alert">{failure}</small>}
          <div className="n-row">
            <small className="n-fill">
              {excerpt.length > 32000
                ? '请选择 32000 字以内的片段'
                : `只读 · ${excerpt.length} 字 · 发送后才分享`}
            </small>
            <button
              type="button"
              className="n-btn"
              disabled={!excerpt || excerpt.length > 32000}
              onClick={() => {
                try {
                  attach({ name: path.split('/').pop() ?? path, text: excerpt, [projectQuote]: true })
                } catch (error) {
                  fail((error as Error).message)
                  return
                }
                go()
              }}
            >
              {selection ? '引用选中片段' : '引用到会话'}
            </button>
          </div>
        </>
      )}
    </div>
  )
}
