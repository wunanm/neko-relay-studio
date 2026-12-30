import { createHash } from 'node:crypto'
import { phoneSnapshot } from '../../../packages/protocol/index.mts'
import type { PhoneRights } from '../../../packages/protocol/phone.mts'
import type { JobRecord, JobState, RuntimeMember, StoreHandle } from '../contracts.mjs'
import { errorInfo } from '../errorInfo.mts'
import { phoneAmendments } from './amendScope.mts'
import { registration } from './drivers/catalog.mts'
import type { ChannelDirectory } from './drivers/channelMembers.mts'
import { mobileChannels } from './mobileChannels.mts'
import type { ApprovedDevice, PhoneInput, PhoneOptions } from './remoteGate.mts'
import { deny, remoteGate } from './remoteGate.mts'

const base = '/api/orchestration/tasks'
const limit = 256 * 1024
const clip = (value: unknown, n = 360) => String(value ?? '').slice(0, n)

function preview(s: {
  documents?: Record<string, string | null>
  project?: { source?: Record<string, string> }
}) {
  const files = []
  let remaining = limit,
    partial = false
  for (const [file, value] of Object.entries(s.documents ?? {})) {
    const content = value ?? '（删除文件）'
    const before = s.project?.source?.[file] ?? ''
    if (remaining < before.length + content.length || files.length >= 60) {
      partial = true
      break
    }
    remaining -= before.length + content.length
    files.push({ file, before, content })
  }
  return { files, partial }
}

function validateAmendment(task: JobRecord, input: PhoneInput) {
  if (task.updatedAt !== input.updatedAt) deny(409, '任务有更新，请重新核对')
  const s = task.orchestration
  const delivery = s.status === 'awaiting_merge_approval'
  if ((delivery || input.version !== undefined) && input.version !== s.planVersion)
    deny(409, '任务版本已更新，请重新核对')
  if (delivery && (!s.subjectHash || input.digest !== s.subjectHash)) deny(409, '交付已更新，请重新核对')
  if (input.scope !== undefined && input.scope !== 'all' && input.scope !== 'final') deny(400, '修改范围无效')
  const local = input.scope === 'final'
  const options = phoneAmendments(s, true)
  if (!(local ? options.amendFinal : options.amend)) deny(409, '该修改超出当前阶段或预算，请在电脑上核对')
  if (typeof input.note !== 'string' || !input.note.trim() || input.note.length > 2000)
    deny(400, '请输入 1 到 2000 字的补充要求')
  return { delivery, local, s }
}

function gateFor(s: JobState, rights: PhoneRights) {
  const gate =
    s.status === 'awaiting_approval' ? 'plan' : s.status === 'awaiting_merge_approval' ? 'merge' : null
  if (!gate) return null
  let reason = ''
  if (s.planning?.batchReview) reason = '分批审阅请在桌面端核对'
  else if (gate === 'plan' && (s.planning?.runCompanion || s.planning?.projectTypes))
    reason = '本机检查授权请在桌面确认'
  else if (gate === 'plan' && (s.planning?.subtasks || s.planning?.native || s.project?.native))
    reason = '子任务与原生工作区授权请在桌面确认'
  else if (s.project?.reviewedExtras) reason = '补充文件需要在桌面端逐项确认'
  else if (s.project?.fileOps) reason = '删除或重命名请在桌面端核对'
  else if (!rights.approve) reason = '当前设备只可查看审批'
  else if (gate === 'merge' && rights.planOnly) reason = '重连仅恢复计划审批，请在桌面核对交付'
  else if (gate === 'merge' && s.project && !rights.write) reason = '写入文件需在桌面确认'
  else if (gate === 'merge' && preview(s).partial) reason = '候选内容较大，请在桌面查看完整版本'
  else if (gate === 'plan') {
    if (s.project?.live || s.policy.automation || s.policy.approval.merge === 'auto')
      reason = '涉及本地脚本、自主验收或自动交付，请在桌面确认'
    else if (
      s.authorizedApis?.length ||
      s.policy.budgets.maxCost ||
      s.policy.unknownResources.grantsAllowed ||
      s.grants.length
    )
      reason = '涉及额外的 API 或用量授权，请在桌面确认'
  }
  return {
    gate,
    reason,
    digest: gate === 'plan' ? s.planHash : s.subjectHash,
    write: gate === 'merge' && !!s.project,
  }
}

function snapshot(
  {
    id,
    title,
    command,
    orchestration: s,
    updatedAt,
  }: { id: string; title: string; command: string; orchestration: JobState; updatedAt: string },
  rights: PhoneRights,
  channels: { members: { id: string; name: string }[] }[]
) {
  const seats = new Map<string, string>(
    channels.flatMap((channel) => channel.members.map((seat) => [seat.id, seat.name]))
  )
  // Names are scoped to visible assignments. Never expose the desktop roster.
  const display = (id: unknown, fallback?: string) =>
    typeof id === 'string' && id ? seats.get(id) || registration(id)?.name || fallback || id : undefined
  const calls = s.invocations
  const nodes = (s.plan?.nodes ?? []).map((n) => ({
    goal: clip(n.goal, 800),
    status: s.nodeStates?.[n.id]?.status ?? 'pending',
    member:
      s.handoffs?.[n.id]?.to ??
      s.assignments?.[n.id] ??
      n.selection?.pinned ??
      calls.findLast((c) => c.nodeId === n.id)?.agentId ??
      (s.mode === 'single' ? s.selection.candidates[0] : null),
    files: n.writeScope,
  }))
  return {
    id,
    title,
    command,
    status: s.status,
    updatedAt,
    version: s.planVersion,
    nodes,
    labels: Object.fromEntries(
      [rights.member, ...nodes.map((node) => node.member)].filter(Boolean).map((id) => [id, display(id)])
    ),
    ...phoneAmendments(s, !!rights.amend && !rights.planOnly),
    gate: gateFor(s, rights),
    targets: s.project?.files,
    references: s.project?.references,
    maxCalls: s.policy.budgets.maxCalls,
    calls: calls.length,
    activity: calls
      .slice(-12)
      .reverse()
      .map((c) => ({
        member: display(
          c.agentId,
          'displayName' in c && typeof c.displayName === 'string' ? c.displayName : undefined
        ),
        status: c.status,
        summary: clip(c.publicSummary),
        at: c.endedAt || c.startedAt,
        quota:
          ('quotaRemaining' in c ? c.quotaRemaining : undefined) ??
          (c.quota && 'remaining' in c.quota ? c.quota.remaining : undefined),
      })),
    usage: (['input', 'output', 'cached'] as const).map((key) =>
      calls.some((c) => Number.isFinite(c.usage?.[key]))
        ? calls.reduce((sum, c) => sum + (c.usage?.[key] ?? 0), 0)
        : null
    ),
    events: s.events
      .slice(-16)
      .reverse()
      .map((e) => ({
        at: e.at,
        status: 'status' in e.payload ? e.payload.status : undefined,
        phone: e.actor?.startsWith('phone:'),
      })),
    checks: s.evidence
      .filter((e: { validity: string }) => e.validity === 'valid')
      .map((e: { gateId: string; status: string }) => ({ name: e.gateId, status: e.status })),
    ...preview(s),
  }
}

export function mobile({
  options,
  open,
  get,
  route,
  agents,
  store,
  runtime,
  directoryForChat,
}: {
  options: PhoneOptions
  open: () => Promise<unknown>
  get: (id: string) => JobRecord
  route: (
    method: string,
    url: string,
    input: Record<string, unknown>,
    actor: string,
    check: () => void
  ) => Promise<unknown>
  agents: RuntimeMember[]
  store: StoreHandle
  runtime: ReturnType<typeof import('./driverPools.mts').driverRuntime>
  directoryForChat: () => ChannelDirectory
}) {
  const chat = mobileChannels({ open, store, runtime, directoryForChat })
  const members = () =>
    agents
      .filter(
        (a) =>
          !a.explicit &&
          !a.metered &&
          !a.priced &&
          a.capabilities?.tags?.includes('text') &&
          !a.capabilities.tools?.length
      )
      .map((a) => ({ id: a.agentId, name: a.displayName || a.agentId }))
  async function submit(
    d: { id: string },
    id: string | null,
    body: Record<string, unknown>,
    check: () => void,
    action = 'approval'
  ) {
    try {
      const result = await route('POST', id ? `${base}/${id}/${action}` : base, body, `phone:${d.id}`, check)
      return (result as { body: { task: { id: string } } }).body.task.id
    } catch (e) {
      if (errorInfo(e).remoteStatus) throw e
      if (errorInfo(e).status === 409 || errorInfo(e).code === 'ORCHESTRATION_CONFLICT')
        deny(409, '任务有更新，请重新核对后再操作')
      deny(409, '操作未完成，请在电脑上检查任务状态和权限')
    }
  }
  async function perform(d: ApprovedDevice, url: string, input: PhoneInput, check: () => void) {
    if (url === '/message' || url === '/cancel') return chat.perform(d, url, input, check)
    const rights = d.rights
    function serveSync() {
      const channels = chat.list(d)
      const tasks = d.ids.map((id) => get(id))
      const selected = tasks.find((t) => t.id === input.id) ?? tasks[0]
      const revision = createHash('sha256')
        .update(
          JSON.stringify([tasks.map((t) => [t.id, t.updatedAt]), selected?.id, channels, rights, d.until])
        )
        .digest('base64url')
      if (input.revision === revision) return { unchanged: true }
      return {
        revision,
        rights,
        until: d.until,
        task: selected ? snapshot(selected, rights, channels) : null,
        channels,
        tasks: tasks.map(({ id, title, orchestration: s }) => {
          const steps = s.plan?.nodes ?? []
          const done = steps.filter((n) => s.nodeStates?.[n.id]?.status === 'succeeded').length
          return {
            id,
            title,
            status: s.status,
            ...(steps.length && { progress: { done, total: steps.length } }),
          }
        }),
      }
    }
    if (url === '/sync') {
      const reply = serveSync()
      return reply.unchanged ? reply : phoneSnapshot.parse(reply)
    }
    if (typeof input.nonce !== 'string' || !/^[a-zA-Z0-9-]{12,64}$/.test(input.nonce))
      deny(400, '缺少操作编号')
    async function serveRequest() {
      const command = typeof input.command === 'string' ? input.command.trim() : ''
      const member = rights.member
      if (!member || !members().some((a) => a.id === member)) deny(403, '此设备未获下达需求授权或成员已停用')
      if (!command || command.length > 2000) deny(400, '请输入 1 到 2000 字的需求')
      const prior = d.requests.get(input.nonce)
      if (prior) {
        if (prior.command !== command) deny(409, '请重新提交')
        return { id: prior.id }
      }
      if (d.requests.size >= 8) deny(409, '本次配对已提交 8 条需求，请在桌面重新配对')
      const id = await submit(
        d,
        null,
        {
          idempotencyKey: input.nonce,
          command,
          title: `手机 · ${command.split(/\r?\n/)[0].slice(0, 48)}`,
          workspacePath: get(d.ids[0]).workspacePath,
          mode: 'single',
          singleAgent: member,
          budgets: { maxCalls: 1, maxWallMs: 300000 },
          approvalPolicy: { plan: 'required', merge: 'required' },
        },
        check
      )
      d.requests.set(input.nonce, { id, command })
      d.ids.push(id)
      for (const stream of d.streams) stream.sync()
      return { id }
    }
    if (url === '/request') {
      return await serveRequest()
    }
    async function serveAmend() {
      if (!d.ids.includes(input.id) || !rights.amend || rights.planOnly) deny(403, '未授权补充需求')
      const task = get(input.id)
      const { delivery, local, s } = validateAmendment(task, input)
      const id = await submit(
        d,
        task.id,
        {
          idempotencyKey: input.nonce,
          expectedUpdatedAt: task.updatedAt,
          note: input.note,
          ...(delivery && { subjectHash: s.subjectHash }),
          scope: local ? 'final' : 'all',
          maxCalls: task.orchestration.policy.budgets.maxCalls,
        },
        check,
        'amend'
      )
      return { id }
    }
    if (url === '/amend') {
      return await serveAmend()
    }
    if (!d.ids.includes(input.id) || !rights.approve) deny(403, '未授权此操作')
    const task = get(input.id),
      s = task.orchestration
    const gate = gateFor(s, rights)
    if (
      task.updatedAt !== input.updatedAt ||
      !gate ||
      input.gate !== gate.gate ||
      input.version !== s.planVersion ||
      !gate.digest ||
      input.digest !== gate.digest
    )
      deny(409, '审批版本或候选摘要已变化，请重新核对')
    if (!['approve', 'reject'].includes(input.decision)) deny(400, '请选择审批意见')
    // A remembered grant cannot accept or discard a delivery. A rejection
    // would also mutate the task, including when the delivery is text only.
    if (rights.planOnly && (gate.gate !== 'plan' || gate.reason)) deny(403, gate.reason || '请在桌面核对交付')
    if (gate.reason && input.decision === 'approve') deny(403, gate.reason)
    const binding =
      gate.gate === 'plan'
        ? { planVersion: s.planVersion, planHash: s.planHash }
        : { subjectHash: s.subjectHash }
    const id = await submit(
      d,
      task.id,
      {
        idempotencyKey: input.nonce,
        expectedUpdatedAt: task.updatedAt,
        gate: gate.gate,
        ...binding,
        decision: input.decision,
        note: clip(input.note),
      },
      check
    )
    return { id }
  }
  return remoteGate({
    ...options,
    perform,
    members,
    chat,
    async describe(id: string | undefined, channels: string[]) {
      await open()
      if (!chat.valid({ task: id, channels })) throw Error('共享范围无效，请重新选择')
      if (channels.length) await runtime.refresh()
      return { title: id ? get(id).title : `${channels.length} 个会话` }
    },
  })
}
