import { useEffect, useRef, useState } from 'react'
import { flatten } from '../RichInput'
import { relayApi } from '../../services/api'
import { FolderOpen } from 'lucide-react'
import { paths } from './fileScope'
export function FileFields({
  workspace,
  name,
  placeholder,
  value,
  change,
  test = false,
  required = false,
}: {
  workspace: string
  name: string
  placeholder: string
  value: string
  change: (value: string) => void
  test?: boolean
  required?: boolean
}) {
  const [open, setOpen] = useState(false)
  const picker = useRef<HTMLDivElement>(null)
  const [items, setItems] = useState<string[]>()
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  useEffect(() => {
    if (!open || !workspace) return
    let stale = false
    setError('')
    setItems(undefined)
    relayApi
      .treeFor(workspace)
      .then((res) => {
        if (!stale)
          setItems(
            flatten(res.tree).filter(
              (p) => !/[，,\n]/.test(p) && (!test || /\.(?:test|spec)\.[cm]?js$/i.test(p))
            )
          )
      })
      .catch((e) => {
        if (!stale) setError(e.message)
      })
    return () => {
      stale = true
    }
  }, [workspace, open, test])
  useEffect(() => {
    if (open && (items || error)) picker.current?.scrollIntoView({ block: 'nearest' })
  }, [open, items, error])
  const selected = paths(value)
  const visible = items?.filter((p) => p.toLowerCase().includes(query.toLowerCase()))
  const props = { placeholder, required, value, className: 'orca-input', 'aria-label': name }
  return (
    <div className="core-paths">
      <div>
        <span>{name}</span>
        <button type="button" disabled={!workspace} aria-expanded={open} onClick={() => setOpen(!open)}>
          <FolderOpen size={13} />
          {open ? '收起' : '从项目选择'}
        </button>
      </div>
      {test ? (
        <input {...props} onChange={(e) => change(e.target.value)} />
      ) : (
        <textarea rows={2} {...props} onChange={(e) => change(e.target.value)} />
      )}
      {open && (
        <div ref={picker} className="core-picker">
          <input
            type="search"
            className="orca-input"
            placeholder="按文件名筛选"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.preventDefault()
            }}
          />
          {error ? (
            <small>{error}</small>
          ) : !visible ? (
            <small>正在读取目录…</small>
          ) : !visible.length ? (
            <small>没有匹配文件，可以直接输入路径。</small>
          ) : (
            visible.map((file) => (
              <button
                type="button"
                key={file}
                aria-pressed={selected.includes(file)}
                onClick={() => {
                  if (test) {
                    change(file)
                    setOpen(false)
                  } else
                    change(
                      (selected.includes(file)
                        ? selected.filter((p) => p !== file)
                        : [...selected, file]
                      ).join('\n')
                    )
                }}
              >
                {selected.includes(file) ? '✓ ' : '+ '}
                {file}
              </button>
            ))
          )}
        </div>
      )}
    </div>
  )
}
