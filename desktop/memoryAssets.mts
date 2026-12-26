import { mkdir, lstat, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
const assets = [
  {
    name: 'model_quantized.onnx',
    size: 24010842,
    hash: '15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc',
    url: 'https://huggingface.co/Xenova/bge-small-zh-v1.5/resolve/75c43b069aac4d136ba6bc1122f995fedcfd2781/onnx/model_quantized.onnx',
  },
  {
    name: 'ort-wasm-simd-threaded.wasm',
    size: 11210254,
    hash: '71aef04959c5c1b6de461b6538e2058e306610034a85aad2742d0c7fd4533fe4',
    url: 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/ort-wasm-simd-threaded.wasm',
  },
]
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
export function memoryDir(profile: string) {
  return path.join(profile, 'local-models', 'bge-75c43b0')
}
async function download(url: string, size: number, _name: string) {
  const signal = AbortSignal.timeout(150000)
  for (let hop = 0; hop < 6; hop++) {
    const parsed = new URL(url)
    if (
      parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      parsed.port ||
      !/(^|\.)(huggingface\.co|hf\.co|cdn\.jsdelivr\.net)$/.test(parsed.hostname)
    )
      throw Error('不支持的模型下载地址')
    const response = await fetch(parsed, { redirect: 'manual', signal, credentials: 'omit' })
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel()
      const redirect = response.headers.get('location')
      if (!redirect) throw Error('模型下载跳转地址缺失')
      url = new URL(redirect, url).href
      continue
    }
    if (!response.ok || !response.body) throw Error('下载失败，请检查网络或从本地导入')
    let length = 0
    const chunks = []
    for await (const chunk of response.body) {
      length += chunk.length
      if (length > size) throw Error('下载文件大小异常')
      chunks.push(chunk)
    }
    return Buffer.concat(chunks)
  }
  throw Error('下载重定向过多')
}
export async function memoryInstalled(profile: string) {
  try {
    for (const item of assets) {
      const info = await lstat(path.join(memoryDir(profile), item.name))
      if (!info.isFile() || info.size !== item.size) return false
    }
    return true
  } catch {
    return false
  }
}
export async function installMemory(profile: string, read = download) {
  for (const folder of [path.join(profile, 'local-models'), memoryDir(profile)]) {
    await mkdir(folder, { recursive: true })
    if (!(await lstat(folder)).isDirectory()) throw Error('本机模型目录异常')
  }
  for (const item of assets) {
    const bytes = await read(item.url, item.size, item.name)
    if (bytes.length !== item.size || sha(bytes) !== item.hash) throw Error('本机模型校验失败')
    const file = path.join(memoryDir(profile), item.name),
      temp = `${file}.${randomUUID()}.tmp`
    await writeFile(temp, bytes, { flag: 'wx' })
    try {
      await rename(temp, file)
    } finally {
      await unlink(temp).catch(() => {})
    }
  }
}
export async function installFromFolder(profile: string, folder: string) {
  return installMemory(profile, async (_url, limit, name) => {
    const file = path.join(folder, name)
    const entry = await lstat(file)
    if (!entry.isFile() || entry.size !== limit) throw Error('本机模型文件不正确')
    return readFile(file)
  })
}
