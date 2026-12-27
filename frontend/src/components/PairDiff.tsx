import { type ReactNode, useCallback } from 'react'
import { useLayoutOnChange } from '../useOnChange'
import { scrollByKey, useScrollRegion } from '../services/scrollRegion'
import { focusOnOpen, keyedRows } from '../viewValues'
import { Fragment, useMemo, useRef, useState } from 'react'
import { ChevronUp, ChevronDown, Trash2, CornerDownLeft } from 'lucide-react'
import { difference, pairLines, type Pair } from '../services/pairLines'
import type { DiffFile, InlineComment } from '../types/relay'
import './PairDiff.css'
type Side = 'old' | 'new'
type Mark = { side: Side; line: number; path: string; content: string }
const pageSize = 140
const labels = { old: '原文', new: '改后' }

// Text spans only. No HTML injection, source execution or external grammar fetches.
const lex =
  /("[^"\\]*(?:\\.[^"\\]*)*"|'[^'\\]*(?:\\.[^'\\]*)*'|\/\/.*$|#.*$|\b(?:const|let|var|import|export|type|interface|default|as|from|true|false|null|return|try|catch|if|else|async|await|new|throw|extends|function|class|def|elif|except|for|in|not|or|and|None|True|False|pass|yield|match|case|pub|use|struct|fn|impl|mut|while|break|continue)\b|\b\d+(?:\.\d+)?\b|\b[A-Za-z_]\w*(?=\s*\())/g
function tint(text: string) {
  if (text.length > 1200) return text
  let offset = 0
  return keyedRows(text.split(lex)).map(({ item: token, rowKey }, i) => {
    offset += token.length
    if (!(i % 2)) return token
    const kind = /^["']/.test(token)
      ? 'literal'
      : /^(#|\/)/.test(token)
        ? 'comment'
        : /^\d/.test(token)
          ? 'number'
          : text.slice(offset).trimStart().startsWith('(')
            ? 'function'
            : 'key'
    return (
      <span key={rowKey} className={`pd-${kind}`}>
        {token}
      </span>
    )
  })
}
function Code({ text, peer, code }: { text: string; peer?: string; code: boolean }) {
  const paint = code ? tint : (v: string) => v
  if (peer == null || text === peer) return <>{paint(text)}</>
  const [start, change, end] = difference(text, peer)
  return (
    <>
      {paint(start)}
      <mark>{paint(change)}</mark>
      {paint(end)}
    </>
  )
}

export function PairDiff({
  file,
  unified,
  displayPath,
  comments,
  remove,
  save,
  oldTitle,
  newTitle,
  onInspect,
}: {
  file: DiffFile
  unified: ReactNode
  displayPath?: string
  comments: InlineComment[]
  remove: (id: string) => void
  save: (mark: Mark, text: string) => void
  oldTitle: string
  newTitle: string
  onInspect: () => void
}) {
  // Keep page and unsent notes scoped to the keyed revision when the pane collapses.
  // Only the visible layout builds its row tree.
  const paired = unified == null
  const { rows, changes } = useMemo(
    () => (paired ? pairLines(file) : { rows: [], changes: [] }),
    [file, paired]
  )
  const [index, setIndex] = useState(0)
  const [destination, setDestination] = useState<number>()
  const [draft, edit] = useState<Mark>()
  const [text, setText] = useState('')
  const pane = useRef<HTMLElement>(null)
  const origin = useRef<HTMLButtonElement>(null)
  function closeNote() {
    edit(undefined)
    setText('')
    const trigger = origin.current
    if (trigger?.isConnected) trigger.focus()
    else pane.current?.focus()
  }
  useScrollRegion(pane)
  const pages = Math.max(1, Math.ceil(rows.length / pageSize))
  const page = Math.max(0, Math.min(index, pages - 1))
  const start = page * pageSize
  const position = destination == null ? -1 : changes.indexOf(destination)
  const notes = useMemo(() => comments.filter((c) => c.path === file.path), [file.path, comments])
  function go(row: number) {
    setIndex(Math.floor(row / pageSize))
    setDestination(row)
    if (destination === row)
      pane.current?.querySelector(`[data-row="${row}"]`)?.scrollIntoView({ block: 'center' })
  }
  function advance(dir: number) {
    const i =
      position < 0
        ? dir === 1
          ? changes.findIndex((r) => r >= start)
          : changes.filter((r) => r < start).length - 1
        : position + dir
    go(changes[i] ?? (dir === 1 ? changes[0] : changes[changes.length - 1]))
  }
  useLayoutOnChange(
    [page, paired],
    useCallback(() => {
      const area = pane.current
      if (!area) return
      area.scrollTop = 0
      if (destination != null)
        area.querySelector(`[data-row="${destination}"]`)?.scrollIntoView({ block: 'center' })
    }, [destination])
  )
  if (!paired) return unified
  function cell(row: Pair, side: Side) {
    const line = row[side]
    const n = side === 'old' ? line?.oldLine : line?.newLine
    if (!line || n == null) return <div className="pd-gap" />
    const selected = notes.filter(
      (c) => c.line === n && (c.side ?? (line.type === 'del' ? 'old' : 'new')) === side
    )
    return (
      <div className={`pd-cell pd-${line.type}`}>
        <button
          type="button"
          aria-label={`${labels[side]}第 ${n} 行批注`}
          ref={draft?.side === side && draft.line === n ? origin : undefined}
          onClick={(e) => {
            if (e.currentTarget === origin.current) {
              pane.current?.parentElement?.querySelector('input')?.focus()
              return
            }
            onInspect()
            edit({ path: file.path, line: n, content: line.content, side })
            setText('')
          }}
        >
          <span>{n}</span>
          <i>{line.type === 'del' ? '−' : line.type === 'add' ? '+' : ''}</i>
          <code>
            <Code
              code={/\.(?:[mc]?[jt]sx?|py|json|rs|go|cpp|java|vue|svelte)$/i.test(file.path)}
              text={line.content}
              peer={row[side === 'new' ? 'old' : 'new']?.content}
            />
            {line.noNewline && <small> ↵ 无末尾换行</small>}
          </code>
        </button>
        {selected.map((c) => (
          <div key={c.id} className="pd-note">
            {c.comment}
            <button type="button" aria-label="移除批注" onClick={() => remove(c.id)}>
              <Trash2 size={13} />
            </button>
          </div>
        ))}
      </div>
    )
  }
  return (
    <div className="pd">
      <div className="pd-nav">
        <strong title={displayPath ?? file.path}>{displayPath ?? file.path}</strong>
        {changes.length > 0 && (
          <div>
            <button type="button" title="上一处改动" aria-label="上一处改动" onClick={() => advance(-1)}>
              <ChevronUp size={14} />
            </button>
            {position < 0 ? `${changes.length} 处改动` : `${position + 1} / ${changes.length}`}
            <button type="button" title="下一处改动" aria-label="下一处改动" onClick={() => advance(1)}>
              <ChevronDown size={14} />
            </button>
          </div>
        )}
        {pages > 1 && (
          <div>
            <button type="button" disabled={!page} onClick={() => go(start - pageSize)}>
              上一页
            </button>
            <select
              aria-label="差异页码"
              value={page}
              onChange={(e) => go(Number(e.target.value) * pageSize)}
            >
              {Array.from({ length: pages }, (_, number) => number).map((i) => (
                <option key={i} value={i}>
                  {i + 1} / {pages}
                </option>
              ))}
            </select>
            <button type="button" disabled={page + 1 === pages} onClick={() => go(start + pageSize)}>
              下一页
            </button>
          </div>
        )}
      </div>
      <section className="pd-lens" ref={pane} onKeyDown={scrollByKey} aria-label="并排代码">
        <div className="pd-paper">
          <div className="pd-head">
            <span>
              原文 · {oldTitle} <b>−{file.deletions}</b>
            </span>
            <span>
              改后 · {newTitle} <b>+{file.additions}</b>
            </span>
          </div>
          {!rows.length && (
            <p>{file.status === 'D' ? '已删除空文件' : file.status === 'A' ? '新增空文件' : '无文本差异'}</p>
          )}
          {keyedRows(rows.slice(start, start + pageSize)).map(({ item: r, rowKey }, i) => (
            <Fragment key={rowKey}>
              {r.header || r.note ? (
                <div className="pd-hunk" data-row={i + start}>
                  {r.header ?? r.note}
                </div>
              ) : (
                <div className="pd-pair" data-row={i + start} data-picked={i + start === destination}>
                  {cell(r, 'old')}
                  {cell(r, 'new')}
                </div>
              )}
            </Fragment>
          ))}
        </div>
      </section>
      {draft && (
        <form
          className="pd-form"
          onSubmit={(e) => {
            e.preventDefault()
            if (text.trim()) {
              save(draft, text.trim())
              closeNote()
            }
          }}
        >
          <span>
            {labels[draft.side]} L{draft.line}
          </span>
          <input
            key={draft.side + draft.line}
            ref={focusOnOpen}
            aria-label={`${labels[draft.side]}第 ${draft.line} 行批注内容`}
            placeholder="写下行级批注"
            value={text}
            onKeyDown={(e) => {
              if (!e.nativeEvent.isComposing && e.key === 'Escape') closeNote()
            }}
            onChange={(e) => setText(e.target.value)}
          />
          <button type="submit" disabled={!text.trim()}>
            保存 <CornerDownLeft size={13} />
          </button>
          <button type="button" onClick={closeNote}>
            取消
          </button>
        </form>
      )}
    </div>
  )
}
