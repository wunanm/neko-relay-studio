import { billing } from './billing.mts'
import type { AgentRun } from './contracts.mjs'
import { errorInfo } from './errorInfo.mts'
export function fishMode(input: { fishMode?: string; directBailian?: boolean }) {
  return input?.fishMode && ['auto', 'direct', 'harness', 'switch'].includes(input?.fishMode)
    ? input.fishMode
    : input?.directBailian === true
      ? 'direct'
      : 'auto'
}
type Balance = { eligible?: number | null; coupons?: number | null; error?: string }
export function fishRoute(
  mode: string,
  direct: (arg1: unknown) => unknown,
  harness: (arg1: unknown) => unknown,
  report: (arg1: string) => unknown,
  balance: (refresh: boolean) => Promise<Balance> = billing
) {
  return async (req: AgentRun) => {
    const signal = req.signal
    signal.throwIfAborted()
    if (req.proxyPort && mode === 'direct') throw Error('指定代理时无法百炼直连')
    const reading =
      ['auto', 'switch'].includes(mode) && !req.proxyPort ? await balance(true).catch(() => null) : null
    const coupons = reading && 'eligible' in reading ? reading.eligible : reading?.coupons
    signal.throwIfAborted()
    function matchesModeSwitchCoupons() {
      return (
        (mode === 'switch' && coupons == null && !req.proxyPort) ||
        (mode === 'auto' && (req.proxyPort || !((coupons ?? 0) > 0)))
      )
    }
    function resolveReqProxyPortDSH() {
      return req.proxyPort
        ? '代理模式请明确选择 DSH'
        : `已暂停 · ${coupons === 0 ? '有效券余额为零' : '无法确认代金券余额'}，两条通道均可能扣费`
    }
    if (matchesModeSwitchCoupons()) throw Error(resolveReqProxyPortDSH())
    const useHarness = req.proxyPort || mode === 'harness' || (mode === 'switch' && coupons === 0)
    if (useHarness && req.images?.length)
      throw Error('DSH 客户端无法接收图片，请选择直连或 OCR。两条通道共用百炼计费')
    function resolveNote() {
      return ['auto', 'switch'].includes(mode) && !req.proxyPort
        ? coupons === 0
          ? ' · 有效券已用完，仍使用百炼，可能产生现金费用'
          : coupons == null
            ? ' · 未查到券余额'
            : ` · 有效券余额 ¥${coupons}`
        : ''
    }
    const note = resolveNote()
    await report((useHarness ? 'DSH 客户端' : '百炼直连') + note)
    if (!useHarness) return direct(req)
    let partial = false
    try {
      return await harness({
        ...req,
        onDelta: req.onDelta
          ? (event: { textDelta: unknown }) => {
              if (event.textDelta) partial = true
              req.onDelta?.(event)
            }
          : undefined,
      })
    } catch (e) {
      signal.throwIfAborted()
      if (
        req.proxyPort ||
        partial ||
        !/ENOENT|未找到 Windows DeepSeek|DSH 事件解析失败|DSH 无有效输出|百炼未返回最终答复|客户端启动失败/i.test(
          errorInfo(e).message
        )
      )
        throw e
      await report('DSH 未返回正文，切换百炼直连一次')
      return direct(req)
    }
  }
}
