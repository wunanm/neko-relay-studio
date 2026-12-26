import { required } from '../required.mjs'
import type { SqlStore } from '../contracts.mjs'
import { existsSync } from 'node:fs'
import { Worker } from 'node:worker_threads'
import { createHash } from 'node:crypto'
import path from 'node:path'

type Note = { id: string; text: string; at?: string }
type Vectors = Float32Array[] | null
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const project = (root: string) =>
  digest(process.platform === 'win32' ? path.resolve(root).toLowerCase() : path.resolve(root))
const fingerprint = (n: Note) => digest(['bge-zh-75c43b0', n.id, n.at, n.text])

// One isolated CPU worker per active desktop. Reuse its session during editing,
// release it when idle, and serialize jobs so they never race ONNX inference.
function encoder() {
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

export function installSemanticMemory(db: SqlStore, model = encoder()) {
  db.exec(`CREATE TABLE IF NOT EXISTS core_vectors(
    project TEXT NOT NULL, note TEXT NOT NULL, vector BLOB NOT NULL, PRIMARY KEY(project,note))`)
  const list = db.prepare('SELECT note,vector FROM core_vectors WHERE project=?')
  const put = db.prepare('INSERT OR REPLACE INTO core_vectors VALUES(?,?,?)')
  const remove = db.prepare('DELETE FROM core_vectors WHERE project=? AND note=?')
  let closed = false,
    epoch = 0
  function prune(root: string, notes: Note[]) {
    const key = project(root)
    const keep = new Set(notes.map(fingerprint))
    for (const row of list.all(key)) if (!keep.has(String(row.note))) remove.run(key, row.note)
  }
  return {
    prune,
    clear() {
      epoch++
      db.exec('DELETE FROM core_vectors')
    },
    close() {
      closed = true
      return model.close()
    },
    async search(root: string, book: { notes: Note[] }, query: string, valid: () => unknown) {
      const key = project(root),
        stamp = epoch
      const cached = new Map()
      for (const row of list.all(key)) {
        if (!(row.vector instanceof Uint8Array) || row.vector.byteLength !== 2048) continue
        const vector = new Float32Array(Uint8Array.from(row.vector).buffer)
        if (Math.abs(Math.hypot(...vector) - 1) < 0.001) cached.set(row.note, vector)
      }
      const missing = book.notes.filter((n: Note) => !cached.has(fingerprint(n)))
      // Keep the plain query as the inclusion gate. When several notes match,
      // a second encoding adds task context to distinguish close neighbours.
      const current = () => !closed && epoch === stamp
      const stale = { status: 'stale', matches: [] }
      const unavailable = { status: 'unavailable', matches: [] }
      for (let offset = 0; offset < missing.length; offset += 8) {
        const batch = missing.slice(offset, offset + 8)
        const vectors = await model.encode(batch.map((n) => n.text))
        if (!vectors) return unavailable
        if (!current() || !(await valid()) || !current()) return stale
        db.exec('BEGIN IMMEDIATE')
        try {
          batch.forEach((note: Note, i) => {
            const vector = vectors[i],
              id = fingerprint(note)
            put.run(key, id, new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength))
            cached.set(id, vector)
          })
          db.exec('COMMIT')
        } catch (error) {
          db.exec('ROLLBACK')
          throw error
        }
      }
      const encoded = await model.encode([query, `查询相关项目约定：${query}`])
      if (!encoded) return unavailable
      if (!current() || !(await valid()) || !current()) return stale
      prune(root, book.notes)
      const matches = book.notes
        .map((n) => {
          const v = cached.get(fingerprint(n))
          const cosine = encoded[0].reduce((s: number, x: number, i: number) => s + x * v[i], 0)
          const contextual = required(encoded.at(-1), 'context vector').reduce(
            (s: number, x: number, i: number) => s + x * v[i],
            0
          )
          return {
            id: n.id,
            similarity: Math.min(1, +cosine.toFixed(4)),
            relevance: +((cosine + contextual) / 2).toFixed(4),
          }
        })
        .sort((a, b) => b.similarity - a.similarity)
      return {
        status: 'ready',
        indexed: cached.size,
        reused: cached.size - missing.length,
        matches: matches
          .filter((m) => m.similarity >= 0.55 && m.similarity >= matches[0].similarity - 0.06)
          .sort((a, b) => b.relevance - a.relevance)
          .slice(0, 2),
      }
    },
  }
}
