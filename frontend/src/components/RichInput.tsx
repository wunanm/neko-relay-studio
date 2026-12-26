import { useCommittedCallback } from '../services/useCommittedCallback'
import { keyedRows } from '../viewValues'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Library, type Selection } from './Library'
import { ImagePlus, Paperclip, X } from 'lucide-react'
import type { FileTreeNode } from '../types/relay'
import { relayApi } from '../services/api'

type Draft = { text: string; files: string[]; images: string[] }
const drafts = new Map<string, Draft>()
const watchers = new Set<() => void>()
const empty: Draft = { text: '', files: [], images: [] }
function subscribe(cb: () => void) {
  watchers.add(cb)
  return () => {
    watchers.delete(cb)
  }
}
function put(id: string, value: Draft) {
  if (!value.text && !value.files.length && !value.images.length) drafts.delete(id)
  else drafts.set(id, value)
  watchers.forEach((cb) => {
    cb()
  })
}
export function useDraft(id: string) {
  const draft = useSyncExternalStore(subscribe, () => drafts.get(id) || empty)
  return [draft, (change: Partial<Draft>) => put(id, { ...(drafts.get(id) || empty), ...change })] as const
}
export function clearSent(id: string, sent: Draft) {
  const latest = drafts.get(id)
  if (!latest) return
  if (latest === sent) put(id, empty)
  else if (latest.text.startsWith(sent.text))
    put(id, {
      text: latest.text.slice(sent.text.length).trimStart(),
      files: latest.files.filter((p) => !sent.files.includes(p)),
      images: latest.images.slice(sent.images.length),
    })
}
export function sendPick(id: string, text: string, image?: string) {
  const old = drafts.get(id) || empty
  if (image && old.images.length >= 20) throw Error('请先移除一张草稿图片')
  const next = [old.text, text].filter(Boolean).join('\n')
  if (next.length > 4000) throw Error('草稿超过 4000 字，请先缩短内容')
  put(id, { ...old, text: next, images: image ? [...old.images, image] : old.images })
}
export function flatten(tree: FileTreeNode[]): string[] {
  return tree
    .flatMap((n) => (n.kind === 'dir' ? flatten(n.children || []) : [n.path]))
    .filter(
      (s) =>
        !/(^|\/)(\.|credentials|secrets?|id_rsa)|\.(pem|key|pfx|p12|kdbx|exe|png|jpe?g|webp|zip|dll|ico|pdf|woff2?)$/i.test(
          s
        )
    )
}
type Props = React.TextareaHTMLAttributes<HTMLTextAreaElement> & {
  lib: Selection
  directImages?: boolean
  taskId?: string
  workspace?: string
  text: string
  edit: (s: string) => void
  images: string[]
  setImages: (a: string[]) => void
  files?: string[]
  addFile: (p: string) => boolean
  removeFile?: (p: string) => void
}
export function RichInput({
  lib,
  directImages,
  taskId,
  workspace,
  text,
  edit,
  images,
  setImages,
  files,
  addFile,
  removeFile,
  onKeyDown,
  ...props
}: Props) {
  const attachFiles = useRef<((files: File[]) => void) | null>(null)
  const area = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const [all, index] = useState<{ path: string; search: string }[]>([])
  const [at, mention] = useState<{ start: number; end: number; q: string }>()
  const [selected, select] = useState(0)
  const [error, fail] = useState('')
  const [loading, busy] = useState(false)
  const [reading, read] = useState(false)
  const active = !!at
  useEffect(() => {
    if (!active) return
    let gone = false
    busy(true)
    index([])
    const request = taskId
      ? relayApi.getWorkspaceTree(true, taskId)
      : relayApi.treeFor(workspace?.trim() || '')
    void request
      .then(async (res) => {
        const paths = flatten(res.tree)
        const toPinyin = paths.some((p) => /\p{Script=Han}/u.test(p))
          ? (await import('pinyin-pro')).pinyin
          : null
        if (gone) return
        index(
          paths.map((path) => {
            const syllables =
              toPinyin && /\p{Script=Han}/u.test(path)
                ? toPinyin(path, { toneType: 'none', type: 'array' })
                : []
            return {
              path,
              search: [path, syllables.join(''), syllables.map((s) => s[0]).join('')].join(' ').toLowerCase(),
            }
          })
        )
      })
      .catch(() => {
        if (!gone) fail('无法读取文件树，请检查项目目录')
      })
      .finally(() => {
        if (!gone) busy(false)
      })
    return () => {
      gone = true
    }
  }, [taskId, workspace, active])
  const rows = all.filter((x) => x.search.includes(at?.q || '')).slice(0, 8)
  function detect(el: HTMLTextAreaElement) {
    const end = el.selectionStart
    const match = el.value.slice(0, end).match(/(?:^|[\s，。；(（])@([^\s@]*)$/)
    mention(match ? { start: end - match[1].length - 1, end, q: match[1].toLowerCase() } : undefined)
    select(0)
  }
  function pick(path: string) {
    if (!at || !addFile(path)) return
    const value = text.slice(0, at.start) + (taskId ? '' : `@${path} `) + text.slice(at.end)
    const pos = value.length - (text.length - at.end)
    edit(value)
    mention(undefined)
    requestAnimationFrame(() => {
      area.current?.focus()
      area.current?.setSelectionRange(pos, pos)
    })
  }
  async function attach(list: File[]) {
    if (!list.length || reading || lib.busy) return
    fail('')
    const size =
      images.reduce((n, url) => n + url.length, 0) + list.reduce((n, f) => n + Math.ceil(f.size / 3) * 4, 0)
    if (
      (!taskId && !directImages) ||
      size > 24 * 1024 * 1024 ||
      images.length + list.length > 20 ||
      list.some((f) => !/^image\/(png|jpeg|webp)$/.test(f.type) || f.size > 8388608)
    )
      return attachFiles.current?.(list)
    read(true)
    if (directImages) lib.change((rows) => rows, true)
    try {
      const urls = await Promise.all(
        list.map(
          (f) =>
            new Promise<string>((resolve, reject) => {
              const reader = new FileReader()
              reader.onload = () => resolve(String(reader.result))
              reader.onerror = reject
              reader.readAsDataURL(f)
            })
        )
      )
      setImages([...images, ...urls])
    } catch {
      fail('图片读取失败')
    } finally {
      read(false)
      if (directImages) lib.change((rows) => rows, false)
    }
  }
  const surface = useRef<HTMLDivElement>(null)
  const receiveDrop = useCommittedCallback((event: DragEvent) => {
    event.preventDefault()
    const files = Array.from(event.dataTransfer?.files ?? [])
    if (!files.length || props.disabled) return
    if (directImages) void attach(files)
    else attachFiles.current?.(files)
  })
  useEffect(() => {
    const root = surface.current
    if (!root) return
    const allowDrop = (event: DragEvent) => event.preventDefault()
    root.addEventListener('dragover', allowDrop)
    root.addEventListener('drop', receiveDrop)
    return () => {
      root.removeEventListener('dragover', allowDrop)
      root.removeEventListener('drop', receiveDrop)
    }
  }, [receiveDrop])
  return (
    <div ref={surface} className="rich-input">
      <Library key={lib.key} lib={lib} attach={attachFiles} disabled={props.disabled} />
      {at && (
        <div className="mention-list" role="listbox" aria-label="引用项目文件">
          {loading
            ? '正在读取文件…'
            : !rows.length
              ? '暂无匹配文件'
              : rows.map(({ path }, i) => (
                  <button
                    type="button"
                    role="option"
                    key={path}
                    aria-selected={i === selected}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => pick(path)}
                  >
                    {path}
                  </button>
                ))}
        </div>
      )}
      {(!!files?.length || !!images.length) && (
        <div className="ref-row">
          {files?.map((p) => (
            <button
              type="button"
              disabled={props.disabled}
              key={p}
              onClick={() => removeFile?.(p)}
              title={`移除 ${p}`}
            >
              <Paperclip size={12} />
              <span>{p}</span>
              <X size={12} />
            </button>
          ))}
          {keyedRows(images, (item) => [item.length, item.slice(-80)]).map(({ item: src, rowKey }, i) => (
            <button
              key={rowKey}
              type="button"
              disabled={reading || props.disabled}
              onClick={() => setImages(images.filter((_, n) => n !== i))}
              title="移除图片"
            >
              <img src={src} alt={`附图 ${i + 1}`} />
              <X size={12} />
            </button>
          ))}
        </div>
      )}
      <textarea
        {...props}
        ref={area}
        value={text}
        onChange={(e) => {
          edit(e.target.value)
          detect(e.currentTarget)
          fail('')
        }}
        onClick={(e) => detect(e.currentTarget)}
        onBlur={() => mention(undefined)}
        onPaste={(e) => {
          const list = Array.from(e.clipboardData.files)
          if (list.length) {
            e.preventDefault()
            void attach(list)
          }
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return
          if (at && ['ArrowUp', 'ArrowDown', 'Enter', 'Tab', 'Escape'].includes(e.key)) {
            e.preventDefault()
            e.stopPropagation()
            if (e.key === 'Escape') mention(undefined)
            else if (rows.length && (e.key === 'Enter' || e.key === 'Tab'))
              pick(rows[selected]?.path || rows[0].path)
            else if (rows.length)
              select((selected + (e.key === 'ArrowUp' ? -1 : 1) + rows.length) % rows.length)
            return
          }
          if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) mention(undefined)
          if (!reading) onKeyDown?.(e)
        }}
      />
      <input
        hidden
        ref={picker}
        type="file"
        multiple
        accept="image/png,image/jpeg,image/webp"
        onChange={(e) => {
          void attach(Array.from(e.target.files || []))
          e.target.value = ''
        }}
      />
      <button
        type="button"
        className="image-add"
        title="添加图片 · Ctrl+V"
        aria-label="添加图片"
        disabled={props.disabled || reading || lib.busy || images.length >= 20}
        onClick={() => picker.current?.click()}
      >
        <ImagePlus size={16} />
      </button>
      {error && <small role="alert">{error}</small>}
    </div>
  )
}
