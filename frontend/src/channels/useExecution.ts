import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  parseResponse,
  executionRequest,
  explicitTarget,
  shareableHistory,
  validAttachmentName,
} from '../../../packages/protocol/index.mts'
import { channels, option } from './api'
import { projectQuote } from './composer'
import type { Delivery } from './useChat'

function recent(
  { messages, byId, thread }: Pick<Delivery, 'messages' | 'byId' | 'thread'>,
  include: boolean
) {
  const history: string[] = []
  if (include)
    for (let i = messages.length - 1; i >= 0 && history.length < 6; i--) {
      const row = messages[i]
      if (shareableHistory(row, thread, byId)) history.unshift(row.id)
    }
  return history
}
// A file picked from a read-only project is not an ordinary upload. Consent
// covers just this execution, its exact project binding, files and recipients.
function useSourceConsent(chat: Delivery, recipients: string[], workers: string[]) {
  const { channel, thread, files, executing } = chat
  const ids = files.filter((file) => file[projectQuote]).map((file) => file.uploadId)
  const scope =
    executing && ids.length
      ? JSON.stringify([
          channel.id,
          channel.revision,
          channel.preferences?.project?.id,
          thread,
          recipients,
          chat.draft.target,
          chat.draft.key,
          chat.addressError,
          workers,
          files.map((file) => file.uploadId),
        ])
      : ''
  const [grant, setGrant] = useState<{ scope: string; ids: string[] }>()
  useLayoutEffect(() => {
    if (grant && grant.scope !== scope) setGrant(undefined)
  }, [grant, scope])
  const approved = grant?.scope === scope ? grant.ids : []
  return {
    allowed: ids.every((id) => approved.includes(id)),
    checked: (id: string) => approved.includes(id),
    choose: (id: string, include: boolean) => {
      if (!scope || !ids.includes(id)) return
      setGrant({ scope, ids: include ? [...approved, id] : approved.filter((previous) => previous !== id) })
    },
  }
}
export function useExecution(chat: Delivery) {
  const { executing, channel, thread, draft, files, person, warn, first, typed } = chat
  const binding = channel.preferences?.project?.id
  const command = (first ? typed.rest : draft.text).trim()
  const [location, locate] = useState<{ binding: string; attempt: number; path?: string; error?: string }>()
  const [attempt, retry] = useState(0)
  const [choosingDirectory, chooseDirectory] = useState(false)
  const [pending, wait] = useState(false)
  const ticket = useRef<{ signature: string; key: string }>()
  const locked = useRef(false)
  const current = useRef<Delivery>()
  useLayoutEffect(() => {
    current.current = chat
    return () => {
      current.current = undefined
    }
  }, [chat])
  useEffect(() => {
    if (!executing || !binding) {
      locate(undefined)
      return
    }
    let cancelled = false
    locate({ binding, attempt })
    channels
      .taskDirectory(channel.id, binding)
      .then(({ workspacePath }) => {
        if (!cancelled) locate({ binding, attempt, path: workspacePath })
      })
      .catch((e: Error) => {
        if (!cancelled) locate({ binding, attempt, error: e.message })
      })
    return () => {
      cancelled = true
    }
  }, [channel.id, binding, executing, attempt])
  const resolved = location?.binding === binding && location?.attempt === attempt ? location : undefined
  const path = resolved?.path
  const error = resolved?.error
  const specified = first
    ? typed.recipients.map((seat) => seat.id)
    : !draft.route && draft.target
      ? [draft.target]
      : []
  const workers = channel.members.flatMap((seat) => {
    const route = option(person(seat.id), seat)
    if (!route?.canExecute || !route.ready || (specified.length && !specified.includes(seat.id))) return []
    return [{ id: route.agentId, name: chat.name(seat.id), route }]
  })
  const sourceConsent = useSourceConsent(
    chat,
    specified,
    workers.map((worker) => worker.id)
  )
  const canShare = chat.direct || chat.history
  const history = recent(chat, executing && canShare && !chat.fresh)
  const unsupported = !!(draft.taskId || draft.quote || draft.resolveRound || draft.handoff || chat.materials)
  function reason() {
    if (!window.desktopAPI?.project || !chat.executed) return '请在 Neko 桌面会话中执行'
    if (!chat.online || !chat.room || !chat.ready) return '正在连接会话…'
    if (choosingDirectory) return '正在选择项目…'
    if (pending) return '正在创建工程任务…'
    if (!binding) return '先绑定本次工作的项目目录'
    if (error) return error
    if (!path) return '正在核对项目目录…'
    if (unsupported) return '请先取消当前引用，或在高级编排中核对资料'
    if (chat.stale) return '成员配置已变化，请重新确认'
    if (chat.addressError) return chat.addressError
    if (!workers.length || (specified.length && specified.length !== workers.length))
      return '工友不可用或需要单独授权，请在高级编排中选择'
    if (files.some((file) => !validAttachmentName(file.name))) return '请移除文件名无效或涉及敏感信息的附件'
    if (files.some((file) => file.image) && !workers.some((w) => w.route.image))
      return '请先选择能够处理图片的工友'
    if (!sourceConsent.allowed) return '请勾选本次允许附带的源码，或移除引用'
    if (chat.loadingFile) return '正在读取附件…'
    return ''
  }
  const problem = executing ? reason() : ''
  const disabled = !!problem || !command || chat.picker
  function toggle(value: boolean) {
    if (locked.current) return
    chat.pick(false)
    chat.allowRead(false)
    chat.approve(undefined)
    chat.reduce('')
    if (value && chat.memo) chat.setMemo(false)
    chat.setExecuting(value)
    requestAnimationFrame(() => chat.input.current?.focus())
  }
  async function submit() {
    if (
      disabled ||
      !executing ||
      !sourceConsent.allowed ||
      !chat.executed ||
      !binding ||
      !path ||
      !window.desktopAPI?.project ||
      locked.current
    )
      return
    locked.current = true
    wait(true)
    warn('')
    try {
      const candidates = workers.map((worker) => worker.id)
      const native = workers.every((worker) => worker.route.nativeExecution)
      const signature = JSON.stringify([
        channel.id,
        channel.revision,
        thread,
        binding,
        command,
        candidates,
        native,
        history,
        files.map((file) => file.uploadId),
      ])
      if (ticket.current?.signature !== signature) ticket.current = { signature, key: crypto.randomUUID() }
      const body = executionRequest({
        channelId: channel.id,
        channelRevision: channel.revision,
        workspacePath: path,
        command,
        candidates,
        native,
        conversation: {
          binding,
          thread: thread || undefined,
          history,
          attachments: files.flatMap(({ name, text }) => (text ? [{ name, text }] : [])),
        },
        images: files.flatMap((file) => (file.image ? [file.image] : [])),
        idempotencyKey: ticket.current.key,
      })
      const result = await window.desktopAPI.project({ action: 'launch', body })
      const { task } = parseResponse('create', result)
      ticket.current = undefined
      chat.clearDraft()
      const latest = current.current
      if (latest?.thread === thread && latest.files === files && !latest.loadingFile) chat.attach(undefined)
      if (latest?.thread === thread && latest.draft === draft) {
        chat.setExecuting(false)
        chat.setFresh(false)
        chat.follow.current = true
      }
      chat.executed(task, thread)
    } catch (e) {
      warn((e as Error).message)
    } finally {
      locked.current = false
      wait(false)
    }
  }
  return {
    chooseDirectory,
    toggle,
    submit,
    disabled,
    problem,
    pending,
    path,
    retry: () => retry((n) => n + 1),
    error,
    workers,
    sourceConsent,
    history,
    canShare,
    file: executing ? explicitTarget(command) : undefined,
  }
}
