import { readFile } from 'node:fs/promises'
import { validateWorkspaceFile, writeWorkspaceText } from '../handoffBuilder.mts'
import { required } from '../required.mts'
import { patchScript } from './integration.mts'
import type { NativeSession, NativeStep, NativeStepResult } from './nativeSession.mts'
import { assemblyContext } from './staticContext.mts'
import { sha256 } from './workspace/manifest.mts'

export async function writeAssembly(
  { request, node, task, record }: Pick<NativeStep, 'request' | 'node' | 'task' | 'record'>,
  root: string,
  session: NativeSession,
  completed: NativeStepResult
) {
  const state = task.orchestration

  const [name] = node.writeScope
  const { absolute } = await validateWorkspaceFile(root, name)
  let code: string | undefined
  try {
    const response = JSON.parse(
      required(completed.summary, 'result.summary')
        .trim()
        .replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi, '')
    )
    function resolveRequestMarkupPatchScript() {
      return request.markup
        ? patchScript(request.markup.source, response.edits)
        : request.incremental
          ? patchScript(required(state.outputs[node.id].files?.[name], 'script'), response.edits)
          : response.code
    }
    code = resolveRequestMarkupPatchScript()
  } catch {}
  if (typeof code !== 'string' || !code.trim() || code.includes('\0') || Buffer.byteLength(code) > 256 * 1024)
    return { ...completed, status: 'failed', reason: 'INVALID_FILE_BLOCKS', summary: '集成返回格式无效' }
  if (request.markup) {
    if (code === request.markup.source || (await readFile(absolute, 'utf8')) !== request.markup.source)
      return {
        ...completed,
        status: 'failed',
        reason: 'INVALID_FILE_BLOCKS',
        summary: '页面补丁没有变化或基线已变化',
      }
    session.assemblyMode = 'markup'
    session.contextHash = request.markup.contextHash
    session.scriptHash = sha256(code)
  } else {
    session.contextHash = assemblyContext(request.prompt ?? '')?.hash
    session.scriptHash = sha256(code)
  }
  await writeWorkspaceText(root, name, code)
  completed.summary = 'Neko 已写入成员成果，等待宿主验证。'
  record(session, { kind: 'edit', file: name, status: 'completed' })
}
