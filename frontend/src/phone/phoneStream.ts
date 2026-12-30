import { phoneApprovalWaitMs, phoneFrame } from '../../../packages/protocol/phone.mts'
import type { Payload, RoomFrame } from './types.ts'

type Fetcher = (url: string, request: RequestInit) => Promise<Response>
type Listeners = {
  onFrame: (frame: RoomFrame) => void
  onSync: () => void
  expired: (message: string) => void
  interrupted: () => void
  ready: () => void
}
// A fetch reader is required because EventSource cannot send the tab-bound proof.
// Advance the cursor only after the relevant channel has applied the complete frame.
export function eventParser(emit: (event: string, id: string, data: unknown) => void) {
  let pending = ''
  return (fragment: string) => {
    pending += fragment
    let end = pending.search(/\r?\n\r?\n/)
    while (end !== -1) {
      const lines = pending.slice(0, end).split(/\r?\n/)
      pending = pending.slice(end + (pending[end] === '\r' ? 4 : 2))
      let id = '',
        event = 'message'
      const data = []
      for (const line of lines) {
        const separator = line.indexOf(':')
        if (separator < 1) continue
        const field = line.slice(0, separator)
        const value = line.slice(separator + 1).replace(/^ /, '')
        if (field === 'event') event = value
        else if (field === 'id') id = value
        else if (field === 'data') data.push(value)
      }
      if (data.length) emit(event, id, JSON.parse(data.join('\n')))
      end = pending.search(/\r?\n\r?\n/)
    }
  }
}

// A revoked or disconnected session must not be changed by a late JSON body,
// even if the transport had already delivered its response headers.
export function phoneRequests(fetcher: Fetcher = fetch) {
  const pending = new Set<AbortController>()
  function reset() {
    for (const controller of pending) controller.abort()
    pending.clear()
  }
  async function send<T extends object>(url: string, body: Payload, proof: string | null) {
    const controller = new AbortController()
    pending.add(controller)
    const timer = setTimeout(() => controller.abort(), url === '/approve' ? phoneApprovalWaitMs : 15000)
    try {
      const response = await fetcher(url, {
        cache: 'no-store',
        redirect: 'error',
        credentials: 'same-origin',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Neko-Device': proof || '' },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
      const result = (await response.json()) as T & { error?: string }
      controller.signal.throwIfAborted()
      return { result, status: response.status, ok: response.ok }
    } finally {
      clearTimeout(timer)
      pending.delete(controller)
    }
  }
  return { reset, send }
}

export function phoneEvents(
  { onFrame, onSync, expired, interrupted, ready }: Listeners,
  fetcher: Fetcher = fetch
) {
  let selected: string | undefined,
    cursor = '',
    current: AbortController | undefined
  function pause() {
    current?.abort()
    current = undefined
  }
  function reset() {
    pause()
    selected = undefined
    cursor = ''
  }
  async function watch(proof: string, channelId?: string) {
    if (current && channelId === selected) return
    pause()
    if (selected !== channelId) cursor = ''
    selected = channelId
    const controller = new AbortController()
    current = controller
    let watchdog: ReturnType<typeof setTimeout> | undefined
    const pulse = () => {
      clearTimeout(watchdog)
      watchdog = setTimeout(() => controller.abort(), 42000)
    }
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    try {
      pulse()
      const response = await fetcher('/events', {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          'X-Neko-Device': proof,
          ...(cursor && { 'Last-Event-ID': cursor }),
        },
        body: JSON.stringify({ channelId }),
        signal: controller.signal,
      })
      if (current !== controller) return
      if (response.status === 401) {
        expired('访问已撤销或到期，请重新配对')
        return
      }
      if (
        !response.ok ||
        !response.body ||
        !response.headers.get('Content-Type')?.startsWith('text/event-stream')
      )
        throw Error()
      reader = response.body.getReader()
      const decoder = new TextDecoder()
      const parse = eventParser((event, id, data) => {
        if (current !== controller) return
        if (event === 'sync') onSync()
        else if (event === 'message' && channelId) {
          onFrame(phoneFrame.parse(data))
          if (id) cursor = id
        }
        ready()
      })
      while (current === controller) {
        const { done, value } = await reader.read()
        if (current !== controller) return
        if (done) break
        pulse()
        try {
          parse(decoder.decode(value, { stream: true }))
        } catch {
          // A missing chunk cannot be repaired by replaying the same offset.
          cursor = ''
          throw Error()
        }
      }
    } catch {
      // A navigation abort is intentional. Only a live subscription may reconnect.
    } finally {
      clearTimeout(watchdog)
      reader?.releaseLock()
      controller.abort()
      if (current === controller) {
        current = undefined
        interrupted()
      }
    }
  }
  return { watch, pause, reset }
}
