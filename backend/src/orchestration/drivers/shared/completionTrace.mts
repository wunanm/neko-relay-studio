import { createHash } from 'node:crypto'

const endings = new Set(['stop', 'tool_calls', 'length', 'content_filter'])
type Cause =
  | 'transport'
  | 'read_error'
  | 'http'
  | 'invalid_json'
  | 'provider_error'
  | 'missing_tools'
  | 'incomplete'
  | 'output_limit'
  | 'invalid_output'
  | 'filtered'

// One collector per request. Never persist response bodies, upstream error strings,
// arbitrary finish reasons, raw request identifiers or a reference to the response.
export class CompletionTrace {
  #wire?: 'transport' | 'json' | 'sse'
  #http?: number
  #requestSha256?: string
  #finish = 'absent'
  #usage: 'valid' | 'invalid' | 'missing' = 'missing'
  #cause?: Cause

  sending() {
    this.#wire = 'transport'
  }
  received(response: Response, stream: boolean) {
    this.#wire = stream ? 'sse' : 'json'
    this.#http = response.status
    this.identify(response.headers.get('x-request-id') || response.headers.get('x-dashscope-request-id'))
  }
  identify(id: unknown) {
    if (!this.#requestSha256 && typeof id === 'string' && id.length > 0 && id.length <= 512)
      this.#requestSha256 = createHash('sha256').update(id).digest('hex')
  }
  observe(reason: unknown, counts: unknown, valid: boolean) {
    if (reason != null && this.#finish !== 'length')
      this.#finish = typeof reason === 'string' && endings.has(reason) ? reason : 'other'
    if (valid) this.#usage = 'valid'
    else if (counts != null && this.#usage !== 'valid') this.#usage = 'invalid'
  }
  fail(cause: Cause) {
    this.#cause ??= cause
  }
  record() {
    if (!this.#wire) return
    return {
      wire: this.#wire,
      http: this.#http,
      finish: this.#finish,
      usage: this.#usage,
      cause: this.#cause,
      requestSha256: this.#requestSha256,
    }
  }
}
