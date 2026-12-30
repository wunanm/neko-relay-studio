import { randomUUID } from 'node:crypto'
import { normalizeRelativePath } from './handoffBuilder.mts'
import { streamFormat } from './orchestration/drivers/legacyModels.mts'

const roles: Record<string, string> = {
  plan: '拆解',
  consult: '实现建议',
  advise: '成员建议',
  challenge: '交叉评议',
  resolve: '方案决议',
  build: '实现',
  review: '审查',
  delivery: '赛道交付',
  chat: '单聊',
}

// The model cannot choose routing fields, paths outside the workspace, or the event name.

export function openStream({
  emit,
  taskId,
  laneId,
  model,
  phase,
  signal,
  streamId = randomUUID(),
}: {
  emit: (data: object) => void
  taskId: string
  laneId?: string
  model: string
  phase: string
  signal?: AbortSignal
  streamId?: string
}) {
  const meta = { streamId, taskId, laneId, actor: roles[phase], model, phase }
  let seq = 0,
    closed = false,
    size = 0,
    summary = 0,
    cards = 0
  const send = (type: string, data = {}) => {
    if (!closed && (!signal?.aborted || type === 'stream_end')) emit?.({ ...meta, seq: ++seq, type, ...data })
  }
  send('stream_start')
  function delta(event: {
    type?: string
    path?: string
    textDelta?: string
    summaryDelta?: string
    action?: string
    additions?: number
    deletions?: number
  }) {
    if (!event || closed || signal?.aborted) return
    const { type, textDelta, summaryDelta, action, additions, deletions } = event
    function handleReasoningDelta(summaryDelta: string) {
      const text = summaryDelta.slice(0, 2000 - summary)
      summary += text.length
      if (text) send('reasoning_delta', { summaryDelta: text })
    }
    function handleMessageDelta(textDelta: string) {
      const text = textDelta.slice(0, (phase === 'chat' ? 32000 : 64000) - size)
      if (text) {
        size += text.length
        send('message_delta', { textDelta: text })
      }
    }
    if (type === 'message_delta' && typeof textDelta === 'string') {
      handleMessageDelta(textDelta)
    } else if (type === 'reasoning_delta' && typeof summaryDelta === 'string') {
      handleReasoningDelta(summaryDelta)
    } else if (
      type === 'artifact_touch' &&
      cards < 64 &&
      action &&
      ['command', 'create', 'edit'].includes(action)
    ) {
      let path: string
      try {
        function resolveActionCommandNormalizeRelativePath() {
          return action === 'command' ? '终端命令' : normalizeRelativePath(event.path ?? '')
        }
        path = resolveActionCommandNormalizeRelativePath()
      } catch {
        return
      }
      if (path.length > 512) return
      cards++
      const counts: Record<string, number> = {}
      for (const [k, v] of Object.entries({ additions, deletions }))
        if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) counts[k] = v
      send(type, { path, action, ...counts })
    }
  }
  return {
    delta,
    finish(text: string) {
      if (!size && text) delta({ type: 'message_delta', textDelta: text })
      send('stream_end', { status: 'completed' })
      closed = true
    },
    fail() {
      send('stream_end', { status: signal?.aborted ? 'cancelled' : 'failed' })
      closed = true
    },
  }
}

// JSONL may split anywhere. Drop oversized records, never parse their suffix as a new event.
export function jsonLines<Event extends object = RawEvent>(accept: (event: Event) => void) {
  let buffer = '',
    skip = false
  return (chunk: string) => {
    const lines = chunk.split('\n')
    for (let i = 0; i < lines.length; i++) {
      if (!skip) buffer += lines[i]
      if (buffer.length > 2_000_000) {
        skip = true
        buffer = ''
      }
      if (i === lines.length - 1) break
      if (!skip && buffer.trim()) {
        let event: Event | undefined
        try {
          event = JSON.parse(buffer)
        } catch {}
        if (event && typeof event === 'object') accept(event)
      }
      buffer = ''
      skip = false
    }
  }
}

type RawEvent = {
  stage?: string
  item?: { type?: string; text?: string; changes?: { kind: string; path: string }[] }
  type?: string
  delta?: string | { text?: string }
  event?: string
  step_update?: { step_type?: string; text_delta?: unknown }
  textDelta?: unknown
  text?: string
  message?: { role?: string; content?: unknown }
}
export function outputEvents(provider: string, emit?: (event: object) => void) {
  let sent = false
  const text = (value: unknown) => {
    if (typeof value === 'string' && value) {
      sent = true
      emit?.({ type: 'message_delta', textDelta: value })
    }
  }
  return (e: RawEvent) => {
    if (!emit) return
    const item = e.item
    function applyProviderCodex() {
      if (e.type === 'response.output_text.delta') text(e.delta)
      if (e.type === 'item.completed' && item?.type === 'agent_message' && !sent) text(item.text)
      if (e.type === 'item.started' && item?.type === 'command_execution')
        emit?.({ type: 'artifact_touch', action: 'command' })
      if (e.type === 'item.completed' && item?.type === 'file_change' && Array.isArray(item.changes))
        for (const c of item.changes)
          if (c && ['add', 'update'].includes(c.kind))
            emit?.({ type: 'artifact_touch', action: c.kind === 'add' ? 'create' : 'edit', path: c.path })
    }
    function applyProviderNeko() {
      if (e.event === 'step_update' && e.step_update?.step_type === 'agent_response')
        text(e.step_update.text_delta)
      if (e.event === 'message_delta' || e.event === 'text_delta')
        text(e.textDelta ?? (typeof e.delta === 'string' ? e.delta : e.delta?.text) ?? e.text)
      if (e.event === 'assistant' && e.message?.role !== 'user') {
        const content = e.message?.content
        if (Array.isArray(content)) {
          for (const part of content) if (part?.type === 'text') text(part.text)
        } else text(content)
      }
    }
    const format = streamFormat(provider)
    if (format === 'responses') {
      applyProviderCodex()
    } else if (format === 'messages') {
      applyProviderNeko()
    } else if (
      format === 'delta' &&
      ['text', 'text_delta', 'message_delta', 'text-delta'].includes(e.type ?? '')
    ) {
      text(e.text ?? (typeof e.delta === 'string' ? e.delta : e.delta?.text))
    }
  }
}
