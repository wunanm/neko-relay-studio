import { useLayoutEffect, useRef, useState } from 'react'
import type { DesktopReplies } from '../../../../packages/protocol/ipc.mts'
import type { Task } from '../../services/core'

type Receipt = DesktopReplies['projects']['typePreview']
type PreviewState = { key: string; pending?: boolean; receipt?: Receipt; error?: string }

function previewError(error: unknown) {
  // Electron can strip the code from a remote Error. Never display raw IPC details.
  const code = error && typeof error === 'object' && 'code' in error ? error.code : ''
  const message = [code, error instanceof Error ? `${error.name} ${error.message}` : ''].join(' ')
  if (/STALE_PREVIEW|ORCHESTRATION_CONFLICT|草稿、项目或计划已变化/.test(message))
    return '草稿、项目或计划已变化，请刷新并核对最新版本。'
  if (/PROJECT_TYPES_APPROVAL|请在桌面确认本次草稿的静态类型检查/.test(message))
    return '本次补查尚未授权，请在桌面端重新确认。'
  if (/TimeoutError|ETIMEDOUT|超时/.test(message)) return '本机补查超时，请稍后重试。'
  if (/AbortError|ABORT_ERR/.test(message)) return '本机补查已中断，可重新发起。'
  return '无法核对当前草稿或项目快照，请刷新后再试。'
}

function eligible(task: Task) {
  const s = task.orchestration
  if (
    s.status !== 'awaiting_merge_approval' ||
    !s.planning?.conversationExecution ||
    !s.planning.native ||
    !s.subjectHash ||
    !s.planHash
  )
    return false
  // taskRead preserves extended evidence fields. The engine verifies the bytes on demand.
  return s.evidence.some(
    (e) =>
      e.validity === 'valid' &&
      e.gateId === 'targeted' &&
      e.status === 'passed' &&
      'source' in e &&
      e.source === 'engine' &&
      e.planVersion === s.planVersion &&
      !!e.subject &&
      e.subject.treeHash === s.subjectHash &&
      'scope' in e.subject &&
      e.subject.scope === 'integrated_tree' &&
      e.checks?.some(
        (c) =>
          c.kind === 'type' &&
          c.status === 'partial' &&
          /\.[cm]?tsx?$/i.test(c.file) &&
          s.project?.files.includes(c.file) &&
          typeof s.documents?.[c.file] === 'string' &&
          'contentHash' in c &&
          typeof c.contentHash === 'string' &&
          /^[a-f0-9]{64}$/.test(c.contentHash)
      )
  )
}

// This receipt belongs only to the reviewed candidate, never to approval or initial test history.
export function useTypePreview(task: Task | null | undefined, approvalKey: string, disabled: boolean) {
  const [result, show] = useState<PreviewState>()
  const request = useRef<symbol | undefined>(undefined)
  const current = useRef<string>()
  const key =
    task && globalThis.window?.desktopAPI?.project && eligible(task)
      ? JSON.stringify([task.id, approvalKey, task.orchestration.planVersion])
      : undefined
  useLayoutEffect(() => {
    current.current = key
    request.current = undefined
    show((prev) => (prev?.key === key ? prev : undefined))
    return () => {
      current.current = undefined
      request.current = undefined
    }
  }, [key])
  if (!task || !key) return
  const active = result?.key === key ? result : undefined
  const { planVersion, planHash, subjectHash } = task.orchestration
  async function check() {
    const project = globalThis.window?.desktopAPI?.project
    if (!project || !task || !key || current.current !== key || !subjectHash || disabled || request.current)
      return
    const run = Symbol()
    request.current = run
    show({ key, pending: true })
    try {
      const receipt = await project({
        action: 'typePreview',
        id: task.id,
        body: {
          expectedUpdatedAt: task.updatedAt,
          planVersion,
          planHash,
          subjectHash,
          reviewedProjectTypes: true,
        },
      })
      if (request.current !== run) return
      if (
        receipt.id !== task.id ||
        receipt.expectedUpdatedAt !== task.updatedAt ||
        receipt.subjectHash !== subjectHash ||
        receipt.planHash !== planHash ||
        receipt.planVersion !== planVersion
      )
        throw Error('STALE_PREVIEW')
      show({ key, receipt })
    } catch (error) {
      if (request.current === run) show({ key, error: previewError(error) })
    } finally {
      if (request.current === run) request.current = undefined
    }
  }
  return { check, receipt: active?.receipt, pending: !!active?.pending, error: active?.error }
}
