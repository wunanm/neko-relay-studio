import { FileCode2, Folder, Search } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useViewport } from '../shared/useViewport'
import { type Channel, channels } from './api'
import { type Attachment, projectQuote } from './composer.ts'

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
function CodePage({ rows, start, last }: { rows: string[]; start: number; last: boolean }) {
  const node = useRef<HTMLSpanElement>(null)
  const mounted = useViewport(node, '.n-code')
  // A plain text page keeps native Find, text selection, horizontal range and
  // line heights stable while only nearby pages own syntax token elements.
  return (
    <span ref={node}>
      {mounted
        ? rows.map((line, index) => (
            <span className="n-line" key={String(start + index)} data-line={start + index + 1}>
              {colorLine(line)}
              {!last || index < rows.length - 1 ? '\n' : ''}
            </span>
          ))
        : rows.join('\n') + (last ? '' : '\n')}
    </span>
  )
}
export function SourceCode({ text, highlight }: { text: string; highlight: (part: string) => void }) {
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
    if (rows.length > 240) {
      const pages = []
      for (let start = 0; start < rows.length; start += 80) {
        pages.push(
          <CodePage
            key={start}
            start={start}
            rows={rows.slice(start, start + 80)}
            last={start + 80 >= rows.length}
          />
        )
      }
      return pages
    }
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
type SourceProps = {
  maxChars?: number
  addLabel?: string
  initialPath?: string
  channel: Channel
  taskId?: string
  go: () => void
  attach: (file: Attachment) => void
}
export default function ProjectSource({
  channel,
  taskId,
  go,
  attach,
  initialPath,
  maxChars = 32000,
  addLabel,
}: SourceProps) {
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
        if (initialPath && !files.includes(initialPath)) {
          select('')
          report('当前只读目录中找不到该路径，请查看 Diff 或选择其他文件。')
          return
        }
        select(initialPath ?? files[0] ?? '')
        report(files.length ? (truncated ? '目录较大，仅列出部分文件' : '') : '暂无可查看的文件')
      })
      .catch((error) => {
        if (!cancelled) report(error.message)
      })
    return () => {
      cancelled = true
    }
  }, [channelId, taskId, binding, initialPath])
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
              {excerpt.length > maxChars
                ? `请选择 ${maxChars} 字以内的片段`
                : `只读 · ${excerpt.length} 字 · 发送后才分享`}
            </small>
            <button
              type="button"
              className="n-btn"
              disabled={!excerpt || excerpt.length > maxChars}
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
              {addLabel ?? (selection ? '引用选中片段' : '引用到会话')}
            </button>
          </div>
        </>
      )}
    </div>
  )
}
