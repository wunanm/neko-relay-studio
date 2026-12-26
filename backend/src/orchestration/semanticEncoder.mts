import { existsSync } from 'node:fs'
import { Worker } from 'node:worker_threads'
import path from 'node:path'
type Vectors = Float32Array[] | null
// One isolated CPU worker per active desktop. Reuse its session during editing,
// release it when idle, and serialize jobs so they never race ONNX inference.
export function encoder() {
  let worker: Worker | undefined,
    idle: NodeJS.Timeout,
    active: ((result: Vectors) => void) | undefined,
    closed = false
  let stopping = Promise.resolve()
  function stop() {
    clearTimeout(idle)
    const old = worker
    worker = undefined
    if (old)
      stopping = old.terminate().then(
        () => {},
        () => {}
      )
    active?.(null)
  }
  async function run(texts: string[]) {
    await stopping
    if (closed) return Promise.resolve(null)
    clearTimeout(idle)
    if (!worker) {
      const folder = process.env.NEKO_EMBEDDING_DIR
      if (folder && !existsSync(path.join(folder, 'model_quantized.onnx'))) return null
      worker = new Worker(new URL('./semanticWorker.mjs', import.meta.url), {
        workerData: { folder },
        env: {},
        execArgv: [],
      })
      const current = worker
      current.on('error', () => {
        if (current === worker) stop()
      })
      current.on('exit', () => {
        if (current === worker) stop()
      })
      current.on('message', (vectors) => {
        if (current === worker) active?.(vectors)
      })
    }
    const current = worker
    return new Promise<Vectors>((resolve) => {
      const timer = setTimeout(stop, 30000)
      active = (result) => {
        clearTimeout(timer)
        active = undefined
        if (worker) idle = setTimeout(stop, 90000).unref()
        resolve(result)
      }
      current.postMessage(texts)
    })
  }
  let queue = Promise.resolve(),
    pending = 0
  return {
    encode(texts: string[]) {
      if (pending >= 4) return Promise.resolve(null)
      pending++
      const job = queue
        .then(() => run(texts))
        .catch(() => {
          stop()
          return null
        })
      queue = job.then(() => {
        pending--
      })
      return job
    },
    close() {
      closed = true
      stop()
      return stopping
    },
  }
}
