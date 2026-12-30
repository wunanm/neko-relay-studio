import { Component, lazy, type ReactNode, Suspense, useEffect, useState } from 'react'
import { rpc } from '../services/api'
import { appEvents } from '../services/appEvents'
import { keyedRows } from '../viewValues'
import './ChatCards.css'
import { useSyncExternalStore } from 'react'
import { family } from '../services/models'
import type { Usage } from '../types/relay'

export function useChatCards(online: boolean) {
  const [enabled, setEnabled] = useState(false)
  useEffect(() => {
    let latest = 0
    function refresh() {
      const version = ++latest
      if (!online) return setEnabled(false)
      rpc
        .call('extensions', { cache: 'no-store' })
        .then((list) => {
          if (version === latest)
            setEnabled(list.some((e) => e.id === 'openui' && e.enabled && e.grants.includes('chat.cards')))
        })
        .catch(() => {
          if (version === latest) setEnabled(false)
        })
    }
    refresh()
    const unsubscribe = appEvents.extensions.subscribe(refresh)
    window.addEventListener('focus', refresh)
    return () => {
      latest++
      unsubscribe()
      window.removeEventListener('focus', refresh)
    }
  }, [online])
  return online && enabled
}

export type Card = { type: 'single' | 'multi' | 'form' | 'review'; title: string; items: string[] }
export type Interaction = {
  navigation?: import('../services/cardTargets').CardNavigation
  card: Card
  onDraft: (value: string) => void
  review?: () => void
  busy: boolean
  saved?: string
  scope?: string
}

import { summaryNames } from '../../../packages/protocol/readOnlyCards.mts'
import { splitChat } from '../services/chatBlocks'
import { ChatText } from './ChatText'

const Summary = lazy(() => import('./OpenCard').then((mod) => ({ default: mod.OpenSummary })))
export function ReadOnlyCard({ card, fallback }: { card: unknown; fallback: ReactNode }) {
  return (
    <Boundary fallback={fallback}>
      <Suspense fallback={fallback}>
        <Summary card={card} fallback={fallback} />
      </Suspense>
    </Boundary>
  )
}
const OpenCard = lazy(() => import('./OpenCard'))
const DataCard = lazy(() => import('./DataCard'))
class Boundary extends Component<{ children: ReactNode; fallback: ReactNode }> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children
  }
}

// Never retain response content in the metrics registry.
type Metrics = {
  requests: number
  seen: number
  valid: number
  fallback: number
  elapsed: number
  first: number
  streamed: number
  input: number
  output: number
  cached: number
  metered: number
  cacheSamples: number
}
const modes: Record<string, string> = {
  auto: '自动',
  smart: '智能',
  off: '节能',
  rich: '增强',
  legacy: '旧版',
}
let totals = new Map<string, Metrics>()
const listeners = new Set<() => void>()
function subscribe(cb: () => void) {
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
  }
}
export function recordCard(
  model: string,
  text: string,
  ms: number,
  usage?: Usage,
  mode = 'legacy',
  first?: number
) {
  const parts = splitChat(text)
  const tagged = parts.some((p) => p.invalid || p.widget)
  const key = `${model === 'dsh' ? '大肥鱼' : family(model)} · ${modes[mode] ?? '旧版'}`
  const row = {
    ...(totals.get(key) ?? {
      requests: 0,
      seen: 0,
      valid: 0,
      fallback: 0,
      elapsed: 0,
      first: 0,
      streamed: 0,
      input: 0,
      output: 0,
      cacheSamples: 0,
      cached: 0,
      metered: 0,
    }),
  }
  row.requests++
  row.elapsed += ms
  if (tagged) {
    row.seen++
    row.fallback += parts.filter((p) => p.invalid).length
    if (!parts.some((p) => p.invalid)) row.valid++
    if (first !== undefined && first >= 0 && first <= ms) {
      row.first += first
      row.streamed++
    }
  }
  if (usage && [usage.input, usage.output].every((n) => Number.isSafeInteger(n) && n >= 0)) {
    row.input += usage.input
    row.output += usage.output
    row.metered++
    if (
      usage.cached !== undefined &&
      Number.isSafeInteger(usage.cached) &&
      usage.cached >= 0 &&
      usage.cached <= usage.input
    ) {
      row.cached += usage.cached
      row.cacheSamples++
    }
  }
  totals = new Map(totals).set(key, row)
  listeners.forEach((cb) => {
    cb()
  })
}
export function CardMetrics() {
  const rows = useSyncExternalStore(subscribe, () => totals)
  return (
    <details className="card-metrics">
      <summary>本次运行 · 卡片统计</summary>
      {!rows.size ? (
        <p>开启卡片后还没有收到完整回复。</p>
      ) : (
        <>
          <div style={{ overflowX: 'auto' }}>
            <table>
              <thead>
                <tr>
                  <th>家族与模式</th>
                  <th>回复</th>
                  <th>格式通过</th>
                  <th>降级块</th>
                  <th>首块</th>
                  <th>整轮</th>
                  <th>输入</th>
                  <th>输出</th>
                  <th>缓存</th>
                </tr>
              </thead>
              <tbody>
                {[...rows].map(([role, r]) => (
                  <tr key={role}>
                    <td>{role}</td>
                    <td>{r.requests}</td>
                    <td>{r.seen ? `${r.valid}/${r.seen}` : '—'}</td>
                    <td>{r.fallback}</td>
                    <td>{r.streamed ? `${Math.round(r.first / r.streamed)} ms` : '—'}</td>
                    <td>{Math.round(r.elapsed / r.requests)} ms</td>
                    <td>{r.metered ? r.input : '—'}</td>
                    <td>{r.metered ? r.output : '—'}</td>
                    <td>{r.cacheSamples ? r.cached : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p>
            格式按带标记的回复统计。首块为流式首张卡片呈现的平均时间，整轮计至完整回复。输入、输出与缓存为已返回的
            Token 合计，未报告记为 —。
          </p>
        </>
      )}
    </details>
  )
}

export function CardMessage({
  text,
  enabled,
  stream = false,
  scope,
  ...props
}: Omit<Interaction, 'card'> & { text: string; enabled: boolean; stream?: boolean; scope?: string }) {
  return (
    <>
      {keyedRows(splitChat(text, stream)).map(({ item: { text: summary, widget }, rowKey }, i) => {
        const fallback = (
          <div key={rowKey} style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
            {summary}
          </div>
        )
        if (!widget) return <ChatText key={rowKey} text={summary} />
        if (!enabled) return fallback
        const { kind, title, items } = widget
        if (summaryNames.some((name) => name === kind))
          return stream ? fallback : <ReadOnlyCard key={rowKey} card={widget} fallback={fallback} />
        const form = ['single', 'multi', 'form', 'review'].includes(kind)
        return (
          <Boundary key={rowKey} fallback={fallback}>
            <Suspense fallback={fallback}>
              {form ? (
                <OpenCard
                  {...props}
                  busy={stream || props.busy}
                  scope={scope && `${scope}:${i}`}
                  card={{ type: kind as Card['type'], title, items }}
                />
              ) : (
                <DataCard
                  navigation={props.navigation}
                  widget={widget}
                  busy={stream || props.busy}
                  onDraft={props.onDraft}
                />
              )}
            </Suspense>
          </Boundary>
        )
      })}
    </>
  )
}
export const streamingText = (text: string) =>
  splitChat(text, true)
    .map((p) => p.text)
    .join('')
