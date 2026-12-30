import { errorInfo } from '../../../errorInfo.mts'
import type { executeNativeTool } from '../../nativeToolExecution.mts'
import { type CompletionInvoker, CompletionResponseError, type ToolCall } from '../shared/completion.mts'

import type { Message, NativeToolRequest, ToolContext } from '../shared/driver.mjs'

export type { NativeToolRequest } from '../shared/driver.mjs'

type Evidence = {
  usage?: import('../../../contracts.mjs').TokenCount
  receipt?: string
  billedMicros?: number
}
type ToolResult = {
  allowedPaths?: string[]
  passed?: boolean
  error?: string
  movedTo?: string
  bytes?: number
  output?: string
}

import { randomUUID } from 'node:crypto'

const str = { type: 'string' },
  integer = { type: 'integer', minimum: 1 }
function tool(
  name: string,
  description: string,
  properties: Record<string, { type: string }>,
  required = Object.keys(properties)
) {
  return {
    type: 'function',
    function: {
      name,
      description,
      parameters: { type: 'object', properties, required, additionalProperties: false },
    },
  }
}
export const fishTools = [
  tool('list_files', '查看可读文件名和字节数，最多100项。', { prefix: str }, []),
  tool('search', '在一个文件内按字面搜索，最多返回6个匹配片段。', { path: str, query: str }),
  tool(
    'read_file',
    '按行读取 UTF-8 文件的局部内容，最多6000字符，最多120行，行号从1开始。',
    { path: str, line: integer, lines: integer },
    ['path']
  ),
  tool('write_file', '创建或完整更新 assigned 中的文本文件。', { path: str, content: str }),
  tool('submit_file', '一次提交完整的单文件实现并结束本步骤。必须单独调用，宿主继续检查和验收。', {
    path: str,
    content: str,
  }),
  tool('delete_file', '只在隔离副本中删除已明确授权删除的文件。', { path: str }),
  tool('rename_file', '在隔离副本中将授权源文件移动到批准的新路径，不覆盖已有文件。', { path: str, to: str }),
  tool(
    'insert_edge',
    '在 assigned 已有文件最前或最后插入代码，position 为 start 或 end。保留原文，不必整份重写。content 需自带必要换行。',
    { path: str, position: str, content: str }
  ),
  tool('submit_replace', '精确替换一个唯一片段并提交本次修改。仅在单处修改足够时单独调用，宿主继续验收。', {
    path: str,
    before: str,
    after: str,
  }),
  tool('replace', '精确替换 assigned 文件中唯一匹配的文本。', { path: str, before: str, after: str }),
  tool(
    'build',
    '用 esbuild 试构建当前分配的 JS、TS 或 CSS 模块。仅读取批准的依赖和分配文件，不运行项目脚本。',
    {}
  ),
  tool('mcp_call', '使用已授权的本机工具，参数由宿主固定，任务内最多调用一次。', {}),
  tool('check_js', '用本机 Node 校验指定 JS 文件语法。', { path: str }),
  tool('run_test', '执行已批准的原始 Node 测试文件，不接受命令参数。', {}),
]

const submit = (name: string) => name === 'submit_file' || name === 'submit_replace'
function requireValid(value: unknown): asserts value {
  if (!value) throw Error('INVALID_TOOL_ARGUMENTS')
}
const kind: Record<string, string> = {
  list_files: 'list',
  search: 'search',
  read_file: 'read',
  write_file: 'edit',
  delete_file: 'edit',
  rename_file: 'edit',
  submit_file: 'edit',
  submit_replace: 'edit',
  insert_edge: 'edit',
  replace: 'edit',
  check_js: 'command',
  run_test: 'test',
  build: 'build',
  mcp_call: 'mcp',
}

// Only constrain edits. Reading approved references must remain possible.
export function scopedTools(tools: typeof fishTools, paths: string[]) {
  if (!paths.length) return tools
  const allowed = [...new Set(paths)]
  return tools.map((t) => {
    const fn = t.function
    if (kind[fn.name] !== 'edit') return t
    const spec = fn.parameters
    const properties = { ...spec.properties, path: { type: 'string', enum: allowed } }
    return { ...t, function: { ...fn, parameters: { ...spec, properties } } }
  })
}

export { integer, kind, requireValid, submit, tool }

function invalidCalls(toolCalls: ToolCall[], tools: { function: { name: string } }[]) {
  return (
    !Array.isArray(toolCalls) ||
    toolCalls.length > 8 ||
    new Set(toolCalls.map((c) => c?.id)).size !== toolCalls.length ||
    toolCalls.some(
      (c) =>
        !c?.id ||
        typeof c.id !== 'string' ||
        c.type !== 'function' ||
        typeof c.function?.arguments !== 'string' ||
        !Object.hasOwn(kind, c.function.name) ||
        !tools.some((t) => t.function.name === c.function.name)
    )
  )
}

function toolLabel(name: string, context: ToolContext) {
  if (name === 'mcp_call') return context.toolName
  if (name === 'build') return context.assigned.join(', ')
}
function publicFailure(value: unknown) {
  const error = errorInfo(value)
  if (error.message === 'WRITE_OUT_OF_SCOPE') return error.message
  return error.code === 'ENOENT' ? 'FILE_NOT_FOUND' : 'INVALID_TOOL_ARGUMENTS_OR_FILE'
}
function toolFailure(value: unknown, name: string, context: ToolContext): ToolResult {
  const error = publicFailure(value)
  return error === 'WRITE_OUT_OF_SCOPE' && kind[name] === 'edit'
    ? { error, allowedPaths: [...context.assigned] }
    : { error }
}

export function createFishTurn(execute: typeof executeNativeTool) {
  // One provider round trip per scheduler invocation, including intermediate tool turns.
  /** A failed or interrupted turn may have no transcript or settlement. */

  async function fishTurn(
    invoke: (
      input: Parameters<CompletionInvoker>[0]
    ) => Promise<Partial<Awaited<ReturnType<CompletionInvoker>>>>,
    {
      native,
      signal,
      quote,
      onRequestId = undefined,
      onFinalReceipt = undefined,
      exchange,
      toolContext,
    }: NativeToolRequest
  ): Promise<{
    status: string
    reason?: string
    usage?: import('../../../contracts.mjs').TokenCount
    receipt?: string
    billedMicros?: number
    summary?: string
    history?: Message[]
    continueTools?: boolean
  }> {
    if (!exchange) return { status: 'not_started', reason: 'BUDGET_EXCEEDED' }
    const { messages, tools } = exchange
    if (!quote || Buffer.byteLength(JSON.stringify(exchange)) > quote.inputLimit)
      return { status: 'not_started', reason: 'BUDGET_EXCEEDED' }
    native.onThread(native.threadId ?? randomUUID())
    let response: Awaited<ReturnType<typeof invoke>>
    try {
      response = await invoke({
        messages,
        tools,
        signal,
        onRequestId,
        onFinalReceipt,
        maxOutputTokens: quote.outputLimit,
      })
    } catch (error) {
      if (error instanceof CompletionResponseError)
        return { status: 'unknown', usage: error.usage, receipt: error.receipt }
      return { status: 'unknown' }
    }
    const { usage, receipt, billedMicros, rawResponse, toolCalls, truncated } = response
    const evidence = { usage, receipt, billedMicros }
    const fail = (reason: string) => ({ ...evidence, status: 'failed', reason })
    if (truncated) return fail('OUTPUT_LIMIT')
    if (!toolCalls?.length) {
      if (typeof rawResponse !== 'string' || !rawResponse.trim()) return fail('INVALID_MODEL_OUTPUT')
      return {
        ...evidence,
        status: 'succeeded',
        summary: rawResponse,
        history: [...messages, { role: 'assistant', content: rawResponse }],
      }
    }
    if (!toolContext || invalidCalls(toolCalls, tools)) return fail('INVALID_TOOL_CALL')
    if (exchange.remainingFile && toolCalls.length === 1 && toolCalls[0].function.name === 'submit_file') {
      if (!toolContext.assigned.includes(exchange.remainingFile)) return fail('INVALID_TOOL_CALL')
      toolContext = { ...toolContext, assigned: [exchange.remainingFile] }
    }
    return performCalls({ messages, rawResponse, toolCalls, native, toolContext, signal, evidence, fail })
  }
  async function performCalls({
    messages,
    rawResponse,
    toolCalls,
    native,
    toolContext,
    signal,
    evidence,
    fail,
  }: Pick<NativeToolRequest, 'native' | 'signal'> & {
    toolContext: ToolContext
    messages: Message[]
    rawResponse?: string
    toolCalls: ToolCall[]
    evidence: Evidence
    fail: (reason: string) => Evidence & { status: string; reason: string }
  }) {
    const history: Message[] = [
      ...messages,
      { role: 'assistant', content: rawResponse ?? '', tool_calls: toolCalls },
    ]
    for (const c of toolCalls) {
      const name = c.function.name
      let result: { passed?: boolean; error?: string; movedTo?: string; bytes?: number; output?: string },
        ok = false,
        file: string | undefined
      const label = toolLabel(name, toolContext)
      native.onEvent({ kind: kind[name], status: 'running', ...(label && { file: label.slice(0, 160) }) })
      try {
        if (submit(name)) requireValid(toolCalls.length === 1)
        const args = JSON.parse(c.function.arguments)
        result = (await execute(name, args, {
          ...toolContext,
          buildInputs: toolContext.buildInputs ?? [],
          root: native.workspacePath,
          signal,
        })) as ToolResult
        file = label ?? (name === 'run_test' ? toolContext.test : args.path)
        ok = result?.passed !== false
      } catch (e) {
        if (signal.aborted) return fail('EXECUTION_ABORTED')
        if (name === 'mcp_call') {
          native.onEvent({ kind: 'mcp', status: 'failed', file: label })
          return fail('MCP_CALL_FAILED')
        }
        result = toolFailure(e, name, toolContext)
      }
      native.output?.tool(name, ok, {
        file,
        to: result?.movedTo,
        bytes: result?.bytes,
        output: result?.output,
      })
      native.onEvent({
        kind: kind[name],
        status: ok ? 'completed' : 'failed',
        ...(file && { file: file.slice(0, 160) }),
      })
      history.push({ role: 'tool', tool_call_id: c.id, content: JSON.stringify(result) })
      if (ok && submit(name))
        return { ...evidence, status: 'succeeded', summary: '成员已提交修改，等待宿主验收。', history }
    }
    return { ...evidence, status: 'succeeded', summary: '已处理工具请求', history, continueTools: true }
  }

  return fishTurn
}
