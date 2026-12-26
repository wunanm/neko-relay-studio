import { uiPreferences } from '../services/uiPreferences'
import { useCallback } from 'react'
import { useOnChange } from '../useOnChange'
import { usage, callUsage } from './usageStatus'
import { ask } from './interaction'
import { rememberHistory } from '../services/terminalPosition'
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronRight, FileDiff, TerminalSquare, ArrowDown, Timer } from 'lucide-react'
import type { RelayTask } from '../types/relay'
import type { CoreView } from './CoreDesk'
import {
  coreLabel,
  revisionTitle,
  revisionCause,
  nameOf,
  workQueue,
  toolTitle,
  stepTitle,
  reasons,
  type Task,
  type Entry,
} from '../services/core'
import { TerminalHistory } from './TerminalHistory'
import { Watch } from './Watch'
import { operation } from '../services/observe'
import { relayApi } from '../services/api'
import { SpeakerAvatar } from './NekoIcons'
import './CoreWorkbench.css'

const Shell = lazy(() => import('./InteractiveShell').then((m) => ({ default: m.InteractiveShell })))
type State = Task['orchestration']
const number = (value?: number | null) => (value == null ? '未知' : value.toLocaleString('zh-CN'))
const meanings: Record<string, string> = {
  create: '创建任务',
  approval: '审批',
  pause: '暂停',
  resume: '继续执行',
  cancel: '取消任务',
  recovery: '重启恢复',
  amend: '补充需求',
  recover: '恢复执行',
  replan: '修订计划',
  select: '选定方案',
  test: '发起验收',
  tested: '验收结束',
  retest: '再次验收',
  accountVerified: '账号已核验',
  result: '收到执行结果',
  providerRequest: '已收到请求编号',
  providerReceipt: '已核对回执',
  passed: '已通过',
  not_run: '未执行',
  planningResult: '收到计划',
  planReady: '计划已生成',
  verification: '核验交付',
  grants: '更新授权',
  revoke: '撤销授权',
  offline: '网络中断',
  reconcile: '核对用量',
  settlementOverdue: '回执超时',
  executionError: '执行异常',
  progress: '更新进度',
  started: '开始执行',
  planningStarted: '开始规划',
  reserved: '预留资源',
  planningReserved: '预留规划资源',
  execution: '执行',
  planner: '规划',
  plan_repair: '修正规划',
  review: '独立审查',
  visual_review: '视觉验收',
  pending: '等待执行',
  succeeded: '成功',
  not_started: '未发出',
  unknown: '结果待核对',
  running: '执行中',
}
const phrase = (key: string) => meanings[key] ?? coreLabel(key)
const time = (at: string) => new Date(at).toLocaleTimeString('zh-CN', { hour12: false })
const nodeOwner = (s: State, node: NonNullable<State['plan']>['nodes'][number]) =>
  s.handoffs?.[node.id]?.to ??
  s.assignments?.[node.id] ??
  node.selection?.pinned ??
  s.selection.candidates?.[0]
export const agentNames = (s: State) => [
  ...new Set(
    [
      ...s.invocations.map((c) => c.agentId),
      ...(s.plan?.nodes.map((n) => nodeOwner(s, n)) ?? []),
      ...(s.planning?.team?.members ?? []),
    ].filter((id): id is string => !!id)
  ),
]

// The existing chat only receives workbench fields. It never changes the Core task.
export function discussionTask(task: Task): RelayTask {
  const { id, title, command, workspacePath, createdAt, updatedAt } = task
  return {
    id,
    title,
    command,
    workspacePath,
    createdAt,
    updatedAt,
    stage: task.stage,
    collaborationRecords: task.collaborationRecords,
    handoffMode: 'gate',
    needsFrontend: false,
    gptTarget: 'codex',
    reviewChecklist: [],
    nekoSummary: '',
    gptSummary: '',
    handoffPrompt: '',
    artifacts: [],
    timeline: timeline(task, [], true).map((row) => ({
      id: row.key,
      timestamp: row.at,
      actor: 'system',
      member: row.member,
      title: row.label,
      detail: [row.paths?.length ? `文件 · ${row.paths.join('、')}` : null, row.detail, row.text]
        .filter(Boolean)
        .join(' · '),
    })),
  }
}

export function CorePulse({
  view,
  showLog,
  showLedger,
}: {
  view: CoreView
  showLedger: () => void
  showLog: () => void
}) {
  const { task, ledger, selectMember } = view
  const s = task.orchestration
  const members = agentNames(s)
  const planner = [...s.invocations].reverse().find((c) => c.kind === 'planner' || c.kind === 'plan_repair')
  const active = [...new Set(s.invocations.filter((c) => c.status === 'running').map((c) => c.agentId))]
  const u = usage(s.invocations, ledger)
  const { next, waiting, queued } = workQueue(s)
  const ready = [...new Set(next.map((n) => nodeOwner(s, n)).filter((id): id is string => !!id))]
  const hints = [
    ready.length > 0 && `下一步 · ${ready.map(nameOf).join('、')}`,
    queued.length > 0 && `${queued.length} 步排队中`,
    waiting.length > 0 && `${waiting.length} 步等待前置结果`,
  ].filter(Boolean)
  const reason = s.blockedReason ?? s.failureReason
  const fileConflict = !!task.replan?.changed.length && !task.writebackIssue && !task.workspaceError
  const live = view.observation === 'live'
  const status =
    view.observation !== 'live'
      ? {
          retry: '观测连接中断 · 自动重连中',
          sync: '已连接 · 正在同步记录',
          stale: '暂未取到快照 · 正在重试',
        }[view.observation]
      : active.length
        ? `${active.map(nameOf).join('、')} 正在执行`
        : fileConflict
          ? `先核对项目文件 · ${coreLabel(s.status)}`
          : coreLabel(s.status) + (reason ? ` · ${reasons[reason] ?? reason}` : '')
  return (
    <div className="core-pulse" data-observation={view.observation}>
      <div className="cp-members">
        {members.map((id) => (
          <button
            key={id}
            type="button"
            title={`查看${nameOf(id)}的执行记录`}
            aria-label={`查看${nameOf(id)}的执行记录`}
            className={live && active.includes(id) ? 'is-running' : ''}
            onClick={() => {
              selectMember(id)
              showLog()
            }}
          >
            <SpeakerAvatar speaker={id} interactive={false} size={26} working={live && active.includes(id)} />
          </button>
        ))}
      </div>
      <div className="cp-now" aria-live="polite" aria-atomic="true">
        <strong>{status}</strong>
        {!live && <span>显示上次记录，恢复连接后核对任务状态</span>}
        {live && planner && (
          <span title="成员提出计划，Neko 按候选、职责和可用额度分配执行">
            {nameOf(planner.agentId)} 规划 · Neko 调度
          </span>
        )}
        {live && hints.length > 0 && !['cancelled', 'failed', 'completed', 'rejected'].includes(s.status) && (
          <span>{hints.join(' · ')}</span>
        )}
      </div>
      <button
        type="button"
        className="cp-cost"
        title={u.detail}
        onClick={() => {
          selectMember('')
          showLog()
        }}
      >
        {s.invocations.length ? (
          <>
            <span>{s.invocations.length} 次调用</span>
            <span>
              缓存命中 <b>{u.rate}</b>
              {u.partial && `（覆盖 ${u.coverage}）`}
            </span>
          </>
        ) : (
          <span>执行记录</span>
        )}
        <ChevronRight size={14} />
      </button>
      {!!s.invocations.length && (
        <button
          type="button"
          className="cp-cost cp-receipt"
          title={`查看资源账本 · ${u.detail}`}
          onClick={showLedger}
        >
          {u.tokens === '未知' ? '用量未知' : `已知 ${u.tokens} Token`}（{u.counted}/{s.invocations.length}）
          {u.unknown > 0 && (
            <strong>
              {u.unknown} 笔待核对{u.missing ? ` · ${u.missing} 笔缺用量` : ''}
            </strong>
          )}
        </button>
      )}
    </div>
  )
}

type Row = {
  key: string
  nodeId?: string
  attemptId?: string
  at: string
  member?: string
  label: string
  text?: string
  failed?: boolean
  paths?: string[]
  detail?: string
  summary?: string
}
const duration = (start?: string, end?: string) =>
  !start || !end ? '' : ` · ${Math.max(0, (Date.parse(end) - Date.parse(start)) / 1000).toFixed(1)} 秒`
function timeline(task: Task, ledger: Entry[], compact = false) {
  const s = task.orchestration
  const rows: Row[] = []
  const entries = new Map(ledger.map((e) => [e.invocationId, e]))
  for (const r of s.revisionHistory ?? []) {
    const paths = r.rerun.flatMap((id) => s.plan?.nodes.find((n) => n.id === id)?.writeScope ?? [])
    rows.push({
      key: `revision-${r.at}`,
      at: r.at,
      label: revisionTitle(r),
      text: revisionCause(r.reason),
      paths,
      detail: r.feedback,
    })
  }
  for (const e of s.events ?? []) {
    if (e.kind === 'continuationProposed') continue
    if (
      [
        'started',
        'reserved',
        'planningStarted',
        'planningReserved',
        'planningReservation',
        'result',
        'accountVerified',
        'providerRequest',
        'providerReceipt',
        'progress',
      ].includes(e.kind)
    )
      continue
    rows.push({
      key: e.id,
      at: e.at,
      label: (e.actor?.startsWith('phone:') ? '手机 · ' : '') + phrase(e.kind),
      text: `${coreLabel(e.payload.status)} · v${e.planVersion}`,
    })
  }
  for (const [id, h] of Object.entries(s.handoffs ?? {})) {
    rows.push({
      key: `h${id}`,
      at: h.at,
      member: h.to,
      label: `接手 ${nameOf(h.from)} 的工作`,
      text: reasons[h.reason] ?? h.reason,
    })
  }
  s.invocations.forEach((c) => {
    const entry = entries.get(c.id)
    const node = s.plan?.nodes.find((n) => n.id === c.nodeId)
    const attempt = s.attempts.find((a) => a.id === c.attemptId)
    const role =
      phrase(c.kind) +
      (c.retryReason ? ' · 恢复重试' : '') +
      (c.repairRound ? ` · 返工 ${c.repairRound}` : '')
    const u = callUsage(c, entry)
    const quota = c.quota?.remaining ?? c.quotaRemaining
    const effort =
      c.effort &&
      (({ low: '低', medium: '中', high: '高', xhigh: '超高' } as Record<string, string>)[c.effort] ??
        c.effort)
    const resolveModel = () => [
      entry?.modelId ?? c.modelId,
      c.imageCount ? `图片 × ${c.imageCount}` : '',
      c.skills?.length ? `技能 ${c.skills.join('、')}` : '',
      effort && `思考${effort}`,
      stepTitle(c.nodeId),
      c.planVersion && `v${c.planVersion}`,
      quota != null && `额度 ${quota}%`,
    ]
    const model = resolveModel().filter(Boolean).join(' · ')
    const decision = s.decisions?.find((d) => d.nodeId === c.nodeId && d.agentId === c.agentId)
    const start = c.startedAt
    if (start && (!compact || !c.endedAt))
      rows.push({
        key: c.id,
        nodeId: c.nodeId,
        at: start,
        member: c.agentId,
        label: `开始${role}`,
        text: model,
        detail: decision?.reasons?.join(' · '),
        summary: c.publicSummary,
      })
    if (!compact)
      c.activity?.forEach((e, i) => {
        rows.push({
          key: `${c.id}-activity-${i}`,
          at: e.at,
          nodeId: c.nodeId,
          member: c.agentId,
          label: operation(e),
          failed: e.status === 'failed',
          text: e.status === 'completed' ? '已完成' : phrase(e.status),
        })
      })
    if (!c.endedAt) {
      if (!compact && c.status === 'unknown')
        rows.push({
          key: `${c.id}-gap`,
          at: c.startedAt ?? task.updatedAt,
          member: c.agentId,
          nodeId: c.nodeId,
          label: '调用结果未确认',
          text: '连接中断，部分流式记录可能缺失。请在进度中核对回执。',
          failed: true,
        })
      return
    }
    const paths = attempt?.checks?.map((check) => check.file) ?? []
    if (
      !c.tool &&
      !paths.length &&
      !s.replans?.length &&
      c.status === 'succeeded' &&
      node &&
      nodeOwner(s, node) === c.agentId
    ) {
      paths.push(...node.writeScope)
    }
    const verified = attempt?.files
      ? Object.keys(attempt.files)
      : paths.filter((p) => Object.hasOwn(s.documents ?? {}, p))
    const reason = c.validationError ?? c.reason
    const why = reason && (reasons[reason] ?? reason)
    const review = s.reviews?.find((r) => r.invocationId === c.id)
    const matchesOutput = () =>
      review?.reason ??
      (['planner', 'plan_repair'].includes(c.kind) && !reason
        ? s.planning?.why
        : c.kind === 'visual_review' && s.testResult?.visual?.invocationId === c.id
          ? [s.testResult.visual.desktop, s.testResult.visual.mobile].filter(Boolean).join(' ')
          : undefined)
    const output = matchesOutput()
    const resolveCost = () =>
      entry?.billedCny != null
        ? ` · 实扣 ¥${entry.billedCny}`
        : entry?.estimatedCny != null
          ? ` · 预估 ¥${entry.estimatedCny}`
          : ' · 费用未知'
    const cost = resolveCost()
    const resolveLabel = () =>
      c.tool
        ? `工具 · ${toolTitle(c.tool)}`
        : `${role} · ${c.validationError ? '计划校验未通过' : phrase(c.status)}`
    const resolveDetail = () =>
      c.tool
        ? c.tool.detail
        : (output ??
          (c.status === 'unknown'
            ? '调用结果未确认，部分流式记录可能缺失。'
            : node && !(compact && verified.length) && !s.replans?.length
              ? node.goal
              : undefined))
    rows.push({
      key: `${c.id}-end`,
      nodeId: c.nodeId,
      attemptId: attempt?.files ? attempt.id : undefined,
      at: c.endedAt,
      member: c.agentId,
      label: resolveLabel() + duration(start, c.endedAt),
      failed: !!c.validationError || ['failed', 'unknown'].includes(c.status),
      text:
        (why ? `${why} · ` : '') +
        ('输入 ' +
          number(u.input) +
          ' · 输出 ' +
          number(u.output) +
          ' · 缓存 ' +
          number(u.cached) +
          ' · 命中率 ' +
          usage([c], ledger).rate +
          cost),
      detail: resolveDetail(),
      paths: verified,
    })
  })
  return rows.sort((a, b) => a.at.localeCompare(b.at))
}

export function CoreTerminal({
  view,
  online,
  openDiff,
  openFile,
  openEvidence,
}: {
  view: CoreView
  online: boolean
  openDiff: (path: string, attemptId?: string) => void
  openFile: (path: string) => void
  openEvidence: () => void
}) {
  const { task, ledger, member, selectMember } = view
  const s = task.orchestration
  const [error, fail] = useState('')
  const stored = uiPreferences.getItem(`neko:history:${task.id}`)
  const [mode, change] = useState(view.position.terminal ?? (stored ? 'history' : 'watch'))
  const [dual, split] = useState(view.position.splitShell ?? false)
  const shell = mode === 'shell'
  const [tabs, setTabs] = useState(view.position.shellTabs ?? [0])
  const [active, setActive] = useState(view.position.activeShell ?? 0)
  const activate = (value: number) => {
    view.position.activeShell = value
    setActive(value)
  }
  const add = () => {
    const slot = [0, 1, 2, 3, 4, 5].find((i) => !tabs.includes(i))
    if (slot === undefined) return
    view.position.shellTabs = [...tabs, slot]
    setTabs(view.position.shellTabs)
    activate(slot)
  }
  const side = tabs.find((slot) => slot !== active)
  async function closeTab() {
    if (tabs.length < 2 || !(await ask(`结束终端 ${active + 1} 的进程并关闭标签？`))) return
    try {
      const api = window.desktopAPI?.terminal
      if (!api) return
      const session = await api({ id: task.id, slot: active, op: 'attach' })
      await api({ id: task.id, slot: active, op: 'stop', sessionId: session?.sessionId })
      const next = tabs.filter((slot) => slot !== active)
      view.position.shellTabs = next
      setTabs(view.position.shellTabs)
      activate(next[0])
      if (next.length < 2) {
        view.position.splitShell = false
        split(false)
      }
    } catch (e) {
      fail((e as Error).message)
    }
  }
  const chooseHistory = (id: string) => {
    view.position.historyCall = id
    rememberHistory(task.id, id || 'latest')
  }
  const switchTo = (next: typeof mode) => {
    if (next === 'history') chooseHistory(view.position.historyCall ?? '')
    else rememberHistory(task.id, '')
    view.position.terminal = next
    change(next)
  }
  const [paused, pause] = useState(view.position.log != null)
  const [previews, setPreviews] = useState<Record<string, string>>({})
  useEffect(() => {
    function receive(event: Event) {
      const { taskId, invocationId, summary } = (event as CustomEvent).detail
      if (taskId === task.id) setPreviews((prev) => ({ ...prev, [invocationId]: summary }))
    }
    window.addEventListener('neko:call-summary', receive)
    return () => window.removeEventListener('neko:call-summary', receive)
  }, [task.id])
  const log = useRef<HTMLDivElement>(null)
  const [step, setStep] = useState(view.position.step ?? '')
  const lastMember = useRef(member)
  const byMember = s.invocations.filter((c) => !member || c.agentId === member)
  const steps = [...new Set(byMember.map((c) => c.nodeId))]
  const rows = useMemo(
    () =>
      timeline(task, ledger).filter((r) => (!member || r.member === member) && (!step || r.nodeId === step)),
    [task, ledger, member, step]
  )
  const calls = byMember.filter((c) => !step || c.nodeId === step)
  const u = usage(calls, ledger)
  const files = Object.keys((s.project && s.documents) || {}).filter(
    (path) => !member || s.plan?.nodes.some((n) => nodeOwner(s, n) === member && n.writeScope.includes(path))
  )
  useEffect(() => {
    if (member !== lastMember.current) {
      lastMember.current = member
      pause(false)
      setStep('')
    }
  }, [member])
  useEffect(() => {
    if (!shell && log.current && view.position.log != null) log.current.scrollTop = view.position.log
  }, [shell, view.position])
  useOnChange(
    [mode, member, rows.length, task.updatedAt, previews],
    useCallback(() => {
      const el = log.current
      if (el && !paused) el.scrollTop = el.scrollHeight
    }, [paused])
  )
  return (
    <section className="pane-fill core-terminal" aria-label="协作终端">
      <div className="ct-filters ct-mode">
        <button type="button" aria-pressed={mode === 'watch'} onClick={() => switchTo('watch')}>
          并行观测
        </button>
        <button type="button" aria-pressed={mode === 'history'} onClick={() => switchTo('history')}>
          终端历史
        </button>
        <button type="button" aria-pressed={mode === 'log'} onClick={() => switchTo('log')}>
          执行记录
        </button>
        {window.desktopAPI?.terminal && (
          <button type="button" aria-pressed={shell} onClick={() => switchTo('shell')}>
            交互终端
          </button>
        )}
        {shell && (
          <button
            type="button"
            className="wc-dual"
            aria-pressed={dual}
            onClick={() => {
              if (!dual && tabs.length === 1) {
                view.position.shellTabs = [...tabs, active === 0 ? 1 : 0]
                setTabs(view.position.shellTabs)
              }
              view.position.splitShell = !dual
              split(!dual)
            }}
          >
            {dual ? '收起并排' : '并排新终端'}
          </button>
        )}
      </div>
      {shell && (
        <fieldset className="ct-filters ct-mode" aria-label="任务终端标签">
          {tabs.map((slot) => (
            <button type="button" key={slot} aria-pressed={active === slot} onClick={() => activate(slot)}>
              终端 {slot + 1}
            </button>
          ))}
          <button type="button" disabled={tabs.length >= 6} onClick={add}>
            ＋ 新终端
          </button>
          {tabs.length > 1 && (
            <button type="button" onClick={() => void closeTab()}>
              关闭当前
            </button>
          )}
        </fieldset>
      )}
      {mode === 'history' ? (
        <TerminalHistory
          task={task}
          live={view.observation === 'live'}
          initial={view.position.historyCall ?? stored ?? undefined}
          select={chooseHistory}
        />
      ) : mode === 'watch' ? (
        <Watch
          history={(id) => {
            chooseHistory(id)
            switchTo('history')
          }}
          task={task}
          online={view.observation === 'live'}
          members={agentNames(s)}
          member={view.position.focus ?? ''}
          step={view.position.step}
          openDiff={openDiff}
          previews={previews}
        />
      ) : shell ? (
        <Suspense fallback={<small>正在打开终端…</small>}>
          <div className="wc-host">
            {[active, ...(dual && side !== undefined ? [side] : [])].map((slot) => (
              <Shell
                key={`${task.id}:${slot}`}
                id={task.id}
                slot={slot}
                cwd={task.workspacePath}
                completed={s.status === 'completed'}
                targets={s.invocations
                  .filter((c) => c.native?.checkpointId && ['succeeded', 'failed'].includes(c.status))
                  .map((c) => ({
                    id: c.id,
                    label: `${nameOf(c.agentId)} · ${stepTitle(c.nodeId)} · r${c.native?.revision}`,
                  }))}
              />
            ))}
          </div>
        </Suspense>
      ) : (
        <>
          <div className="ct-toolbar">
            <fieldset className="ct-filters" aria-label="按成员查看">
              {['', ...agentNames(s)].map((id) => (
                <button type="button" aria-pressed={id === member} key={id} onClick={() => selectMember(id)}>
                  {id ? nameOf(id) : '全部'}
                </button>
              ))}
            </fieldset>
            <button
              className="btn-orca"
              type="button"
              disabled={!online}
              onClick={async () => {
                fail('')
                try {
                  await relayApi.openInLocalSystem(online, task.id, { mode: 'terminal', laneId: null })
                } catch (e) {
                  fail(e instanceof Error ? e.message : '无法打开本地终端')
                }
              }}
            >
              <TerminalSquare size={14} />
              打开本地终端
            </button>
          </div>
          {steps.length > 1 && (
            <fieldset className="ct-filters ct-steps" aria-label="按步骤查看">
              {['', ...steps].map((id) => (
                <button
                  type="button"
                  key={id}
                  aria-pressed={step === id}
                  onClick={() => {
                    view.position.step = id
                    view.position.log = undefined
                    pause(false)
                    setStep(id)
                  }}
                  title={s.plan?.nodes.find((n) => n.id === id)?.goal}
                >
                  {id ? stepTitle(id) : '全部步骤'}
                </button>
              ))}
            </fieldset>
          )}
          <div className="ct-meta">
            <Timer size={13} />
            {u.detail}
          </div>
          {error && <p role="alert">{error}</p>}
          <div
            className="ct-stream"
            ref={log}
            role="log"
            aria-label="执行时间线"
            onScroll={(e) => {
              const el = e.currentTarget
              const manual = el.scrollHeight - el.scrollTop - el.clientHeight > 48
              view.position.log = manual ? el.scrollTop : undefined
              pause(manual)
            }}
          >
            {!rows.length && <p>暂无执行记录</p>}
            {rows.map((row) => (
              <div key={row.key} className={`ct-row${row.failed ? ' ct-error' : ''}`}>
                <time title={new Date(row.at).toLocaleString('zh-CN')}>{time(row.at)}</time>
                <div>
                  <strong>{row.member ? nameOf(row.member) : 'Neko'}</strong> {row.label}
                  {row.text && <span>{row.text}</span>}
                  {row.detail && <p>{row.detail}</p>}
                  {(row.summary || previews[row.key]) && <p>思考摘要 · {row.summary || previews[row.key]}</p>}
                  {row.paths?.map((path) => (
                    <button type="button" key={path} onClick={() => openDiff(path, row.attemptId)}>
                      {path} · Diff
                    </button>
                  ))}
                </div>
              </div>
            ))}
            {!member &&
              !step &&
              s.evidence
                .filter((e) => e.detail || e.exitCode != null)
                .map((e) => (
                  <details key={e.id} className="ct-check">
                    <summary>
                      {e.gateId ?? '验收'} · {phrase(e.status)}
                      {e.exitCode != null && ` · 退出码 ${e.exitCode}`}
                      {e.validity === 'invalidated' && ' · 旧版本'}
                    </summary>
                    <pre>{e.detail}</pre>
                  </details>
                ))}
          </div>
          {paused && (
            <button type="button" className="ct-end btn-orca" onClick={() => pause(false)}>
              <ArrowDown size={13} />
              最新记录
            </button>
          )}
          {files.length > 0 && (
            <div className="ct-files">
              <FileDiff size={14} />
              {files.map((path) => (
                <span key={path}>
                  <button type="button" onClick={() => openDiff(path)}>
                    {path}
                  </button>
                  <button type="button" title={`打开工作区文件 ${path}`} onClick={() => openFile(path)}>
                    打开文件
                  </button>
                </span>
              ))}
            </div>
          )}
          {s.evidence.some((e) => e.screenshots?.length) && (
            <button className="btn-orca" type="button" onClick={openEvidence}>
              查看页面验收截图
            </button>
          )}
        </>
      )}
    </section>
  )
}
