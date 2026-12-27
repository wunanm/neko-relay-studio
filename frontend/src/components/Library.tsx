import { keyedRows } from '../viewValues'
import { ask } from './interaction'
import { useState, useRef, useEffect, useCallback } from 'react'
import { Paperclip, FolderOpen, LibraryBig, X } from 'lucide-react'
import { parseRequest, parseResponse } from '../../../packages/protocol/index.mts'
import { relayApi, rpc } from '../services/api'

type Row = {
  id: string
  name: string
  size: number
  entries: number
  chars: number
  notes: string[]
  pics: string[][]
  scope: string
  models: string[]
  uses: { model: string; bytes: number; images: number; usage?: { input: number; output: number } }[]
}
const url = `${relayApi.apiBase}/api/library`
const size = (n: number) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KiB`)
export function useLibrary(workspace: string, taskId?: string) {
  const key = JSON.stringify([workspace.trim(), taskId])
  const [state, set] = useState<{ key: string; selected: Row[]; busy: boolean }>({
    key,
    selected: [],
    busy: false,
  })
  const selected = key === state.key ? state.selected : []
  const change = useCallback(
    (fn: (rows: Row[]) => Row[], busy?: boolean) =>
      set((old) => ({
        key,
        selected: fn(old.key === key ? old.selected : []),
        busy: busy ?? (old.key === key && old.busy),
      })),
    [key]
  )
  return {
    workspace: workspace.trim(),
    taskId,
    key,
    selected,
    change,
    busy: key === state.key && state.busy,
    ids: selected.map((r) => r.id),
    sent: () => change((rows) => rows.filter((r) => r.scope === 'session')),
  }
}
export type Selection = ReturnType<typeof useLibrary>
export function Library({
  lib,
  attach,
  disabled,
}: {
  lib: Selection
  attach: React.MutableRefObject<((files: File[]) => void) | null>
  disabled?: boolean
}) {
  const { workspace, taskId, selected, change, busy } = lib
  const file = useRef<HTMLInputElement>(null),
    dir = useRef<HTMLInputElement | null>(null),
    request = useRef<XMLHttpRequest | null>(null)
  const [rows, list] = useState<Row[]>([]),
    [error, fail] = useState(''),
    [progress, status] = useState('')
  const [preview, show] = useState<{ id: string; names: string[]; text: string }>()
  const [opts, options] = useState({
    ocr: false,
    visual: false,
    speech: true,
    scene: false,
    page: 1,
    start: 0,
    duration: 120,
    interval: 10,
  })
  const [acl, editAcl] = useState('')
  const [filter, search] = useState('')
  const api = useCallback(
    () => rpc.call('library', { body: { op: 'list', workspace, taskId } }),
    [workspace, taskId]
  )
  const remove = (id: string) => change((a) => a.filter((r) => r.id !== id))
  function replace(row: Row) {
    list((a) => [row, ...a.filter((r) => r.id !== row.id)])
    change((a) => a.map((r) => (r.id === row.id ? row : r)).filter((r) => r.scope !== 'local'))
  }
  async function action(row: Row, op: 'update' | 'inspect' | 'delete', fields: object = {}) {
    fail('')
    try {
      const body = { workspace, taskId, id: row.id, scope: row.scope, models: row.models, ...fields }
      if (op === 'inspect') {
        editAcl(row.models.join(','))
        show({ ...(await rpc.call('libraryInspect', { body: { ...body, op } })), id: row.id })
      }
      if (op === 'delete') {
        await rpc.call('libraryDelete', { body: { ...body, op } })
        remove(row.id)
        list((a) => a.filter((r) => r.id !== row.id))
        show(undefined)
      }
      if (op === 'update') replace(await rpc.call('libraryUpdate', { body: { ...body, op } }))
    } catch (e) {
      fail(String(e))
    }
  }
  useEffect(() => {
    let live = true
    if (taskId)
      void api()
        .then((a: Row[]) => {
          if (live) {
            list(a)
            change((old) => [
              ...old,
              ...a.filter((r) => r.scope === 'session' && !old.some((o) => o.id === r.id)),
            ])
          }
        })
        .catch(() => {})
    return () => {
      live = false
      request.current?.abort()
    }
  }, [api, taskId, change])
  async function upload(files: File[], folder = false) {
    if (disabled || busy || request.current || !files.length) return
    if (!workspace) return fail('请先选择项目目录')
    if (files.length > (folder ? 5000 : 100 - selected.length))
      return fail('每轮最多 100 份资料，目录最多 5000 项')
    fail('')
    change((a) => a, true)
    try {
      const blobs = folder
        ? [new Blob([`${JSON.stringify(files.map((f) => [f.webkitRelativePath, f.size]))}\n`, ...files])]
        : files
      for (const [i, blob] of blobs.entries()) {
        const name = folder ? files[0].webkitRelativePath.split('/')[0] : files[i].name
        if (blob.size > 500 * 1024 ** 2) throw Error(`${name} 超过 500 MiB`)
        const row = await new Promise<Row>((resolve, reject) => {
          request.current = new XMLHttpRequest()
          const x = request.current
          x.open(
            'POST',
            `${url}?options=${encodeURIComponent(JSON.stringify(parseRequest('libraryUpload', { workspace, name, folder, ...opts })))}`
          )
          x.setRequestHeader('Content-Type', 'application/octet-stream')
          x.responseType = 'json'
          const label = `${i + 1}/${blobs.length} ${name} `
          status(`${label}上传中`)
          x.upload.onprogress = (e) =>
            status(
              label + (e.loaded === e.total ? '本地解析中' : `${Math.round((100 * e.loaded) / e.total)}%`)
            )
          x.onload = () => {
            if (x.status !== 201) return reject(Error(`${name} · ${x.response?.error || x.status}`))
            try {
              resolve(parseResponse('libraryUpload', x.response))
            } catch (error) {
              reject(error)
            }
          }
          x.onerror = x.onabort = () => reject(Error('上传已中断'))
          x.send(blob)
        })
        list((a) => [row, ...a])
        change((a) => [...a, row])
      }
    } catch (e) {
      fail(String(e))
    } finally {
      request.current = null
      status('')
      change((a) => a, false)
    }
  }
  attach.current = (files) => void upload(files)
  return (
    <div className="library">
      <input
        type="file"
        hidden
        multiple
        ref={file}
        onChange={(e) => {
          void upload(Array.from(e.target.files || []))
          e.target.value = ''
        }}
      />
      <input
        type="file"
        hidden
        multiple
        ref={(el) => {
          dir.current = el
          el?.setAttribute('webkitdirectory', '')
        }}
        onChange={(e) => {
          void upload(Array.from(e.target.files || []), true)
          e.target.value = ''
        }}
      />
      <div className="lib-bar">
        <button type="button" disabled={busy || disabled} onClick={() => file.current?.click()}>
          <Paperclip size={13} />
          附件
        </button>
        <button
          type="button"
          disabled={busy || disabled}
          onClick={() => dir.current?.click()}
          title="导入只读源码快照"
        >
          <FolderOpen size={14} />
          目录
        </button>
        {progress && (
          <button type="button" onClick={() => request.current?.abort()}>
            {progress} ×
          </button>
        )}
        {selected.map((r) => (
          <button
            className="lib-chip"
            disabled={disabled}
            type="button"
            key={r.id}
            title={[r.name, `${r.chars} 字`, `${r.pics.length} 图`, ...r.notes].join('\n')}
            onClick={() => remove(r.id)}
          >
            <span>{r.name}</span>
            <X size={12} />
          </button>
        ))}
      </div>
      <details
        onToggle={(e) => {
          if (e.currentTarget.open)
            void api()
              .then(list)
              .catch((e) => fail(String(e)))
        }}
      >
        <summary>
          <LibraryBig size={13} /> 项目资料库 · 解析设置
        </summary>
        <div className="lib-panel">
          <div>
            可拖入文档、源码包和音视频。单份 500 MiB，图片 50 MiB，每轮最多 20 幅画面。百炼与 Kimi
            转换后合计不超过 32
            MiB。本机保留索引与转换图，勾选后随消息发送，会话资料自动勾选。传统接力会把摘录写入任务记录。
          </div>
          <div className="lib-bar">
            {(['ocr', 'visual', 'speech', 'scene'] as const).map((k, i) => (
              <label key={k}>
                <input
                  type="checkbox"
                  checked={opts[k]}
                  onChange={(e) => options({ ...opts, [k]: e.target.checked })}
                />
                {['识别文字', 'PDF 页图', '语音转录', '检测转场'][i]}
              </label>
            ))}
            {(['page', 'start', 'duration', 'interval'] as const).map((k, i) => (
              <label key={k}>
                {['起始页', '起始秒', '时长秒', '帧间隔秒'][i]}
                <input
                  type="number"
                  min={i === 1 ? 0 : 1}
                  value={opts[k]}
                  onChange={(e) => options({ ...opts, [k]: +e.target.value })}
                />
              </label>
            ))}
          </div>
          <input placeholder="搜索已导入的资料" value={filter} onChange={(e) => search(e.target.value)} />
          {rows
            .filter((r) => r.name.toLowerCase().includes(filter.toLowerCase()))
            .map((r) => (
              <div key={r.id} className="lib-entry">
                <div className="lib-bar">
                  <label>
                    <input
                      type="checkbox"
                      disabled={disabled || r.scope === 'local'}
                      checked={lib.ids.includes(r.id)}
                      onChange={(e) => (e.target.checked ? change((a) => [...a, r]) : remove(r.id))}
                    />
                    {r.name}
                  </label>
                  <select
                    disabled={disabled}
                    value={r.scope}
                    onChange={(e) => void action(r, 'update', { scope: e.target.value })}
                  >
                    <option value="once">本轮</option>
                    {taskId && <option value="session">会话</option>}
                    <option value="project">项目</option>
                    <option value="local">仅本机</option>
                  </select>
                  <button
                    type="button"
                    onClick={() => (preview?.id === r.id ? show(undefined) : void action(r, 'inspect'))}
                  >
                    详情
                  </button>
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={async () => {
                      if (await ask('删除本机资料副本和索引？原件及既有消息保留。')) void action(r, 'delete')
                    }}
                  >
                    删除
                  </button>
                </div>
                {size(r.size)} · {r.entries} 段 · {r.chars} 字 · {r.pics.length} 图 {r.notes.join(' · ')}
                {preview?.id === r.id && (
                  <div>
                    <label>
                      允许的模型 ID（逗号分隔，空白允许全部）
                      <input disabled={disabled} value={acl} onChange={(e) => editAcl(e.target.value)} />
                    </label>
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() =>
                        void action(r, 'update', { models: acl.split(/[，,\s]+/).filter(Boolean) })
                      }
                    >
                      保存权限
                    </button>
                    <span>当前 {r.models.join(', ') || '全部'}</span>
                    {!!preview.names.length && (
                      <select onChange={(e) => void action(r, 'inspect', { entry: +e.target.value })}>
                        {keyedRows(preview.names).map(({ item: n, rowKey }, i) => (
                          <option key={rowKey} value={i}>
                            {n}
                          </option>
                        ))}
                      </select>
                    )}
                    <pre>{preview.text}</pre>
                    {keyedRows(r.uses).map(({ item: u, rowKey }) => (
                      <div key={rowKey}>
                        {u.model} · 引用 {size(u.bytes)} / {u.images} 图 · 整轮输入 {u.usage?.input ?? '未知'}{' '}
                        / 输出 {u.usage?.output ?? '未知'} tokens
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
        </div>
      </details>
      {error && <small role="alert">{error}</small>}
    </div>
  )
}
