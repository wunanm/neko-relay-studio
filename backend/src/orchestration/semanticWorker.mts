import { required } from '../required.mts'
import path from 'node:path'
import { parentPort, workerData } from 'node:worker_threads'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import * as ort from 'onnxruntime-web'
import { Tokenizer } from '@huggingface/tokenizers'

// Model data can be installed separately. Never resolve a model name or execute model-supplied code.
async function asset(name: string, hash: string) {
  const local = workerData?.folder && ['model_quantized.onnx', 'ort-wasm-simd-threaded.wasm'].includes(name)
  const bytes = await readFile(
    local
      ? path.join(workerData.folder, name)
      : new URL(`../../models/bge-small-zh-v1.5/${name}`, import.meta.url)
  )
  if (createHash('sha256').update(bytes).digest('hex') !== hash) throw Error('EMBEDDING_ASSET_MISMATCH')
  return bytes
}
ort.env.wasm.numThreads = 1
if (workerData?.folder)
  ort.env.wasm.wasmBinary = await asset(
    'ort-wasm-simd-threaded.wasm',
    '71aef04959c5c1b6de461b6538e2058e306610034a85aad2742d0c7fd4533fe4'
  )
const encoder = new Tokenizer(
  JSON.parse(
    (
      await asset('tokenizer.json', '48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26')
    ).toString()
  ),
  JSON.parse(
    (
      await asset('tokenizer_config.json', 'e6f3b96db926a37d4039995fbf5ad17de158dfb8f6343d607e4dbaad18d75f5a')
    ).toString()
  )
)
const session = await ort.InferenceSession.create(
  await asset('model_quantized.onnx', '15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc'),
  { executionProviders: ['wasm'] }
)

async function embed(text: string) {
  const { ids } = encoder.encode(text.normalize('NFKC'))
  // Preserve the final SEP token when truncating long requests.
  if (ids.length > 512) ids.splice(511, ids.length - 512)
  const inputs = Object.fromEntries(
    session.inputNames.map((name) => {
      const data = BigInt64Array.from(
        ids.map((id) => BigInt(name === 'input_ids' ? id : name === 'attention_mask' ? 1 : 0))
      )
      return [name, new ort.Tensor('int64', data, [1, ids.length])]
    })
  )
  let outputs: ort.InferenceSession.ReturnType | undefined
  try {
    outputs = await session.run(inputs)
    const output = outputs.last_hidden_state
    if (!(output.data instanceof Float32Array) || output.dims[2] !== 512) throw Error('EMBEDDING_DIMENSION')
    const cls = output.data.slice(0, 512)
    const norm = Math.hypot(...cls)
    if (!(norm > 0 && Number.isFinite(norm))) throw Error('EMBEDDING_INVALID')
    return cls.map((x) => x / norm)
  } finally {
    for (const tensor of [...Object.values(inputs), ...Object.values<{ dispose(): void }>(outputs ?? {})])
      tensor.dispose()
  }
}
required(parentPort, 'parentPort').on('message', async (texts) => {
  try {
    const result = []
    for (const text of texts) result.push(await embed(text))
    required(parentPort, 'parentPort').postMessage(
      result,
      result.map((v) => v.buffer)
    )
  } catch {
    required(parentPort, 'parentPort').postMessage(null)
  }
})
