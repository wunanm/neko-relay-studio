import { useOnChange } from '../useOnChange'
import { ensureValue, keyedRows } from '../viewValues'
import { useCommittedCallback } from '../services/useCommittedCallback'
import { useAction } from './interaction'
import { sendPick } from './RichInput'
import React, { useCallback, useEffect, useState } from 'react'
import {
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Check,
  ExternalLink,
  FileText,
  Folder,
  FolderOpen,
  Globe,
  RefreshCw,
  TerminalSquare,
} from 'lucide-react'
import type { ArtifactItem, FileTreeNode, RelayLane } from '../types/relay'
import { relayApi } from '../services/api'
import { NekoEmpty } from './NekoIcons'

// Only hydrate dependencies in the task's approved file set. The frame has an opaque
// origin and no network access, even for scripts that try to import additional code.
export async function localPage(
  entry: string,
  source: string,
  paths: string[],
  read: (path: string) => Promise<string>
) {
  const doc = document.implementation.createHTMLDocument('')
  doc.documentElement.innerHTML = source
  doc.querySelectorAll('base,meta[http-equiv]').forEach((n) => {
    n.remove()
  })
  const allowed = new Set(paths.map((p) => p.replaceAll('\\', '/')))
  const root = 'https://workspace.invalid/'
  const entryUrl = new URL(entry.replaceAll('\\', '/'), root)
  const files = new Map<string, Promise<string>>()
  const missing = new Set<string>()
  for (const el of doc.querySelectorAll('script[src],link[rel~="stylesheet"][href],img[src]')) {
    const field = el.tagName === 'LINK' ? 'href' : 'src'
    const raw = el.getAttribute(field) ?? ''
    if (raw.startsWith('data:')) continue
    try {
      const url = new URL(raw, entryUrl)
      const path = decodeURIComponent(url.pathname.slice(1))
      const kind =
        el.tagName === 'LINK' ? 'text/css' : el.tagName === 'IMG' ? 'image/svg+xml' : 'text/javascript'
      if (
        url.origin !== root.slice(0, -1) ||
        !allowed.has(path) ||
        !/\.(?:m?js|css|svg)$/i.test(path) ||
        (el.tagName === 'IMG' && !/\.svg$/i.test(path))
      )
        throw Error()
      if (!files.has(path)) files.set(path, read(path))
      el.setAttribute(
        field,
        `data:${kind};charset=utf-8,${encodeURIComponent(await ensureValue(files.get(path), 'files.get(path'))}`
      )
    } catch {
      el.removeAttribute(field)
      missing.add(raw)
    }
  }
  const policy =
    "default-src 'none'; base-uri 'none'; form-action 'none'; script-src data: 'unsafe-inline'; style-src data: 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:"
  const meta = doc.createElement('meta')
  meta.httpEquiv = 'Content-Security-Policy'
  meta.content = policy
  doc.head.prepend(meta)
  return { html: `<!doctype html>${doc.documentElement.outerHTML}`, missing: [...missing] }
}

interface PreviewPaneProps {
  previewPaths?: string[]
  focusPath?: string
  taskFiles?: Record<string, string>
  delivered?: boolean
  showChat?: () => void
  discuss?: (text: string, image?: string) => void
  mode: 'browser' | 'files'
  taskId: string
  backendOnline: boolean
  lanes: RelayLane[]
  selectedLaneId: string | null
  onSelectLane: (laneId: string | null) => void
  artifacts: ArtifactItem[]
  onReadFile: (path: string) => Promise<string>
}

function formatSize(bytes?: number): string {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export const PreviewPane: React.FC<PreviewPaneProps> = ({
  mode,
  focusPath,
  taskFiles,
  delivered,
  previewPaths = [],
  showChat,
  discuss,
  taskId,
  backendOnline,
  lanes,
  selectedLaneId,
  onSelectLane,
  artifacts,
  onReadFile,
}) => {
  const [picking, pick] = useState(false)
  const [notice, say] = useState('')
  const [highlight, setHighlight] = useState<{ left: number; top: number; width: number; height: number }>()
  const hover = React.useRef(0)
  const pendingHover = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const clearHover = useCallback(() => {
    hover.current++
    clearTimeout(pendingHover.current)
    setHighlight(undefined)
  }, [])
  useEffect(() => {
    if (!picking) return
    const cancel = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        pick(false)
      }
    }
    window.addEventListener('keydown', cancel)
    return () => {
      window.removeEventListener('keydown', cancel)
      clearHover()
    }
  }, [picking, clearHover])
  function inspect(e: React.PointerEvent<HTMLButtonElement>) {
    const inspectElement = window.desktopAPI?.inspectElement
    if (!inspectElement) return
    const bounds = e.currentTarget.getBoundingClientRect()
    const target = { name: requestName, x: e.clientX - bounds.left, y: e.clientY - bounds.top }
    const seq = ++hover.current
    clearTimeout(pendingHover.current)
    pendingHover.current = setTimeout(async () => {
      const result = await inspectElement(target).catch(() => undefined)
      if (seq === hover.current) setHighlight(result)
    }, 45)
  }
  const [html, showHtml] = useState<string>()
  const [urlInput, setUrlInput] = useState('')
  const [activeUrl, setActiveUrl] = useState('')
  const [requestName, setRequestName] = useState(() => `neko-${crypto.randomUUID()}`)
  const [failedFrame, setFailedFrame] = useState('')

  const disconnected = html === undefined && failedFrame === requestName
  useEffect(() => {
    if (mode !== 'browser' || !activeUrl || html !== undefined) return
    return window.desktopAPI?.onPreviewFailure?.((name) => {
      if (name === requestName) {
        pick(false)
        setFailedFrame(name)
      }
    })
  }, [mode, activeUrl, html, requestName])

  const [treeNodes, setTreeNodes] = useState<FileTreeNode[]>([])
  const [rootPath, setRootPath] = useState<string>('')
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({
    frontend: true,
    backend: true,
    'backend/src': true,
    src: true,
  })
  const [fromTask, setFromTask] = useState(false)
  const [selectedFile, setSelectedFile] = useState<string>('')
  const [fileContent, setFileContent] = useState<string>('')
  const [loadingTree, setLoadingTree] = useState(false)
  const [copied, setCopied] = useState(false)

  const action = useAction()
  const treeSeq = React.useRef(0),
    fileSeq = React.useRef(0),
    pageSeq = React.useRef(0)
  const entry =
    previewPaths.find((p) => /^index\.html?$/i.test(p)) ?? previewPaths.find((p) => /\.html?$/i.test(p))
  const [pagePath, setPagePath] = useState('')
  const [loadingPage, loadPage] = useState(false)
  const readLocal = async (path: string) => {
    const draft = taskFiles?.[path]
    if (!delivered && draft != null) return draft
    if (backendOnline) return onReadFile(path)
    if (draft != null) return draft
    throw Error('本地后端离线')
  }
  async function openPage(path: string) {
    const seq = ++pageSeq.current
    setUrlInput(path)
    setPagePath(path)
    say('')
    pick(false)
    setActiveUrl('')
    loadPage(true)
    try {
      const { html: page, missing } = await localPage(path, await readLocal(path), previewPaths, readLocal)
      if (seq !== pageSeq.current) return
      showHtml(page)
      setRequestName(`neko-${crypto.randomUUID()}`)
      if (missing.length) say(`未载入 ${missing.length} 个外部或未授权资源。需要构建的项目请连接开发服务。`)
    } catch {
      if (seq === pageSeq.current) {
        showHtml(undefined)
        say(`未找到 ${path}，请检查任务文件或输入开发服务地址。`)
      }
    } finally {
      if (seq === pageSeq.current) loadPage(false)
    }
  }
  const autoEntry = React.useRef('')
  const openPageEvent = useCommittedCallback(openPage)
  useEffect(() => {
    if (mode !== 'browser' || !entry || autoEntry.current || activeUrl || pagePath) return
    autoEntry.current = entry
    void openPageEvent(entry)
  }, [openPageEvent, mode, entry, activeUrl, pagePath])
  const [fileLoading, reading] = useState(false),
    [fileError, fileFail] = useState(''),
    [treeError, treeFail] = useState('')
  const [limit, more] = useState(800)
  const loadTree = useCallback(async () => {
    const request = ++treeSeq.current
    treeFail('')
    setLoadingTree(true)
    try {
      const res = await relayApi.getWorkspaceTree(backendOnline, taskId, selectedLaneId)
      if (request !== treeSeq.current) return
      setTreeNodes(res.tree)
      setRootPath(res.root)
    } catch (e) {
      if (request === treeSeq.current) treeFail(String(e))
    } finally {
      if (request === treeSeq.current) setLoadingTree(false)
    }
  }, [backendOnline, taskId, selectedLaneId])

  useEffect(() => {
    if (mode === 'files') {
      void loadTree()
    }
  }, [mode, loadTree])

  useEffect(() => {
    const refresh = () => {
      if (mode === 'files' && !selectedLaneId) void loadTree()
    }
    window.addEventListener('neko-git-change', refresh)
    return () => window.removeEventListener('neko-git-change', refresh)
  }, [mode, selectedLaneId, loadTree])
  const handleOpenFile = async (filePath: string, snapshot = false) => {
    setFromTask(snapshot)
    const seq = ++fileSeq.current
    setSelectedFile(filePath)
    setFileContent('')
    fileFail('')
    reading(true)
    setCopied(false)
    more(800)
    try {
      const value = snapshot && taskFiles ? taskFiles[filePath] : await onReadFile(filePath)
      if (seq === fileSeq.current) setFileContent(value)
    } catch (e) {
      if (seq === fileSeq.current) fileFail(String(e))
    } finally {
      if (seq === fileSeq.current) reading(false)
    }
  }
  const lines = React.useMemo(() => (fileContent ? fileContent.split(/\r?\n/) : []), [fileContent])
  const hasFile = !!focusPath && !!taskFiles && Object.hasOwn(taskFiles, focusPath)
  const handleOpenFileEvent = useCommittedCallback(handleOpenFile)
  useOnChange(
    [taskId],
    useCallback(() => {
      if (mode === 'files' && focusPath) void handleOpenFileEvent(focusPath, hasFile)
    }, [handleOpenFileEvent, focusPath, mode, hasFile])
  )
  const toggleDir = (dirPath: string) => {
    setExpandedDirs((prev) => ({ ...prev, [dirPath]: !prev[dirPath] }))
  }

  const renderTreeNode = (node: FileTreeNode, depth = 0): React.ReactNode => {
    const indent = depth * 12 + 8
    if (node.kind === 'dir') {
      const open = Boolean(expandedDirs[node.path])
      return (
        <React.Fragment key={node.path}>
          <button
            type="button"
            className="tree-row tree-dir"
            style={{ paddingLeft: indent }}
            onClick={() => toggleDir(node.path)}
          >
            {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            {open ? (
              <FolderOpen size={13} className="folder-icon" />
            ) : (
              <Folder size={13} className="folder-icon" />
            )}
            <span className="tree-name">{node.name}</span>
          </button>
          {open && node.children?.map((child) => renderTreeNode(child, depth + 1))}
        </React.Fragment>
      )
    }

    return (
      <button
        key={node.path}
        type="button"
        className={`tree-row tree-file ${!fromTask && selectedFile === node.path ? 'is-active' : ''}`}
        style={{ paddingLeft: indent + 14 }}
        onClick={() => handleOpenFile(node.path)}
        title={`${node.path} (${formatSize(node.size)})`}
      >
        {node.author ? (
          <span className={`author-dot dot-${node.author}`} />
        ) : (
          <FileText size={12} className="file-icon" />
        )}
        <span className="tree-name">{node.name}</span>
        <span className="tree-size">{formatSize(node.size)}</span>
      </button>
    )
  }

  if (mode === 'files') {
    const renderDiffCodeArea = () => (
      <div className="diff-code-area">
        {selectedFile ? (
          <div className="file-reader">
            <div className="diff-file-banner">
              <code>
                {fromTask && (delivered ? '交付快照 · ' : '候选文件 · ')}
                {selectedFile}
              </code>
              <div className="mini-row">
                <span className="hint-text">{lines.length} 行</span>
                <button
                  type="button"
                  className="btn-orca"
                  disabled={fileLoading || !!fileError || action.busy}
                  onClick={() =>
                    action.run(async () => {
                      const seq = fileSeq.current
                      await navigator.clipboard.writeText(fileContent)
                      if (fileSeq.current !== seq) return
                      setCopied(true)
                      setTimeout(() => setCopied(false), 1500)
                    })
                  }
                >
                  {copied ? <Check size={11} /> : <Copy size={11} />}
                  {copied ? '已复制' : '复制'}
                </button>
              </div>
            </div>
            <div className="code-lines-view" key={selectedFile} aria-busy={fileLoading}>
              {fileLoading && <NekoEmpty scene="loading" title="正在读取文件…" />}
              {fileError && (
                <NekoEmpty scene="error" title="文件读取失败" description={fileError}>
                  <button
                    type="button"
                    className="btn-orca"
                    onClick={() => void handleOpenFile(selectedFile)}
                  >
                    重试
                  </button>
                </NekoEmpty>
              )}
              {keyedRows(lines.slice(0, limit)).map(({ item: ln, rowKey }, idx) => (
                <div key={rowKey} className="code-ln-row">
                  <span className="ln-col">{idx + 1}</span>
                  <span className="ln-code">{ln}</span>
                </div>
              ))}
              {lines.length > limit && (
                <button type="button" className="btn-orca" onClick={() => more((n) => n + 800)}>
                  继续显示 · 余 {lines.length - limit} 行
                </button>
              )}
            </div>
          </div>
        ) : loadingTree ? (
          <NekoEmpty scene="loading" title="正在读取目录…" />
        ) : treeError ? (
          <NekoEmpty scene="error" title="目录读取失败">
            <button type="button" className="btn-orca" onClick={() => void loadTree()}>
              重试
            </button>
          </NekoEmpty>
        ) : (
          <NekoEmpty scene="files" title="选个文件看看" description="从左侧文件树点开任意文件即可预览源码。">
            <button
              type="button"
              className="btn-orca"
              disabled={!backendOnline}
              onClick={() =>
                void relayApi.openInLocalSystem(backendOnline, taskId, {
                  mode: 'explorer',
                  laneId: selectedLaneId,
                })
              }
            >
              <FolderOpen size={12} /> 打开目录
            </button>
          </NekoEmpty>
        )}
      </div>
    )
    return (
      <div className="pane-fill files-pane">
        {(action.error || treeError) && (
          <div role="alert" className="orca-alert">
            {action.error || treeError}
          </div>
        )}
        <div className="sub-toolbar">
          <div className="sub-toolbar-left">
            <select
              className="slim-select"
              value={selectedLaneId || ''}
              onChange={(e) => onSelectLane(e.target.value || null)}
            >
              <option value="">本地主目录</option>
              {lanes.map((l) => (
                <option key={l.id} value={l.id}>
                  赛道 {l.label} Worktree
                </option>
              ))}
            </select>
            {rootPath && <code className="mono-dim truncate-path">{rootPath}</code>}
          </div>

          <div className="sub-toolbar-right">
            <button
              type="button"
              className="btn-orca"
              disabled={action.busy}
              onClick={() =>
                action.run(() =>
                  relayApi.openInLocalSystem(backendOnline, taskId, {
                    relPath: selectedFile,
                    laneId: selectedLaneId,
                    mode: 'explorer',
                  })
                )
              }
              title="在 Windows 资源管理器中打开并高亮定位"
            >
              <FolderOpen size={12} /> 资源管理器定位
            </button>
            <button
              type="button"
              className="btn-orca"
              disabled={action.busy}
              onClick={() =>
                action.run(() =>
                  relayApi.openInLocalSystem(backendOnline, taskId, {
                    relPath: selectedFile,
                    laneId: selectedLaneId,
                    mode: 'terminal',
                  })
                )
              }
              title="在此目录打开 PowerShell 终端"
            >
              <TerminalSquare size={12} /> 终端
            </button>
            <button
              type="button"
              className="btn-orca"
              disabled={action.busy}
              onClick={() =>
                action.run(() =>
                  relayApi.openInLocalSystem(backendOnline, taskId, {
                    relPath: selectedFile,
                    laneId: selectedLaneId,
                    mode: 'editor',
                  })
                )
              }
              title="用本地代码编辑器打开"
            >
              <Code2 size={12} /> 编辑器
            </button>
            <button type="button" className="btn-orca" onClick={loadTree} title="刷新本地磁盘目录">
              <RefreshCw size={12} className={loadingTree ? 'spin' : ''} />
            </button>
          </div>
        </div>

        <div className="explorer-split">
          <aside className="explorer-sidebar">
            {taskFiles && (
              <>
                <p className="task-file-heading">{delivered ? '交付快照' : '候选文件 · 尚未写入'}</p>
                {Object.keys(taskFiles).map((path) => (
                  <button
                    key={path}
                    type="button"
                    className={`tree-row tree-file${fromTask && selectedFile === path ? ' is-active' : ''}`}
                    onClick={() => handleOpenFile(path, true)}
                  >
                    <Code2 size={13} />
                    <span className="tree-name">{path}</span>
                  </button>
                ))}
                <p className="task-file-heading">本地工作区</p>
              </>
            )}
            {treeNodes.length > 0 ? (
              treeNodes.map((n) => renderTreeNode(n, 0))
            ) : artifacts.length > 0 ? (
              artifacts.map((a) => (
                <button
                  key={a.path}
                  type="button"
                  className={`tree-row tree-file ${selectedFile === a.path ? 'is-active' : ''}`}
                  onClick={() => handleOpenFile(a.path)}
                >
                  <span className={`author-dot dot-${a.author}`} />
                  <span className="tree-name">{a.path}</span>
                </button>
              ))
            ) : (
              <div className="empty-hint">目录为空</div>
            )}
          </aside>

          {renderDiffCodeArea()}
        </div>
      </div>
    )
  }

  const renderIframeStage = () => (
    <div className="iframe-stage">
      {loadingPage ? (
        <p aria-live="polite" aria-atomic="true">
          正在载入 {pagePath}…
        </p>
      ) : disconnected ? (
        <NekoEmpty
          scene="offline"
          title="啊哦，预览连接失败"
          description="检查开发服务和端口，或换个地址再试。"
        >
          <button
            type="button"
            className="btn-orca"
            onClick={() => setRequestName(`neko-${crypto.randomUUID()}`)}
          >
            重新连接
          </button>
        </NekoEmpty>
      ) : !activeUrl && html === undefined ? (
        <NekoEmpty
          scene="offline"
          title="连接本地预览"
          description="输入本地开发服务地址，或点选常用端口快速连接："
        >
          {['3000', '4000', '5173', '8080'].map((p) => (
            <button
              key={p}
              type="button"
              className="btn-orca"
              style={{ height: 28 }}
              onClick={() => {
                ++pageSeq.current
                setPagePath('')
                const target = `http://localhost:${p}/`
                setUrlInput(target)
                showHtml(undefined)
                setActiveUrl(target)
                setRequestName(`neko-${crypto.randomUUID()}`)
              }}
            >
              :{p}
            </button>
          ))}
        </NekoEmpty>
      ) : (
        <iframe
          key={requestName}
          name={requestName}
          src={html === undefined ? activeUrl : undefined}
          sandbox={html === undefined ? 'allow-scripts allow-same-origin allow-forms' : 'allow-scripts'}
          srcDoc={html}
          title="Live Preview"
        />
      )}
      {picking && (
        <button
          type="button"
          className="pick-layer"
          title="单击加入对话草稿 · Esc 取消"
          onPointerMove={inspect}
          onPointerLeave={clearHover}
          onClick={async (e) => {
            const rect = e.currentTarget.getBoundingClientRect()
            pick(false)
            try {
              const result = await ensureValue(
                window.desktopAPI?.pickElement,
                '桌面取景器'
              )({
                name: requestName,
                x: e.detail === 0 ? rect.width / 2 : e.clientX - rect.left,
                y: e.detail === 0 ? rect.height / 2 : e.clientY - rect.top,
              })
              if (discuss) discuss(result.text, result.image)
              else {
                sendPick(taskId, result.text, result.image)
                showChat?.()
              }
              say('已加入对话草稿，检查后再发送')
            } catch (err) {
              say((err as Error).message)
            }
          }}
        >
          {highlight && (
            <span
              aria-hidden="true"
              className="pick-highlight"
              style={{
                ...highlight,
                position: 'absolute',
                pointerEvents: 'none',
                outline: '2px solid var(--teal)',
                outlineOffset: -2,
                background: 'rgba(110,231,204,.13)',
              }}
            />
          )}
        </button>
      )}
    </div>
  )
  return (
    <div className="pane-fill preview-pane">
      <div className="sub-toolbar">
        <form
          className="url-bar-form"
          onSubmit={(e) => {
            e.preventDefault()
            const value = urlInput.trim()
            ++pageSeq.current
            loadPage(false)
            pick(false)
            say('')
            if (/^https?:\/\//i.test(value)) {
              try {
                const url = new URL(value)
                if (
                  url.origin === location.origin ||
                  url.username ||
                  url.password ||
                  !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
                )
                  throw Error()
                showHtml(undefined)
                setPagePath('')
                setActiveUrl(url.href)
              } catch {
                say('请使用本机开发服务地址，不能预览工坊自身')
                return
              }
            } else if (/\.html?$/i.test(value)) {
              void openPage(value)
              return
            } else {
              say('输入本地网址或项目内 HTML 相对路径')
              return
            }
            setRequestName(`neko-${crypto.randomUUID()}`)
          }}
        >
          <Globe size={13} className="muted-icon" />
          <input
            type="text"
            className="url-input"
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            placeholder="本地网址或项目内 index.html"
          />
          <button type="submit" className="btn-orca">
            前往
          </button>
        </form>
        <div className="sub-toolbar-right">
          <button
            type="button"
            className="btn-orca"
            aria-pressed={picking}
            disabled={disconnected || (!activeUrl && html === undefined)}
            title="本地开发服或静态页面，点击元素带入对话草稿"
            onClick={() => {
              if (!window.desktopAPI?.pickElement) {
                say('请在 Neko 桌面端拾取')
                return
              }
              say('')
              pick(!picking)
            }}
          >
            {picking ? '取消拾取' : '◎ 拾取元素'}
          </button>
          <button
            type="button"
            className="btn-orca"
            onClick={() => {
              pick(false)
              if (pagePath) void openPage(pagePath)
              else setRequestName(`neko-${crypto.randomUUID()}`)
            }}
            title="刷新预览"
          >
            <RefreshCw size={12} />
          </button>
          <button
            type="button"
            className="btn-orca"
            onClick={() => {
              if (window.desktopAPI?.openExternal) {
                void window.desktopAPI.openExternal(activeUrl)
              } else {
                window.open(activeUrl, '_blank', 'noopener,noreferrer')
              }
            }}
            disabled={!activeUrl || html !== undefined}
            title="外部浏览器打开"
          >
            <ExternalLink size={12} />
          </button>
        </div>
      </div>
      {notice && <small className="pick-note">{notice}</small>}
      {renderIframeStage()}
    </div>
  )
}
