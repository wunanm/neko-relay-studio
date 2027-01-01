import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  effectiveHistory,
  executionExcerpt,
  executionIntent,
  executionPaths,
  executionRequest,
  executionSelection,
  executionTier,
  historyLimits,
  parseResponse,
  resolveReviewer,
  shareableHistory,
  validAttachmentName,
} from '../../../packages/protocol/index.mts'
import { channels, option } from './api'
import { projectQuote } from './composer'
import { reserveConsent, type SpendingConsent, spendingConsent } from './spendingConsent'
import type { Delivery } from './useChat'
import { useVerificationConsent } from './useVerificationConsent'

// A file picked from a read-only project is not an ordinary upload. Consent
// covers just this execution, its exact project binding, files and recipients.
function useSourceConsent(chat: Delivery, workers: string[]) {
  const { channel, thread, files, executing } = chat
  const ids = files.filter((file) => file[projectQuote]).map((file) => file.uploadId)
  const scope =
    executing && ids.length ? JSON.stringify([channel.id, channel.preferences?.project?.id, thread]) : ''
  const [grant, setGrant] = useState<{ scope: string; workers: string[]; ids: string[] }>()
  const valid = !!scope && !!grant && scope === grant.scope && workers.every((w) => grant.workers.includes(w))
  useLayoutEffect(() => {
    if (!grant) return
    if (!valid) setGrant(undefined)
    else if (grant.workers.some((w) => !workers.includes(w)) || grant.ids.some((id) => !ids.includes(id)))
      setGrant({ scope, workers, ids: grant.ids.filter((id) => ids.includes(id)) })
  }, [grant, valid, scope, workers, ids])
  const approved = valid ? grant.ids : []
  return {
    allowed: ids.every((id) => approved.includes(id)),
    checked: (id: string) => approved.includes(id),
    choose: (id: string, include: boolean) => {
      if (!scope || !ids.includes(id) || !workers.length) return
      setGrant({ scope, workers, ids: include ? [...approved, id] : approved.filter((prev) => prev !== id) })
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
    return [{ id: route.agentId, member: seat.id, name: chat.name(seat.id), route }]
  })
  const keys = workers.map((w) => w.route.key)
  const bindings = workers.flatMap((w) => (w.route.acpBinding ? [w.route.acpBinding] : []))
  const sourceConsent = useSourceConsent(
    chat,
    workers.map((w) => JSON.stringify([w.route.key, w.route.acpBinding]))
  )
  const paths = executionPaths(executing ? command : '')
  const controlled = paths.modify.some((name) => executionTier(name) === 2)
  const paidSeats = workers.flatMap((w) =>
    w.route.executionPrice ? [{ key: w.route.key, ...w.route.executionPrice }] : []
  )
  const [cost, setCost] = useState(2)
  const [permit, setPermit] = useState('')
  const intent = executionIntent(executing ? command : '')
  const native =
    !intent.readRestricted && workers.length > 0 && workers.every((worker) => worker.route.nativeExecution)
  const testKey = JSON.stringify([
    binding,
    channel.id,
    channel.revision,
    thread,
    workers.map((w) => w.member),
    keys,
    bindings,
  ])
  const verification = useVerificationConsent(
    chat,
    command,
    paths,
    testKey,
    native,
    workers.length === 1,
    controlled
  )
  const { runCompanion, companionTest, reviewCompanionImports, projectTypes, invalidTest, draftUnit } =
    verification
  // A route key includes the connection revision and account fingerprint.
  const sessionKey = JSON.stringify([testKey, paidSeats, cost])
  const billingKey = JSON.stringify([
    sessionKey,
    command,
    draftUnit,
    runCompanion,
    companionTest,
    reviewCompanionImports,
    projectTypes,
  ])
  const activeGrant = useRef(billingKey)
  useLayoutEffect(() => {
    activeGrant.current = billingKey
  }, [billingKey])
  const [allowance, setAllowance] = useState<SpendingConsent>()
  const repeatable =
    !!binding &&
    !!paidSeats.length &&
    !bindings.length &&
    !files.length &&
    !draft.quote &&
    !draftUnit &&
    !runCompanion &&
    !projectTypes &&
    !chat.loadingFile
  const active = allowance?.scope === sessionKey ? allowance : undefined
  const reserved = repeatable && executing ? reserveConsent(active, sessionKey, cost) : undefined
  const confirmed = !!reserved || permit === billingKey
  useLayoutEffect(() => {
    if (!allowance) return
    if (!active || active.until <= Date.now() || active.started > Date.now()) {
      setAllowance(undefined)
      return
    }
    const timer = window.setTimeout(() => setAllowance(undefined), active.until - Date.now())
    return () => window.clearTimeout(timer)
  }, [active, allowance])
  useLayoutEffect(() => {
    if (!executing || !confirmed) setPermit('')
  }, [executing, confirmed])
  const quote = draft.quote ? chat.byId.get(draft.quote) : undefined
  const canShare =
    !intent.readRestricted &&
    (chat.direct || chat.history) &&
    (!draft.quote || (workers.length === 1 && workers[0].member === quote?.sender))
  const members = channel.members.map((m) => m.id)
  const validQuote = quote?.kind === 'reply' && shareableHistory(quote, thread, chat.byId, binding, members)
  const selected = executionSelection(
    chat.messages,
    chat.byId,
    thread,
    binding,
    members,
    executing && canShare && !chat.fresh,
    draft.quote
  )
  const included = effectiveHistory(selected)
  const history = included.map((x) => x.row.id)
  const excerpts = included.map((x) => x.excerpt)
  const review = resolveReviewer(intent, workers)
  const unsupported = !!(draft.taskId || draft.resolveRound || draft.handoff || chat.materials)
  function reason() {
    if (!window.desktopAPI?.project || !chat.executed) return '请在 Neko 桌面会话中执行'
    if (!chat.online || !chat.room || !chat.ready) return '正在连接会话…'
    if (choosingDirectory) return '正在选择项目…'
    if (pending) return '正在创建工程任务…'
    if (!binding) return '先绑定本次工作的项目目录'
    if (error) return error
    if (!path) return '正在核对项目目录…'
    return checkIntent() || checkMaterials()
  }
  function checkIntent() {
    if (paths.blocked)
      return paths.issues
        .map(
          (item) =>
            ({ protected_path: '受保护路径', sensitive_file: '敏感文件', tier3_scope: '不可执行路径' })[
              item.reason
            ] +
            '「' +
            item.token +
            '」'
        )
        .join('、')
    if (
      intent.readBoundary &&
      (draft.quote || files.length || bindings.length || runCompanion || draftUnit || projectTypes)
    )
      return '限读任务仅使用指定文件快照，请移除引用、附件、配套检查和外部文件授权。'
    if (intent.readRestricted && (!intent.readBoundary || paths.conflict))
      return '检测到禁止读取或外发的要求，本轮不会扫描项目或发起执行。请核对可用资料。'
    if (paths.conflict || intent.mode === 'clarify') return '任务范围或复核人有冲突，请先核对'
    if (intent.mode !== 'edit')
      return intent.mode === 'plan'
        ? '先看方案，切回讨论后发送，不会修改文件'
        : '仅分析，切回讨论后发送，不会修改文件'
    return review.problem
  }
  function checkMaterials() {
    if (invalidTest) return '请指定已有测试的项目相对路径，避开改动、只读和禁止范围'
    if (unsupported) return '请先在高级编排中核对交接或任务资料'
    if (draft.quote && !validQuote) return '只能引用当前话题内可分享的工友回复'
    if (bindings.length && !confirmed) return '请确认本轮外部成员与文件访问授权'
    if (paidSeats.length && !confirmed) return '请确认计费工友和本次费用上限'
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
  function consumeBudget() {
    if (reserved) {
      const next = reserveConsent(active, sessionKey, cost)
      if (!next) throw Error('会话额度已失效，请重新确认。')
      setAllowance(next)
    }
    setPermit('')
  }
  async function submit() {
    if (
      disabled ||
      activeGrant.current !== billingKey ||
      current.current?.draft !== draft ||
      current.current.files !== files ||
      !current.current.executing ||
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
      const signature = JSON.stringify([
        channel.id,
        channel.revision,
        thread,
        binding,
        command,
        candidates,
        native,
        history,
        draft.quote,
        runCompanion,
        draftUnit,
        billingKey,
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
        ...(paidSeats.length && { budget: cost }),
        conversation: {
          ...(paidSeats.length && { paidSeats }),
          ...(draft.quote && { quotedMessageId: draft.quote }),
          ...(draft.quote && !history.length && { omitQuotedQuestion: true as const }),
          ...(runCompanion && { runCompanion }),
          ...(companionTest && { companionTest }),
          ...(reviewCompanionImports && { reviewCompanionImports: true as const }),
          ...(projectTypes && { projectTypes: true as const }),
          ...(draftUnit && { draftUnit }),
          binding,
          thread: thread || undefined,
          history,
          attachments: files.flatMap(({ name, text }) => (text ? [{ name, text }] : [])),
        },
        images: files.flatMap((file) => (file.image ? [file.image] : [])),
        idempotencyKey: ticket.current.key,
      })
      if (paidSeats.length || bindings.length) {
        if (!confirmed || !window.desktopAPI.members) throw Error('请在桌面端确认计费授权。')
        consumeBudget()
        await window.desktopAPI.members({ action: 'permit', bindings, task: body })
        if (
          activeGrant.current !== billingKey ||
          current.current?.draft !== draft ||
          current.current.channel.revision !== channel.revision ||
          current.current.channel.preferences?.project?.id !== binding ||
          current.current.files !== files ||
          !current.current.executing
        )
          throw Error('任务内容或成员已变化，请重新提交。')
      }
      const result = await window.desktopAPI.project({ action: 'launch', body })
      const { task } = parseResponse('create', result)
      ticket.current = undefined
      verification.resetVerification()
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
    requiresBinding: bindings.length > 0,
    sourceConsent,
    history,
    quotePreview: validQuote ? executionExcerpt(quote.text, historyLimits.reply) : undefined,
    canShare,
    excerpts,
    intent,
    historyOmitted: selected.length - history.length,
    truncated: included.map((x) => x.truncated),
    paidSeats,
    cost,
    setCost,
    confirmed,
    repeatable,
    allowance: active,
    usingAllowance: !!reserved,
    consentLimit: (amount: number) => {
      setPermit('')
      setAllowance(repeatable && amount >= cost ? spendingConsent(sessionKey, amount) : undefined)
    },
    confirmCost: (v: boolean) => {
      if (!v) setAllowance(undefined)
      setPermit(v ? billingKey : '')
    },
    ...verification,
    paths,
    controlled,
  }
}
