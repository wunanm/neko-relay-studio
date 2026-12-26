import { useCallback } from 'react'
import { useOnChange } from '../useOnChange'
import { keyedRows } from '../viewValues'
import { useState } from 'react'
import { fetchJson } from '../services/api'

type Server = {
  name: string
  id: string
  connection?: string
  status: string
  grants: string[]
  manifest?: { hash: string }
  pin?: { hash: string }
  tools: { name: string; repeatedRead?: boolean; description?: string; schema: { required?: string[] } }[]
}
type Choice = {
  name: string
  id: string
  connection: string
  hash: string
  tool: string
  repeatedRead?: boolean
  description?: string
  required: string[]
}

export function useTaskMcp(enabled: boolean, workspace: string) {
  const [items, setItems] = useState<Choice[]>([])
  const [selected, select] = useState('')
  const [raw, setRaw] = useState('{}')
  const [revision, refresh] = useState(0)
  const [message, show] = useState('')
  useOnChange(
    [workspace, revision],
    useCallback(() => {
      select('')
      setRaw('{}')
      setItems([])
      if (!enabled) return
      let disposed = false
      show('正在读取授权…')
      fetchJson<{ servers: Server[] }>('/api/mcp', { method: 'POST', body: JSON.stringify({ op: 'list' }) })
        .then(({ servers }) => {
          if (disposed) return
          const choices = servers.flatMap((s) => {
            const connection = s.connection,
              hash = s.pin?.hash
            if (s.status !== 'online' || !connection || !hash || s.manifest?.hash !== hash) return []
            return s.tools
              .filter((t) => s.grants.includes(t.name))
              .map((t) => ({
                name: s.name,
                id: s.id,
                connection,
                hash,
                tool: t.name,
                repeatedRead: t.repeatedRead,
                description: t.description,
                required: Array.isArray(t.schema.required)
                  ? t.schema.required.filter((k) => typeof k === 'string')
                  : [],
              }))
          })
          setItems(choices)
          show(choices.length ? '' : '暂无已授权工具，可在扩展中心连接并授权。')
        })
        .catch(() => {
          if (!disposed) show('读取授权失败，请刷新。')
        })
      return () => {
        disposed = true
      }
    }, [enabled])
  )
  const choice = enabled && selected ? items[Number(selected)] : undefined
  let value:
      | {
          id: string
          connection: string
          hash: string
          tool: string
          args: Record<string, unknown>
          queries?: Record<string, unknown>[]
        }
      | undefined,
    problem = ''
  if (choice) {
    const { id, connection, hash, tool, required } = choice
    try {
      const args = JSON.parse(raw)
      if (choice.repeatedRead && Array.isArray(args)) {
        if (
          !args.length ||
          args.length > 8 ||
          args.some(
            (a) =>
              !a ||
              typeof a !== 'object' ||
              Array.isArray(a) ||
              !required.every((k) => Object.hasOwn(a, k)) ||
              new TextEncoder().encode(JSON.stringify(a)).length > 2048
          )
        )
          throw Error()
        value = { id, connection, hash, tool, args: args[0], queries: args }
      } else if (
        !args ||
        typeof args !== 'object' ||
        Array.isArray(args) ||
        new TextEncoder().encode(JSON.stringify(args)).length > 2048
      )
        throw Error()
      else if (!required.every((k) => Object.hasOwn(args, k))) problem = '请填写必填参数'
      else value = { id, connection, hash, tool, args }
    } catch {
      problem = '请输入 2 KiB 以内的 JSON 对象'
    }
  }
  return {
    value,
    problem,
    panel: enabled && (
      <details className="core-smart-scope core-task-mcp">
        <summary>大肥鱼 · 本机 MCP {choice ? `· ${choice.tool}` : '（可选）'}</summary>
        <label>
          已授权的工具
          <select
            className="orca-input"
            value={selected}
            onChange={(e) => {
              select(e.target.value)
              setRaw('{}')
            }}
          >
            <option value="">本任务不使用 MCP</option>
            {keyedRows(items, (item) => [item.id, item.tool]).map(({ item: t, rowKey }, i) => (
              <option key={rowKey} value={i}>
                {t.name} · {t.tool}
              </option>
            ))}
          </select>
        </label>
        <button type="button" className="btn-orca" onClick={() => refresh((n) => n + 1)}>
          刷新授权
        </button>
        {message && (
          <small aria-live="polite" aria-atomic="true">
            {message}
          </small>
        )}
        {choice && (
          <>
            <small>
              {choice.description} {choice.required.length > 0 && `必填项 ${choice.required.join('、')}`}
            </small>
            <label>
              {choice.repeatedRead ? '只读查询（JSON 对象数组，1–8 项，有效期 15 分钟）' : '固定参数（JSON）'}
              <textarea
                spellCheck={false}
                rows={2}
                className="orca-input"
                value={raw}
                onChange={(e) => setRaw(e.target.value)}
              />
            </label>
            <small>
              授权后每组参数仅执行一次。参数会保存在任务里，结果会发送给模型。不要填写密钥或敏感信息。
            </small>
            {problem && <small role="alert">{problem}</small>}
          </>
        )}
      </details>
    ),
  }
}
