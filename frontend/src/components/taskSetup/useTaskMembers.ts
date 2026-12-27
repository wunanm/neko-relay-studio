import { useCallback } from 'react'
import { useOnChange } from '../../useOnChange'
import { catSeat } from '../../services/models'
import { useEffect, useRef, useState } from 'react'
import { useTaskMcp } from '../TaskMcp'
import { useTeamSettings } from '../TeamSetup'
import { core, nameOf, type Agent } from '../../services/core'
import { available, isCat, needsProbe } from './memberHealth'
import type { TaskInputs, ProjectPlan } from './useProjectPlan'
export function useTaskMembers(input: TaskInputs, projectPlan: ProjectPlan) {
  const { enabled, type, workspace, firstMember, firstPage, remoteWorker, channelId, channelAgents } = input
  const {
    textOnly,
    smart,
    excluded,
    setExcluded,
    strategy,
    files,
    setFiles,
    discover,
    exclude,
    excludePaths,
    changes,
    setChanges,
    setSecond,
    setRefs,
    setTestFile,
    setAcceptance,
    setAutoWrite,
    engineering,
    setNative,
    exploring,
    native,
    selectedOps,
    memory,
    runtime,
    selectTarget,
    visual,
    automation,
    dual,
  } = projectPlan
  const [agents, setAgents] = useState<Agent[]>()
  const [coreOnly, setCoreOnly] = useState(false)
  const [allowSubtasks, setAllowSubtasks] = useState(false)
  const [peers, choosePeers] = useState<string[]>([])
  const [peerCap, setPeerCap] = useState(2)
  const [fileDrafts, permitFiles] = useState(false)
  const [error, setError] = useState('')
  const [author, setAuthor] = useState(firstMember ?? '')
  const [critic, setCritic] = useState('')
  const [rework, setRework] = useState(false)
  const [integrationLimit, setIntegrationLimit] = useState('64000')
  const [cost, setCost] = useState('0.10')
  const request = useRef<{ signature: string; key: string } | undefined>(undefined)

  useEffect(() => {
    if (!enabled) return
    let stale = false
    setError('')
    setAgents(undefined)
    core
      .registry()
      .then(async (list) => {
        if (stale) return
        setCoreOnly(!!list.features?.coreOnly)
        setAllowSubtasks(!!list.features?.subtasks)
        setExcluded(list.agents.filter((a) => a.explicit).map((a) => a.agentId))
        const checking = list.agents.some(
          (a) =>
            needsProbe(a) && (!a.health?.checkedAt || Date.now() - Date.parse(a.health.checkedAt) >= 60000)
        )
        if (!checking) return setAgents(list.agents)
        // Keep Codex and Bailian selectable while agy reads the shared quota.
        setAgents(list.agents.map((a) => (needsProbe(a) ? { ...a, health: { status: 'checking' } } : a)))
        const fresh = await core.registry(true)
        if (!stale) setAgents(fresh.agents)
      })
      .catch((e) => {
        if (stale) return
        setAgents((prev) =>
          prev?.map((a) =>
            needsProbe(a)
              ? {
                  ...a,
                  health: {
                    status: 'unavailable',
                    reason: isCat(a) ? 'NEKO_QUOTA_UNKNOWN' : 'CLI_NOT_READY',
                  },
                }
              : a
          )
        )
        setError(e.message)
      })
    return () => {
      stale = true
    }
  }, [enabled, setExcluded])

  // This form can approve a local price quote, but cannot attest a cap at
  // a remote provider. Keep consultation/relay independent of task grants.
  const capped = agents?.filter(
    (a) => a.requiresSpendCap && (!channelId || channelAgents?.includes(a.agentId))
  )
  const capNotice = capped?.length
    ? `${capped.map((a) => a.displayName ?? nameOf(a.agentId)).join('、')} 可在会话中使用。此处无法核验费用上限，暂不参与任务。`
    : ''
  const roster: Agent[] = (agents ?? []).filter((a) => !a.requiresSpendCap)
  const handleSingle = () => {
    for (const agentId of channelAgents ?? []) {
      if (agentId.startsWith('neko:claude-') && !roster.some((a) => a.agentId === agentId))
        roster.push({
          agentId,
          modelId: agentId.slice(5),
          displayName: '小克 · Antigravity',
          health: { status: 'available' },
        })
    }
  }
  const matchesAgentsChannelIdSingle = () => agents && channelId && (type === 'single' || type === 'dual')
  if (matchesAgentsChannelIdSingle()) {
    handleSingle()
  }
  const options = roster
    .filter(
      (a) =>
        (!channelId ||
          (channelAgents?.includes(a.agentId) &&
            (!a.agentId.startsWith('neko:claude-') || type === 'single' || type === 'dual'))) &&
        (available(a) || isCat(a))
    )
    .map((a) =>
      channelId
        ? {
            ...a,
            displayName:
              { codex: '小龙 · Codex', claude: '小克 · Claude Code', dsh: '大肥鱼 · 百炼' }[a.agentId] ??
              (a.agentId.startsWith('neko:claude-')
                ? '小克 · Antigravity'
                : isCat(a)
                  ? `猫猫 · ${nameOf(a.agentId)}`
                  : a.displayName),
          }
        : a
    )
  const [tiers, setTiers] = useState<Record<string, string>>({})
  const cats = options.filter(isCat)
  const tierFor = (seat: string) => {
    const ids = cats.filter((a) => available(a) && catSeat(a.agentId) === seat).map((a) => a.agentId)
    // Never substitute a different tier for an explicit choice.
    return (
      tiers[seat] ??
      (firstMember && catSeat(firstMember) === seat
        ? firstMember
        : ids.includes(`${seat}-medium`)
          ? `${seat}-medium`
          : (ids[0] ?? `${seat}-medium`))
    )
  }
  const eligible = options.filter(available).filter((a) => {
    const seat = catSeat(a.agentId)
    return seat === a.agentId || a.agentId === tierFor(seat)
  })
  const selected = options.filter(available).find((a) => a.agentId === author)
  const matchesPrimary = () =>
    selected ??
    (firstMember && !smart
      ? undefined
      : channelId
        ? channelAgents?.map((id) => eligible.find((a) => a.agentId === id)).find(Boolean)
        : (eligible.find((a) => a.agentId === 'dsh') ?? eligible[0]))
  const primary = matchesPrimary()
  const reviewers = options.filter((a) => catSeat(a.agentId) !== catSeat(primary?.agentId ?? ''))
  const secondary = reviewers.find((a) => available(a) && a.agentId === critic) ?? reviewers.find(available)
  const team = useTeamSettings(
    smart && enabled,
    eligible,
    excluded,
    setExcluded,
    engineering,
    visual,
    textOnly
  )
  const candidates = eligible.filter((a) => team.pool.includes(a.agentId))
  const pool = smart ? candidates : [primary, ...(dual ? [secondary] : [])].filter((a): a is Agent => !!a)
  const external = pool.filter((a) => a.explicit)
  const priced = pool.filter((a) => a.priced)
  const hasPriced = priced.length > 0
  const unpriced = pool.some((a) => a.metered && !a.priced)
  const costLabel =
    priced.length === 1
      ? priced[0].agentId === 'dsh'
        ? '百炼'
        : priced[0].displayName || nameOf(priced[0].agentId)
      : priced.length
        ? '已定价成员合计'
        : ''
  const [permitted, confirm] = useState('')
  useOnChange(
    [workspace],
    useCallback(() => {
      discover(false)
      excludePaths('')
      setChanges('')
      setFiles(firstPage ? 'neko-todo.html' : '')
      setRefs('')
      setSecond('')
      setTestFile('')
      confirm('')
    }, [firstPage, setSecond, setChanges, excludePaths, setTestFile, discover, setRefs, setFiles])
  )
  useOnChange(
    [type, enabled, workspace, strategy],
    useCallback(() => {
      discover(false)
      confirm('')
      setNative(false)
      setAutoWrite(false)
      setAcceptance('manual')
      selectTarget(undefined)
      request.current = undefined
    }, [setNative, selectTarget, setAutoWrite, setAcceptance, discover])
  )
  const binding = JSON.stringify([
    type,
    workspace,
    external.map((a) => [a.agentId, a.modelId, a.acpBinding]),
    memory.selection,
    cost,
  ])
  const hasFish = pool.some((a) => a.agentId === 'dsh')
  const mcp = useTaskMcp(native && hasFish, workspace)
  const resolvePeerChoices = () =>
    smart &&
    allowSubtasks &&
    candidates.some((a) => a.agentId === 'codex' && !team.settings.alternates.includes('codex'))
      ? candidates.filter(
          (a) =>
            a.agentId !== 'codex' &&
            available(a) &&
            !team.settings.alternates.includes(a.agentId) &&
            team.settings.roles[a.agentId] !== 'reviewer'
        )
      : []
  const peerChoices = resolvePeerChoices()
  const peerScope = JSON.stringify([
    workspace,
    type,
    textOnly,
    engineering,
    native,
    exploring,
    team.settings,
    team.pool,
    peerChoices.map((a) => a.agentId),
  ])
  const matchesDraftsAvailable = () =>
    !textOnly &&
    engineering &&
    !selectedOps.length &&
    !runtime.live &&
    (exploring || !automation?.autoDeliver)
  const draftsAvailable = matchesDraftsAvailable()
  useOnChange(
    [peerScope],
    useCallback(() => {
      choosePeers([])
    }, [])
  )
  useOnChange(
    [peerScope, draftsAvailable, peers, files, changes, exclude],
    useCallback(() => {
      permitFiles(false)
    }, [])
  )
  const permittedPeers = peerChoices.filter((a) => peers.includes(a.agentId)).map((a) => a.agentId)
  const subtasks = permittedPeers.length
    ? {
        members: permittedPeers,
        ...(draftsAvailable && fileDrafts && { fileDrafts: true }),
        max: peerCap,
        parallel: Math.min(2, peerCap, permittedPeers.length),
      }
    : undefined
  const resolveWarning = () =>
    !agents
      ? error || '正在读取可用成员…'
      : !primary
        ? firstMember
          ? '选中的示例成员暂不可用，请返回成员中心确认连接或重新选择。'
          : '还没有可用成员，请检查本机模型或账号配置。'
        : dual && !secondary
          ? '双人协作需要两位可用成员，可以先选单人执行。'
          : ''
  const warning = !enabled ? '请先连接本地后端。' : resolveWarning()

  const basis = primary?.health?.checkedAt
    ? `状态检查 ${new Date(primary.health.checkedAt).toLocaleString()}`
    : '已加入候选 · 尚无检查时间'
  const [reviewFirst, setReviewFirst] = useState(false)
  const launchAvailable = !!(
    window.desktopAPI?.isDesktop &&
    window.desktopAPI.project &&
    !remoteWorker &&
    !firstPage &&
    !unpriced &&
    external.every((a) => a.priced) &&
    (!mcp.value || !!mcp.value.queries?.length) &&
    !mcp.problem &&
    !projectPlan.pytest &&
    !projectPlan.projectTests &&
    !runtime.live &&
    !subtasks &&
    !automation?.autoDeliver
  )
  const launch = launchAvailable && !reviewFirst
  const direct =
    !launchAvailable &&
    !channelId &&
    !remoteWorker &&
    type === 'single' &&
    !!primary &&
    !hasPriced &&
    !unpriced &&
    !external.length &&
    !memory.selection
  const chosen = smart ? pool.filter((a) => !team.settings.alternates.includes(a.agentId)) : pool
  return {
    agents,
    capNotice,
    coreOnly,
    peers,
    choosePeers,
    peerCap,
    setPeerCap,
    fileDrafts,
    permitFiles,
    author,
    setAuthor,
    critic,
    setCritic,
    rework,
    setRework,
    integrationLimit,
    setIntegrationLimit,
    cost,
    setCost,
    request,
    options,
    tiers,
    setTiers,
    cats,
    tierFor,
    primary,
    reviewers,
    secondary,
    team,
    external,
    permitted,
    confirm,
    binding,
    hasFish,
    hasPriced,
    costLabel,
    unpriced,
    mcp,
    peerChoices,
    draftsAvailable,
    permittedPeers,
    subtasks,
    warning,
    basis,
    launchAvailable,
    launch,
    reviewFirst,
    setReviewFirst,
    direct,
    chosen,
  }
}
