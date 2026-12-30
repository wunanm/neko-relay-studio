import type { JobState, StepSpec } from '../contracts.mjs'

export function messageEdit(command: string) {
  return /(?:错误|异常|报错|失败)(?:时的?)?(?:提示|信息|文案|消息)|error (?:message|text)/iu.test(command)
}

export function authoringHints(state: JobState, node: StepSpec) {
  const p = state.project
  let prompt = ''
  if (state.planning.draftUnit && !state.planning.runCompanion)
    prompt +=
      '\n本轮仅起草同目录单测。只提交获准的新测试文件。JS/TS 未明确指定测试框架时使用 node:test 和 node:assert/strict，不要假设已安装第三方测试库。按源文件后缀显式导入；使用用户给出的签名或只读快照。宿主只做静态检查，不要声称执行了单测。'
  if (
    node.writeScope.some((file) => /\.[cm]?tsx?$/.test(file)) &&
    node.writeScope.some((file) => /\bunknown\b/.test(p?.source?.[file] ?? ''))
  )
    prompt +=
      '\nTypeScript 严格检查：typeof x === "object" 仍不能直接访问任意属性；先排除 null 并对目标键使用 in 守卫，再检查属性的值类型。'
  if (node.writeScope.some((file) => /instanceof\s+Error\b/.test(p?.source?.[file] ?? '')))
    prompt +=
      '\n处理异常值时先核对既有的对象标识、元数据和兜底约定。未知对象的属性可能只读或在访问时抛错，避免无条件复制。'
  if (messageEdit(node.goal ?? ''))
    prompt +=
      '\n如仅修改错误提示，保持现有校验和错误码。沿调用链核对每个相关分支实际显示的消息，避免把不同原因混为一谈或泄露敏感内容。'
  if (
    node.writeScope.some(
      (file) => /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(file) && p?.baseline?.[file] === null
    )
  ) {
    prompt +=
      '\n新工作流只实现要求的步骤。未指定触发器时用 workflow_dispatch。未确认环境时勿擅自固定工具版本、添加依赖安装或猜测项目脚本。区分运行器自带版本与配置后的版本。'
  }
  if (node.writeScope.some((file) => /\.[jt]sx$/i.test(file)))
    prompt += '\n复用已导入组件或原生标签。JSX 属性插值用花括号表达式，双引号中不会展开变量。'
  if (node.writeScope.some((file) => /\.(?:test|spec)\./i.test(file))) {
    prompt +=
      '\n测试须调用实际实现，每个断言以可见代码为准，不猜异常类型或文案。相同输入、相同分支的断言不可相互矛盾。'
    prompt += '分别验证输入前提与输出契约，核对边界、计量单位及可选字段。先确认样例本身满足前提。'
  }

  return prompt
}
