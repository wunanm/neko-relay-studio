import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { agents } from '../discovery.mts'
import type { Transcript } from '../shared/acpTransport.mts'
import type { AccountBinding } from '../shared/driver.mjs'
import { consultWithCatalog } from './catalogFailure.mts'
import {
  type AgUsage,
  type CatalogRow,
  catModels,
  nekoQuotaDetailed,
  providerFailure,
  runNeko,
} from './cli.mts'
import { catVariants } from './models.mts'
import { createStandby } from './standby.mts'

type Session = NonNullable<Parameters<typeof runNeko>[0]['native']> & {
  workspacePath: string
  totals?: AgUsage
  hostProjectChecks?: boolean
  hostPythonChecks?: boolean
  markupPatch?: boolean
  assembly?: boolean
  parallelAuthor?: boolean
  markupOnly?: boolean
  interrupted?: boolean
}
type ReviewOptions = {
  kind?: string
  effectivePermissions?: { exec?: string; toolClasses?: string[] }
  images?: string[]
  orchestrationMcp?: object
}
type AgentRequest = ReviewOptions & {
  prompt: string
  bindAccount: (account: AccountBinding) => boolean
  signal?: AbortSignal
  onDelta?: (chunk: object) => void
  onProviderProgress?: (stage: string) => void
  conversationScope?: string
  seatScope?: string
  conversationChain?: Transcript
  directScope?: string
}
type NativeInput = Pick<AgentRequest, 'prompt' | 'signal' | 'bindAccount'> & { native: Session }
type UsageSource = Pick<Session, 'threadId' | 'totals'>
type Windows = ReturnType<typeof geminiQuota>['windows']
function geminiQuota(text: string) {
  const windows = text.split('\n').flatMap((line) => {
    const [group, period, value, resetsAt] = line.split('\t')
    if (group !== 'Gemini Models' || !/^\d+(\.\d+)?%$/.test(value)) return []
    return [{ period, remaining: parseFloat(value), resetsAt }]
  })
  const weekly = windows.find((w) => w.period.startsWith('Weekly'))
  const hourly = windows.find((w) => w.period.startsWith('Five Hour'))
  const reason =
    weekly?.remaining === 0
      ? 'NEKO_WEEKLY_LIMIT'
      : hourly?.remaining === 0
        ? 'NEKO_HOURLY_LIMIT'
        : !weekly || !hourly
          ? 'NEKO_QUOTA_UNKNOWN'
          : undefined
  return { windows, reason }
}

// Agy may report conversation totals even on an error. Keep only
// independently measurable increments and never infer a missing zero.
function deltaUsage(native: UsageSource, totals?: AgUsage) {
  if (!native.threadId) return totals
  const prev = native.totals
  if (prev && totals && totals.input >= prev.input && totals.output >= prev.output)
    return {
      input: totals.input - prev.input,
      output: totals.output - prev.output,
      ...(totals.cacheRead !== undefined &&
        prev.cacheRead !== undefined &&
        totals.cacheRead >= prev.cacheRead && { cacheRead: totals.cacheRead - prev.cacheRead }),
    }
}

// The reviewer receives a complete, immutable evidence packet from the engine.
export const reviewPreset = 'neko-review-v1'
export function leanReview({
  kind,
  effectivePermissions: permissions,
  images = undefined,
  orchestrationMcp = undefined,
}: ReviewOptions) {
  return (
    kind === 'review' &&
    !images?.length &&
    !orchestrationMcp &&
    permissions?.exec === 'none' &&
    permissions.toolClasses?.length === 0
  )
}

function interruption(error: ReturnType<typeof providerFailure>, native: UsageSource = {}) {
  if (error.code === 'AGY_NOT_STARTED') return { status: 'not_started', reason: 'EXECUTION_INTERRUPTED' }
  if (error.code !== 'AGY_INTERRUPTED' || error.cliExited !== true) return
  const usage = deltaUsage(native, error.usage)
  return { status: 'unknown', reason: 'AGY_INTERRUPTED', cliExited: true, ...(usage && { usage }) }
}

export function createCatTeam({
  acp = undefined,
  account = undefined,
  detect = agents,
  models = catModels,
  quota = nekoQuotaDetailed,
  invoke = runNeko,
}: {
  acp?: ReturnType<typeof import('../shared/acpTransport.mts').acpTransport>
  account?: string
  detect?: () => Promise<{ neko: boolean }>
  models?: typeof catModels
  quota?: (port?: number) => Promise<{ text: string; source?: string; reason?: string }>
  invoke?: (input: Parameters<typeof runNeko>[0]) => Promise<{ rawResponse: string; usage?: AgUsage }>
} = {}) {
  let pending: Promise<void> | undefined,
    checked = 0,
    windows: Windows
  const prepared = new Map<string, number>()
  const standby = createStandby(async ({ model, signal, open, onDelta, onProviderProgress }) => {
    const workspacePath = await mkdtemp(path.join(tmpdir(), 'neko-standby-'))
    try {
      return await invoke({
        model,
        signal,
        workspacePath,
        onDelta,
        onProviderProgress,
        onStandby: open,
        textOnly: true,
        consultation: true,
        handoffPrompt: '',
      })
    } finally {
      await rm(workspacePath, { recursive: true, force: true }).catch(() => {})
    }
  })
  const claude: ReturnType<typeof make>[] = []
  let claudeWindows: Windows = []
  function make({ modelId, displayName }: { modelId: string; displayName: string }, isClaude = false) {
    const agentId = `neko:${modelId}`
    return {
      reviewPreset,
      contextPresetFor: (req: ReviewOptions) => (leanReview(req) ? reviewPreset : undefined),
      agentId,
      displayName,
      providerId: 'antigravity',
      modelId,
      connectionId: 'agy',
      accessMode: 'cli_session',
      connection: { connectionId: 'agy', configVersion: modelId, accountKey: null },
      capabilities: {
        ...(acp && { acp: acp.status }),
        tags: ['text'],
        inputTypes: ['text', 'image'],
        tools: [],
        skills: [],
        cancelMode: 'best_effort',
      },
      health: { status: 'checking' } as {
        status: string
        reason?: string
        remaining?: number
        checkedAt?: string
      },
      prepare: refresh,
      ...(acp && {
        prepareAcp: (seat: string) => {
          if (['disabled', 'fallback'].includes(acp.status.state) || process.env.NEKO_ACP_REUSE === '0')
            return
          const now = Date.now()
          for (const [key, until] of prepared) if (now >= until) prepared.delete(key)
          if (!seat || prepared.has(seat) || prepared.size >= 32) return false
          prepared.set(seat, now + 30000)
          void Promise.resolve(refresh()).catch(() => {})
          void acp.warm(seat, modelId, account).catch(() => {})
          return true
        },
      }),
      ...(invoke === runNeko &&
        !isClaude && {
          prepareDirect: (scope: string) => {
            // A slow catalog refresh can overlap startup, but dispatch still awaits
            // its result and revalidates the seat and quota before sending.
            void Promise.resolve(refresh()).catch(() => standby.invalidate())
            return standby.prepare(scope, agentId)
          },
        }),
      async preparePlanning(recheck = false) {
        await refresh(recheck)
        return this.health
      },
      async runNative({ prompt, signal = undefined, bindAccount, native }: NativeInput) {
        if (signal?.aborted) return { status: 'not_started', reason: 'EXECUTION_INTERRUPTED' }
        await refresh()
        if (this.health.status !== 'available') return { status: 'not_started', reason: this.health.reason }
        if (!bindAccount({ accountKey: null, quota: { windows, checkedAt: this.health.checkedAt } }))
          return { status: 'not_started', reason: 'EXECUTION_INTERRUPTED' }
        try {
          const instructions = nativeInstructions(native)
          const { rawResponse, usage: totals } = await invoke({
            model: agentId,
            workspacePath: native.workspacePath,
            signal,
            handoffPrompt: `${prompt}\n${instructions}`,
            native,
          })
          // Agy returns conversation totals on --conversation. Never add the previous turn twice.
          const usage = deltaUsage(native, totals)
          return { status: 'succeeded', summary: rawResponse, usage, totals }
        } catch (caught) {
          const error = providerFailure(caught)
          checked = 0
          const stopped = interruption(error, native)
          if (stopped) return stopped
          const reason = [
            'AGY_NO_RESULT',
            'AGY_PROCESS_EXIT',
            'AGY_INVALID_RESULT',
            'AGY_INTERRUPTED',
          ].includes(error.code ?? '')
            ? error.code
            : 'AGY_UNCONFIRMED'
          const usage = reason === 'AGY_INVALID_RESULT' && deltaUsage(native, error.usage)
          return { status: 'unknown', reason, ...(usage && { usage }) }
        }
      },
      async run({
        prompt,
        orchestrationMcp = undefined,
        images = [],
        signal = undefined,
        bindAccount,
        effectivePermissions = undefined,
        kind = undefined,
        onDelta = undefined,
        onProviderProgress = undefined,
        directScope = undefined,
        seatScope = undefined,
        conversationScope = undefined,
        conversationChain = undefined,
      }: AgentRequest) {
        if (signal?.aborted) return { status: 'not_started', reason: 'EXECUTION_INTERRUPTED' }
        await refresh()
        if ((isClaude && !claude.includes(this)) || this.health.status !== 'available')
          return { status: 'not_started', reason: this.health.reason }
        const workspacePath = await mkdtemp(path.join(tmpdir(), 'neko-gemini-'))
        try {
          const bind = () =>
            bindAccount({
              accountKey: null,
              quota: { windows: isClaude ? claudeWindows : windows, checkedAt: this.health.checkedAt },
            })
          const response = await runAcp(this, {
            conversationScope,
            seatScope,
            conversationChain,
            signal,
            kind,
            images,
            orchestrationMcp,
            effectivePermissions,
            prompt,
            onDelta,
            bind,
          })
          if (response) return response
          if (!bind()) return { status: 'not_started', reason: 'EXECUTION_INTERRUPTED' }
          const warmScope = kind === 'consultation' && !images.length ? directScope : undefined
          const { rawResponse, usage } = await consultWithCatalog(
            async (request: Parameters<typeof runNeko>[0]) =>
              standby.take(warmScope, request) ??
              invoke({ ...request, workspacePath: await mkdtemp(path.join(workspacePath, 'attempt-')) }),
            {
              model: agentId,
              workspacePath,
              signal,
              textOnly: true,
              consultation:
                kind === 'consultation' ||
                leanReview({ kind, effectivePermissions, images, orchestrationMcp }),
              ...(kind === 'consultation' && { onDelta, onProviderProgress }),
              ...(images?.length && { images }),
              handoffPrompt:
                kind === 'consultation'
                  ? prompt
                  : (effectivePermissions?.toolClasses?.length
                      ? '仅返回要求的文件块或 Neko 工具 JSON，由 Neko 操作快照。不要自行访问本机或使用外部工具。\n'
                      : '仅根据以下内容及附图直接作答，不使用工具、不读写文件。\n') + prompt,
            },
            async () => {
              if (kind !== 'consultation') return false
              await refresh(true)
              if (
                signal?.aborted ||
                this.health.status !== 'available' ||
                (isClaude && !claude.includes(this))
              )
                return false
              return bind()
            }
          )
          return { status: 'succeeded', summary: rawResponse, usage }
        } catch (e) {
          checked = 0
          return consultationError(providerFailure(e))
        } finally {
          await rm(workspacePath, { recursive: true, force: true }).catch(() => {})
        }
      },
    }
    async function runAcp(
      member: ReturnType<typeof make>,
      {
        conversationScope,
        seatScope,
        conversationChain,
        signal,
        kind,
        images,
        orchestrationMcp,
        effectivePermissions,
        prompt,
        onDelta,
        bind,
      }: Omit<AgentRequest, 'bindAccount'> & { bind: () => boolean; images: string[] }
    ): Promise<Awaited<ReturnType<NonNullable<typeof acp>['run']>>> {
      if (
        acp &&
        conversationScope &&
        signal &&
        kind === 'consultation' &&
        !images.length &&
        !orchestrationMcp &&
        !effectivePermissions?.toolClasses?.length
      ) {
        const answer = await acp.run({
          scope: conversationScope,
          seat: seatScope,
          account,
          chain: conversationChain,
          signal,
          prompt,
          onDelta,
          model: modelId,
          canSubmit: () =>
            member.health.status === 'available' && (!isClaude || claude.includes(member)) && bind(),
        })
        if (answer) return answer
      }
    }
  }
  const members = catVariants.map((row) => make(row))

  // All Gemini tiers share one Gemini quota. Never use the Claude/GPT pool as a fallback.
  async function check(force: boolean) {
    let reason: string | undefined = 'NEKO_MISSING',
      rows: CatalogRow[] = []
    let claudeLogin = false
    claudeWindows = []
    if ((await detect()).neko) {
      const [catalog, result] = await Promise.all([models(0, undefined, force), quota()])
      rows = catalog
      claudeLogin = result.text.includes('需要登录')
      claudeWindows = result.text.split('\n').flatMap((line) => {
        const [pool, period, value, resetsAt] = line.split('\t')
        return /claude/i.test(pool) && /^\d+(\.\d+)?%$/.test(value)
          ? [{ period, remaining: parseFloat(value), resetsAt }]
          : []
      })
      ;({ windows, reason } = geminiQuota(result.text))
      if (result.text.includes('需要登录')) reason = 'NEKO_LOGIN_REQUIRED'
    }
    // Only the live catalog can enable Claude. Never borrow Gemini's quota.
    const options = rows
      .filter((r) => /^neko:claude-[a-zA-Z0-9._-]+$/.test(r.id))
      .map((r) => {
        const modelId = r.id.slice(5)
        const a = claude.find((c) => c.agentId === r.id) ?? make({ modelId, displayName: '小克' }, true)
        const remaining = claudeWindows.length
          ? Math.min(...claudeWindows.map((w) => w.remaining))
          : undefined
        const reason = claudeLogin
          ? 'NEKO_LOGIN_REQUIRED'
          : remaining === 0
            ? 'NEKO_QUOTA_EXHAUSTED'
            : undefined
        a.health = {
          status: reason ? 'unavailable' : 'available',
          remaining,
          reason,
          checkedAt: new Date().toISOString(),
        }
        return a
      })
    claude.splice(0, claude.length, ...options)
    checked = Date.now()
    for (const member of members) {
      const issue =
        reason || (!rows.some((row) => row.id === member.agentId) ? 'NEKO_MODEL_UNAVAILABLE' : undefined)
      member.health = {
        status: issue ? 'unavailable' : 'available',
        reason: issue,
        remaining: windows?.length ? Math.min(...windows.map((w) => w.remaining)) : undefined,
        checkedAt: new Date(checked).toISOString(),
      }
    }
  }
  function refresh(recheck = false) {
    if (!recheck && Date.now() - checked < 60_000) return
    if (!pending || recheck) standby.invalidate()
    pending ??= check(recheck).finally(() => {
      pending = undefined
    })
    return pending
  }
  return {
    members,
    refresh,
    claude,
    async close() {
      await Promise.allSettled([standby.close(), acp?.close()])
    },
    invalidate() {
      prepared.clear()
      standby.invalidate()
      acp?.invalidate()
    },
  }
}

function nativeInstructions(native: Session) {
  return native.hostProjectChecks
    ? '仅用内置文件工具编辑分配的业务文件。不要调用命令，不得修改测试、依赖和配置。工程构建与验收由宿主统一执行。'
    : native.hostPythonChecks
      ? '本步仅允许内置文件读取、搜索和编辑工具，禁止调用终端、命令和脚本。只修改 assigned 文件。宿主将替你在独立环境编译并执行 pytest，核对写入后立即文字简报，不要自行运行测试。'
      : native.markupPatch || native.assembly
        ? '仅输出所要求的 JSON，不调用任何工具。'
        : native.parallelAuthor
          ? '并行作者副本中暂无同伴的模块，联合构建和测试交由宿主执行。必须只用内置文件工具读取和编辑 assigned 文件，禁止调用终端、命令或脚本。核对写入结果后立即返回文字摘要，未集成前无需运行联调。'
          : native.markupOnly
            ? '此步骤只改静态标记和样式，必须只用内置文件工具，禁止运行终端或命令。宿主将自动运行所有测试。' +
              (native.interrupted ? '上轮已中断，保留已写入成果。只核对分配的文件，若已完成则直接简报。' : '')
            : '优先用内置文件工具查看和修改，不要用终端读取文件。若前一轮中断，请检查当前成果后完成剩余任务。'
}
function consultationError(e: ReturnType<typeof providerFailure>) {
  if (e.code === 'AGY_MODEL_REJECTED' && !e.usage)
    return { status: 'not_started', reason: 'MODEL_CATALOG_UNAVAILABLE' }
  const stopped = interruption(e)
  if (stopped) return stopped
  if (e.code === 'AGY_INVALID_RESULT' && e.usage) return { status: 'unknown', usage: e.usage }
  if (e.message === '猫猫额度受限') return { status: 'failed', reason: 'NEKO_QUOTA_EXHAUSTED' }
  if (e.message === '猫猫 CLI 需要登录') return { status: 'failed', reason: 'NEKO_LOGIN_REQUIRED' }
  return { status: 'unknown' }
}
