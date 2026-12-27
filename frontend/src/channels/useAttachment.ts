import { useRef, useLayoutEffect } from 'react'
import type { ComposerDraftStore } from './composerDraftStore'
import { readAttachment, type Attachment } from './composer'

function checkBatch(files: Attachment[]) {
  if (files.length > 6) throw Error('每次最多 6 个附件')
  if (files.reduce((count, file) => count + (file.text?.length ?? 0), 0) > 64000)
    throw Error('文本附件合计最多 64000 字')
}
export function useAttachment(
  scope: string,
  warn: (message: string) => void,
  uploads: ComposerDraftStore['uploads'],
  state: ReturnType<ComposerDraftStore['read']>
) {
  const { files, loadingFile } = state
  const { setFiles, reading } = uploads
  const fileInput = useRef<HTMLInputElement>(null)
  const upload = useRef(0)
  const sentFiles = useRef(new Map<string, Attachment[]>())
  const attachment = files.find((file) => file.image) ?? files[0]
  function rememberFile(key: string, batch: Attachment[]) {
    if (!batch.length) return
    const recent = sentFiles.current
    recent.set(key, batch)
    while (
      recent.size > 12 ||
      ([...recent.values()].reduce(
        (sum, list) => sum + list.reduce((total, item) => total + (item.image?.length ?? 0), 0),
        0
      ) >
        24 * 1024 * 1024 &&
        recent.size > 1)
    ) {
      const oldest = recent.keys().next().value
      if (oldest === undefined) break
      recent.delete(oldest)
    }
  }
  useLayoutEffect(() => {
    if (!scope) return
    upload.current++
    setFiles([])
    reading(false)
    return () => {
      upload.current++
    }
  }, [scope, setFiles, reading])
  function attachMany(batch: Attachment[]) {
    const next = batch.length
      ? [...files, ...batch.map((file) => ({ ...file, uploadId: crypto.randomUUID() }))]
      : []
    checkBatch(next)
    upload.current++
    setFiles(next)
    reading(false)
  }
  function attach(file?: Attachment) {
    attachMany(file ? [file] : [])
  }
  function removeFile(index: number) {
    upload.current++
    reading(false)
    setFiles(files.filter((_, position) => index !== position))
  }
  async function loadFile(input: FileList | null) {
    if (!input?.length) return
    const ticket = ++upload.current
    reading(true)
    try {
      if (input.length + files.length > 6) throw Error('每次最多 6 个附件')
      const next = [
        ...files,
        ...(await Promise.all(Array.from(input, readAttachment))).map((file) => ({
          ...file,
          uploadId: crypto.randomUUID(),
        })),
      ]
      checkBatch(next)
      if (ticket === upload.current) {
        setFiles(next)
        warn('')
      }
    } catch (error) {
      if (ticket === upload.current) warn((error as Error).message)
    } finally {
      if (ticket === upload.current) reading(false)
    }
  }
  return {
    files,
    attachment,
    attach,
    attachMany,
    loadFile,
    removeFile,
    loadingFile,
    fileInput,
    rememberFile,
    sentFiles,
  }
}
