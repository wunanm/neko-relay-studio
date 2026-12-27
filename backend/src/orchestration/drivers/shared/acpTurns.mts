import { randomUUID } from 'node:crypto'
import { relayTool } from '../relayTool.mts'
import type { NativeRequest } from './driver.d.mts'
import type { acpTransport } from './acpTransport.mts'

// Created only by the desktop credential vault. Never derive tool access from
// a request field, an untrusted environment entry or a model capability claim.
export type TrustedAcp = {
  current: () => boolean
  verify: () => Promise<void>
  files: boolean
  adapter?: { file: string; entry?: string }
}
export const relayRequested = (tools?: readonly unknown[]) => tools?.length === 1 && tools[0] === relayTool
export const relayPrompt = (prompt: string) =>
  `${prompt}\n本轮已挂载 neko 的 submit_relay。只调用一次该工具提交全部字段，随后结束本轮。聊天正文、代码围栏与工具状态通知均不能提交交接。`
export async function nativeAcpTurn(
  transport: ReturnType<typeof acpTransport>,
  request: NativeRequest,
  model: string,
  account: string | undefined,
  current: () => boolean
) {
  const { native, images, signal, bindAccount, previousAccount } = request
  const grant = native.acpGrant
  if (
    !grant ||
    grant.shadowRoot !== native.workspacePath ||
    native.assembly ||
    images?.length ||
    request.orchestrationMcp ||
    request.exchange
  )
    return { status: 'not_started', reason: 'ACP_TOOL_UNAVAILABLE' }
  if (!current() || signal.aborted || !account || (previousAccount && previousAccount !== account))
    return { status: 'not_started', reason: 'CONNECTION_CHANGED' }
  // This local transaction identifier only links the durable receipt to this
  // request. Never give a provider a handle to a discarded privileged session.
  const id = `acp-${randomUUID()}`
  const answer = await transport.run({
    scope: id,
    model,
    signal,
    account,
    current,
    tools: { mode: 'native', grant },
    prompt: request.prompt,
    canSubmit() {
      if (!current() || !bindAccount({ accountKey: account })) return false
      native.onThread(id)
      return true
    },
  })
  if (!answer) return { status: 'not_started', reason: 'ACP_UNAVAILABLE' }
  if (answer.status !== 'succeeded') return answer
  return { ...answer, summary: answer.summary?.trim() || '已向宿主提交授权范围内的文件修改，等待检查。' }
}
