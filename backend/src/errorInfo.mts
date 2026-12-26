// Normalize values thrown by Node, subprocesses and the local HTTP service.
// Callers still rethrow the original value and retain its vendor-specific metadata.
interface Failure extends Error {
  code?: string | number
  status?: number
  remoteStatus?: number
  killed?: boolean
  submitted?: boolean
  rpcCode?: number
  errors?: import('esbuild').Message[]
  hint?: string
  environment?: unknown
  stdout?: Buffer
  stderr?: Buffer
  cause?: { code?: string }
}

export function errorInfo(value: unknown): Failure {
  if (value instanceof Error) return value as Failure
  if (value && typeof value === 'object') return Object.assign(new Error(), value) as Failure
  return new Error(String(value)) as Failure
}
