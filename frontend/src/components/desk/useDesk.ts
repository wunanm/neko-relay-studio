import { useCallback, useRef, useState } from 'react'
import { parseResponse } from '../../../../packages/protocol/index.mts'
import { core, type Task, workQueue } from '../../services/core'
import { useOnChange } from '../../useOnChange'
import { ensureValue } from '../../viewValues'
import type { Camera } from '../LiveBoard'

import type { CoreView, DeskProps } from './types'
import { note, useTaskSnapshot } from './useTaskSnapshot'
import { useTypePreview } from './useTypePreview'
import { useVerificationReview } from './useVerificationReview'
import { useWriteback } from './useWriteback'
export type DeskModel = ReturnType<typeof useDesk>
export function useDesk(props: DeskProps) {
  const { id, online, onPreview } = props
  const { current, setTask, ledger, refresh, state, status, pending, observation, readError, pump } =
    useTaskSnapshot(props)
  const [member, setMember] = useState('')
  const position = useRef<CoreView['position']>({})
  const scrollTop = useRef(0)
  const camera = useRef<Camera>({})
  const [boardKey, setBoardKey] = useState(0)
  const viewport = useRef<HTMLElement | null>(null)
  const restore = useCallback((el: HTMLElement | null) => {
    viewport.current = el
    if (el) el.scrollTop = scrollTop.current
  }, [])
  const [, syncPanel] = useState(0)
  function selectMember(id: string) {
    syncPanel((v) => v + 1)
    position.current.log = undefined
    position.current.step = undefined
    setMember(id)
  }
  const [stopReport, reportStops] = useState('')
  const [error, setError] = useState('')
  const [change, setChange] = useState('')
  const [shortApproval, toggleApproval] = useState(false)
  const [localOnly, setLocalOnly] = useState(false)
  const [editing, setEditing] = useState('')
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState(false)
  const retry = useRef(new Map<string, string>())
  useOnChange(
    [current?.id, status],
    useCallback(() => toggleApproval(false), [])
  )
  useOnChange(
    [state?.planVersion],
    useCallback(() => {
      setCopied(false)
      if (
        !['completed', 'awaiting_merge_approval', 'awaiting_approval', 'rejected', 'blocked'].includes(status)
      )
        return
      scrollTop.current = 0
      if (viewport.current) viewport.current.scrollTop = 0
    }, [status])
  )
  const nodes = state?.plan?.nodes ?? []
  const assigned = nodes.map(
    (n) =>
      state?.handoffs?.[n.id]?.to ??
      state?.assignments?.[n.id] ??
      n.selection?.pinned ??
      state?.selection.candidates?.[0] ??
      ''
  )
  const queue = state?.planning?.team && workQueue(state)
  const upcoming = assigned.filter((_, i) => state?.nodeStates[nodes[i].id]?.status === 'pending')
  const fishVisual = state?.planning?.visualAgent === 'dsh'
  const fishPlan = upcoming.includes('dsh') || fishVisual
  const project = state?.project
  const pinned = status === 'awaiting_approval' && !!current?.channelSeats?.length && !project
  const writeback = useWriteback(current)
  const review = writeback.view?.review
  const [confirmed, setConfirmed] = useState('')
  const approvalKey = JSON.stringify([
    id,
    status,
    state?.planVersion,
    state?.planHash,
    state?.subjectHash,
    current?.updatedAt,
    review?.digest,
  ])
  const typePreview = useTypePreview(
    status === 'awaiting_merge_approval' && editing !== current?.updatedAt && !review ? current : undefined,
    approvalKey,
    !online
  )
  const verification = useVerificationReview(status, state?.planning, approvalKey)
  const needsConsent = !!project?.fileOps?.length && confirmed !== approvalKey
  const [extraReview, setExtraReview] = useState<{ scope: string; paths: string[] }>({ scope: '', paths: [] })
  const extraPaths = extraReview.scope === approvalKey ? extraReview.paths : []
  const extras = project?.reviewedExtras ?? []
  const needsExtras = extras.some((file) => !extraPaths.includes(file.path))
  const [reviewed, setReviewed] = useState<{ scope: string; ids: string[] }>({ scope: '', ids: [] })
  const batches =
    state?.planning?.batchReview && state.documents
      ? (writeback.view?.batches ?? state.reviewBatches)
      : undefined
  const accepted = reviewed.scope === approvalKey ? reviewed.ids : []
  const needsBatches =
    status === 'awaiting_merge_approval' &&
    !!state?.planning?.batchReview &&
    (!batches?.length || !batches.every((g) => accepted.includes(g.id)))
  const automation = state?.policy.automation
  const webTest = state?.project?.suite?.cases.some((c) => c.kind === 'browser')
  const repairs = state?.repairs ?? []
  const fishWrites = nodes.some((n, i) => assigned[i] === 'dsh' && (n.writeScope.length || n.id === 'review'))
  const resolveMaxFish = () =>
    fishVisual
      ? Math.min(
          ensureValue(state, '任务预算').policy.budgets.maxCalls,
          upcoming.filter((a) => a === 'dsh').length +
            1 +
            2 * ((automation?.maxReworks ?? 0) + (automation?.visualReserve ?? 0))
        )
      : project?.engineering && fishPlan
        ? Math.max(
            1,
            ensureValue(state, '任务预算').policy.budgets.maxCalls -
              ensureValue(state, '任务预算').invocations.length -
              upcoming.filter((a) => a !== 'dsh').length
          )
        : upcoming.filter((a) => a === 'dsh').length +
          (automation && fishWrites
            ? automation.maxReworks + (automation.visualReserve ?? 0)
            : state?.plan?.strategy === 'review_loop'
              ? 1
              : 0)
  const maxFish = resolveMaxFish()
  const grant = state?.grants.find(
    (g) => !g.revokedAt && Date.parse(g.expiresAt) > Date.now() && g.scope.providerId === 'bailian'
  )
  const needsRevision = status === 'needs_revision'
  const reason = state?.blockedReason ?? state?.failureReason
  const planner = state?.invocations.filter((c) => c.kind === 'planner' || c.kind === 'plan_repair').at(-1)
  const participants = [...upcoming, ...Object.values(state?.standby ?? {}).flat()]
  const automatic = state?.planning
  const recovering =
    status === 'reconnecting' ||
    (status === 'blocked' &&
      (reason === 'EXTERNAL_OUTCOME_UNKNOWN' ||
        reason === 'RECEIPT_CONFIRMED' ||
        state?.checkpoint?.cause === 'network' ||
        state?.checkpoint?.cause === 'busy')) ||
    (status === 'cancelling' && state?.invocations.some((c) => c.status === 'unknown'))
  const recovered = state?.decisions?.some((d) => d.kind === 'recovery' || d.kind === 'flightReattached')
  const attached = new Set(
    state?.decisions?.filter((d) => d.kind === 'flightReattached').map((d) => d.invocationId)
  )
  const waiting = state?.invocations.filter((c) => attached.has(c.id) && c.status === 'running') ?? []
  const conflict = !!(
    current?.writebackIssue ||
    current?.workspaceError ||
    (current?.replan?.changed.length && !review) ||
    reason === 'WORKSPACE_CHANGED'
  )

  async function post(route: string, body: object) {
    const signature = JSON.stringify([route, body])
    const key = retry.current.get(signature) ?? crypto.randomUUID()
    retry.current.set(signature, key)
    const response = await core.post(route, body, key)
    retry.current.delete(signature)
    return response.task
  }
  async function perform(fn: () => Promise<Task>) {
    setBusy(true)
    setError('')
    try {
      const next = await fn()
      setTask(next)
    } catch (e) {
      setError(note(e))
      writeback.refresh()
    } finally {
      setBusy(false)
      refresh()
    }
  }
  const act = (action: string, body = {}) =>
    perform(() =>
      post(`/${id}/${action}`, { expectedUpdatedAt: ensureValue(current, 'current').updatedAt, ...body })
    )
  async function projectAction(action: 'approval' | 'test' | 'resolve' | 'scope', fields: object) {
    if (!window.desktopAPI?.project) throw Error('请在桌面端确认项目操作。')
    const response = parseResponse(
      action,
      await window.desktopAPI.project({
        action,
        id,
        body: { idempotencyKey: crypto.randomUUID(), ...fields },
      })
    )
    return response.task
  }
  function requireVerification() {
    if (typePreview?.pending) throw Error('请等待本机补查完成。')
    if (verification.pending) throw Error('请先核对本次额外检查的授权范围。')
  }
  async function approve(accept: boolean) {
    const plan = status === 'awaiting_approval'
    if (accept) requireVerification()
    let version = ensureValue(current, 'current').updatedAt
    if (plan && accept && fishPlan && !grant) {
      const [registry, links] = await Promise.all([core.registry(), core.connections()])
      const fish = registry.agents.find((a) => a.agentId === 'dsh')
      const connection = links.connections.find((c) => c.connectionId === fish?.connectionId)
      if (!connection?.accountKey || !fish) throw Error('百炼连接不可用，请检查大肥鱼的凭据。')
      const updated = await post(`/${id}/grants`, {
        expectedUpdatedAt: version,
        providerId: 'bailian',
        kind: 'unknown_quota',
        connection: {
          connectionId: connection.connectionId,
          accountKey: connection.accountKey,
          configVersion: connection.configVersion,
        },
        resourceKeys: [fish.modelId],
        reason: '用户在任务中确认本任务的百炼用量',
        limits: { maxCalls: maxFish, maxWallMs: ensureValue(state, 'state').policy.budgets.maxWallMs },
        expiresAt: new Date(Date.now() + ensureValue(state, 'state').policy.budgets.maxWallMs).toISOString(),
      })
      version = updated.updatedAt
    }
    function verifyReview() {
      if (writeback.blocked) throw Error('请先核对写入文件和外部改动。')
      if (needsBatches) throw Error('请逐批核对本轮交付的文件。')
    }
    if (accept) verifyReview()
    if (
      accept &&
      (review ||
        project?.fileOps?.length ||
        extras.length ||
        (!plan && batches?.length) ||
        verification.test ||
        verification.types)
    ) {
      if (needsConsent || needsExtras) throw Error('请先核对文件操作与补充文件。')
      return projectAction('approval', {
        expectedUpdatedAt: version,
        decision: 'approve',
        confirmFileOps: !!project?.fileOps?.length,
        ...verification.fields,
        ...(review && { reviewedWriteback: review }),
        ...(extras.length && { reviewedExtras: extras.map(({ path, hash }) => ({ path, hash })) }),
        ...(!plan && batches?.length && { reviewedBatches: batches.map((g) => g.id) }),
        ...(plan
          ? {
              gate: 'plan',
              planHash: ensureValue(state, 'state').planHash,
              planVersion: ensureValue(state, 'state').planVersion,
            }
          : { gate: 'merge', subjectHash: ensureValue(state, 'state').subjectHash }),
      })
    }
    if (plan && accept && (project?.live || state?.planning?.native || state?.planning?.runCompanion))
      return projectAction('approval', {
        expectedUpdatedAt: version,
        decision: 'approve',
        gate: 'plan',
        planHash: ensureValue(state, 'state').planHash,
        planVersion: ensureValue(state, 'state').planVersion,
      })
    return post(`/${id}/approval`, {
      expectedUpdatedAt: version,
      decision: accept ? 'approve' : 'reject',
      ...(plan
        ? {
            gate: 'plan',
            planHash: ensureValue(state, 'state').planHash,
            planVersion: ensureValue(state, 'state').planVersion,
          }
        : { gate: 'merge', subjectHash: ensureValue(state, 'state').subjectHash }),
    })
  }

  const canNarrow =
    status === 'awaiting_merge_approval' &&
    !!state &&
    !state.project &&
    state.workflow !== 'independent_review' &&
    state.plan?.strategy !== 'race' &&
    !!state.plan?.nodes.some((n) => n.dependsOn.length) &&
    state.plan.nodes.every((n) => n.role !== 'reviewer' && state.nodeStates[n.id]?.status === 'succeeded')
  const rerun =
    state?.plan?.nodes.filter(
      (n) => !localOnly || !canNarrow || !state.plan?.nodes.some((child) => child.dependsOn.includes(n.id))
    ) ?? []
  const nextCap = state
    ? Math.max(
        state.policy.budgets.maxCalls,
        state.invocations.filter((c) => c.reason !== 'INTENT_INTERRUPTED').length + rerun.length
      )
    : 0
  const lastReview = state?.reviews?.at(-1)
  const oldTextCheck =
    !!state &&
    !project &&
    !state.reviews?.length &&
    state.evidence.some(
      (e) =>
        e.gateId === 'delivery' &&
        e.status === 'passed' &&
        e.kind !== 'non_empty_check' &&
        e.validity === 'valid'
    )
  const unavailable = !online && !current
  return {
    id,
    online,
    onPreview,
    current,
    setTask,
    ledger,
    refresh,
    state,
    status,
    pending,
    observation,
    readError,
    pump,
    member,
    position,
    scrollTop,
    camera,
    boardKey,
    setBoardKey,
    restore,
    selectMember,
    stopReport,
    reportStops,
    error,
    setError,
    change,
    setChange,
    shortApproval,
    toggleApproval,
    localOnly,
    setLocalOnly,
    editing,
    setEditing,
    busy,
    typePreview,
    copied,
    setCopied,
    nodes,
    assigned,
    queue,
    upcoming,
    fishPlan,
    project,
    pinned,
    setConfirmed,
    approvalKey,
    verification,
    writeback,
    needsConsent,
    setExtraReview,
    extraPaths,
    extras,
    needsExtras,
    setReviewed,
    batches,
    accepted,
    needsBatches,
    automation,
    webTest,
    repairs,
    maxFish,
    needsRevision,
    reason,
    planner,
    participants,
    automatic,
    recovering,
    recovered,
    waiting,
    conflict,
    post,
    perform,
    act,
    projectAction,
    approve,
    canNarrow,
    rerun,
    nextCap,
    lastReview,
    oldTextCheck,
    unavailable,
  }
}
