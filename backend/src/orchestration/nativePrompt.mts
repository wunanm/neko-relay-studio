import type { JobRecord, JobState, StepSpec } from '../contracts.mjs'
import { holdInstructions } from './candidateFailure.mts'
import { operationsFor } from './fileOps.mts'
import { hasConflictMarkers, sharedWriter } from './merge.mts'
import { dependencies, restoreOwner } from './nativeSession.mts'
import { skillHints } from './skillHints.mts'

export function acpReferences(state: JobState, node: StepSpec) {
  const inputs = dependencies(state, node)
  return [
    ...new Set([
      ...state.project.references,
      ...Object.keys(inputs).filter((file) => inputs[file] !== null),
      ...(state.project.test ? [state.project.test] : []),
    ]),
  ]
}

// Index only markup identifiers already approved for this integration step, never attribute values or page text.
export function markupIndex(files: Record<string, string>) {
  const summary = []
  for (const [name, source] of Object.entries(files)) {
    if (!/\.html?$/i.test(name) || typeof source !== 'string') continue
    const ids = new Set(),
      classes = new Set()
    for (const [, attr, value] of source.matchAll(/\s(id|class)=["']([\w -]{1,120})["']/gi)) {
      for (const token of value.split(/ +/)) {
        const set = attr.toLowerCase() === 'id' ? ids : classes
        if (token && set.size < 64) set.add(token)
      }
    }
    if (ids.size) summary.push([name, [...ids].join(' '), [...classes].join(' ')])
    if (summary.length === 2) break
  }
  return summary.length ? summary : undefined
}

export function nativePrompt(task: JobRecord, node: StepSpec, feedback?: string, skillNames: string[] = []) {
  return holdInstructions(task.orchestration, node.writeScope) + nativeTask(task, node, feedback, skillNames)
}

function nativeTask(task: JobRecord, node: StepSpec, feedback: string | undefined, skillNames: string[]) {
  const s = task.orchestration
  const inputs = dependencies(s, node)
  const browserOnly =
    !s.project.live &&
    s.project.suite?.cases?.length &&
    s.project.suite.cases.every((c) => c.kind === 'browser')
  const hints =
    browserOnly && !s.project.fileOps ? skillHints(skillNames, s.project, node, inputs) : undefined
  if (sharedWriter(s, node) || s.project.fileOps) {
    const operations = operationsFor(s, node)
    const disputed = restoreOwner(s, node)
      ? []
      : node.writeScope.filter((f) => typeof inputs[f] === 'string' && hasConflictMarkers(inputs[f]))
    return [
      '这是独立项目副本。只编辑 assigned。不得访问副本外路径、修改测试、联网、安装依赖、提交或重置 Git。',
      disputed.length
        ? '你是已授权的冲突裁决者。读取 disputed 文件中 NEKO 标记的各成员候选和末尾 ||||||| 基线。按原需求合并双方有效意图，删除全部冲突标记。不得只保留一方而丢弃另一方的独立修改。'
        : '只完成当前 step。并行成员各自修改独立副本，保留其他代码和换行。作为集成者时请核对上游已合并成果，不要覆盖它。',
      '同一文件可能有多处冲突，也可能有多份共享文件。逐文件核对导入和导出、调用方和无冲突改动，保留换行。只检查本步骤能够独立运行的部分，宿主将构建并复测。完成后简述改动和裁决依据。',
      ...(s.project.projectTests
        ? ['本次已有工程测试由宿主统一执行。不要自行构建、运行命令或更改测试、依赖及配置。']
        : []),
      ...(s.project.fileOps
        ? [
            '只允许执行 operations 内的文件删除或重命名。rename 需要新路径存在、旧路径移除。并行作者照常编辑自己的旧路径，宿主将其改动合入重命名目标。集成者直接使用已物化的新路径。标有 DELETE 的冲突候选代表删除整个文件，按需求选择删除或保留有效实现。其余文件不得移除。',
          ]
        : []),
      JSON.stringify({
        requirement: task.command,
        step: node.goal,
        assigned: node.writeScope,
        operations,
        disputed,
        feedback,
        revision: s.replans?.at(-1)?.feedback,
        acceptance: s.planning?.acceptance,
        references: s.project.references,
        upstreamFiles: Object.keys(inputs),
        memory: s.memory?.notes?.map((n) => n.text),
      }),
    ].join('\n')
  }
  if (
    (browserOnly || s.project.live) &&
    node.writeScope.length &&
    node.writeScope.every((f) => /\.(?:html?|css)$/i.test(f))
  ) {
    return [
      '你负责独立副本中的静态标记。优先依据 anchors 和选择器定位，只用内置工具查看必要片段并批量精确编辑。无需通读未分配的文件或脚本。禁止任何终端命令、联网、安装、提交、访问副本外路径或修改 assigned 之外的文件。宿主负责全部测试，写完直接回复一句摘要。',
      '保留现有结构，在 anchors 所指位置做最小改动。不要重写整页或修改只读样式表。以下为任务与源码数据。',
      JSON.stringify({
        requirement: task.command,
        step: node.goal,
        assigned: node.writeScope,
        feedback,
        revision: s.replans?.at(-1)?.feedback,
        memory: s.memory?.notes?.map((n) => n.text),
        acceptance: s.planning?.acceptance,
        upstreamFiles: Object.keys(inputs),
        hints,
      }),
    ].join('\n')
  }
  if (
    browserOnly &&
    node.duty === 'developer' &&
    !node.dependsOn.length &&
    node.writeScope.every((f) => /\.[cm]?js$/i.test(f))
  ) {
    return [
      '仅实现分配的独立 JS 模块，按 step 接口写入，禁止修改其他文件、联网或安装。浏览器和生成用例由宿主执行，不读取生成测试或尚未生成的下游文件。接口充分时直接写入并检查 JS 语法，验证完简短确认。',
      JSON.stringify({
        requirement: task.command,
        step: node.goal,
        assigned: node.writeScope,
        feedback,
        revision: s.replans?.at(-1)?.feedback,
        memory: s.memory?.notes?.map((n) => n.text),
        references: s.project.references,
      }),
    ].join('\n')
  }
  if (
    s.planning?.conversationExecution &&
    s.planning.native &&
    !s.project.suite &&
    !s.project.projectTests &&
    !s.project.pytest &&
    !s.project.live &&
    !s.planning.mcp
  ) {
    return [
      '你在 Neko 独立工程副本中工作。仅修改 assigned。references 只读。只有明确分配为交付物的测试文件允许编写，禁止改动宿主验收测试。禁止越界、联网、安装、执行系统命令或提交 Git。',
      '检查由宿主负责。只按需读取缺失的接口，不用查找测试、构建、配置或重复读取已给出的源码。确认需求后直接写入。不要把计划中的检查说成已通过。',
      '若需求中的假设与代码不符，请依据真实接口说明差异。不得虚构实现、断言无关行为或擅自扩大范围。',
      JSON.stringify({
        requirement: task.command,
        step: node.goal,
        assigned: node.writeScope,
        references: s.project.references,
        acceptance: s.planning.acceptance,
        feedback,
        revision: s.replans?.at(-1)?.feedback,
        memory: s.memory?.notes?.map((n) => n.text),
        upstreamFiles: Object.keys(inputs),
      }),
    ].join('\n')
  }
  return [
    '你在 Neko 独立工程副本内执行当前步骤。直接使用本地工具查找、阅读和修改代码。只改 assigned，不得改动验收测试或访问副本之外的路径。',
    s.project.projectTests || s.project.pytest
      ? '工程验收由 Neko 负责。不要安装依赖、联网或自行执行系统命令，只能用本步骤明确提供的测试入口。完成后简述改动。'
      : s.project.live
        ? '真实服务和浏览器由宿主启动和验收。仅做本地静态校验，禁止启动服务、安装依赖。'
        : s.project.suite
          ? '生成测试仅在宿主验收时存在，不能查找或运行生成测试文件。写入后仅校验分配文件语法，完成即简短确认。宿主会执行实际行为验收。'
          : '运行项目已有的相关测试或构建，依据失败输出定位并修复，再复测。不要安装依赖、联网、提交或重置 Git。结束时简述改动、测试结果及未解决问题。不要输出工具 JSON 或文件块。',
    '集中一次检索接口与挂载点，只读相关片段，避免整文件、重复命令和大段日志。合并独立操作。网页场景与视觉由宿主统一复测，静态网页只需本地语法检查。',
    ...(s.project.suite?.cases?.some((c) => c.kind === 'browser')
      ? [
          '小项目请一次批量提取必要的接口、模板与样式信息，避免轮流运行多条命令。尽量一次写完并一次检查。已有 HTML 标识索引时按需补读片段。',
        ]
      : []),
    s.project.projectTests
      ? '宿主对每个工程独立编译和运行内置测试。只用文件工具修改业务源码，保留测试（包括 Rust 内联测试）、清单和锁文件。目标：' +
        JSON.stringify(
          s.project.projectTests.targets.map(({ id, root }: { id: string; root: string }) => ({ id, root }))
        )
      : s.project.pytest
        ? '项目使用 pytest。由宿主准备独立环境。并行开发时其他模块可能尚未生成，只验证当前职责，集成后会由宿主在干净副本里运行所有测试。'
        : '若 Windows 中 node --test 因 spawn EPERM 无法创建子进程，可用 node 文件名.test.mjs 直接运行相同的 node:test 用例。区分环境问题和断言失败，不能跳过失败用例。',
    JSON.stringify({
      requirement: task.command,
      step: node.goal,
      assigned: node.writeScope,
      test: s.project.suite ? undefined : s.project.test,
      acceptance: s.planning?.acceptance,
      cases: s.project.suite?.cases?.map(({ input, expected }: { input: unknown; expected: unknown }) => [
        input,
        expected,
      ]),
      feedback,
      revision: s.replans?.at(-1)?.feedback,
      memory: s.memory?.notes?.map((n) => n.text),
      upstreamFiles: Object.keys(inputs),
      hints,
      htmlFileIdsClasses: node.duty === 'integrator' ? markupIndex(inputs) : undefined,
    }),
  ].join('\n')
}
