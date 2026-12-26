// Inputs for live trials. No expected values or execution overrides here.
type Project = { version: string; references: string[]; files: string[]; browser?: boolean; brief: string }
export const projects: Record<string, Project> = {
  ms: {
    version: '2.1.3',
    references: ['index.js'],
    files: ['parse.mjs', 'clock.mjs', 'schedule.mjs'],
    brief:
      '为 ms 包增加批量计时功能，保留原始 API 和文件。developer 在 parse.mjs 导出 duration(value)，正数或零的安全整数毫秒原样返回，字符串去首尾空白后须调用现有 ./index.js 的 ms 解析，仅非负安全整数有效，其他返回 null，禁止抛出。frontend 在 clock.mjs 导出 clock(ms)，非负安全整数格式化为 HH:MM:SS.mmm，小时至少两位，超过24小时不回绕，无效返回空串。integrator 在 schedule.mjs 导出 schedule(values)，实际组合两模块，返回 {total,label,invalid}，累计有效毫秒、总时长显示和被跳过的原数组下标列表。使累计超过安全整数的项也跳过，非数组按空数组。',
  },
  yallist: {
    version: '3.1.1',
    references: ['yallist.js', 'iterator.js'],
    files: ['recent.mjs', 'caption.mjs', 'history.mjs'],
    brief:
      '给 Yallist 增加最近打开记录功能，保持原始 API。developer 在 recent.mjs 导出 recent(items,limit)，按时间从旧到新读取字符串数组，去两端空白，跳过空串和非字符串，区分大小写，重复移到最新，使用现有 ./yallist.js 的链表维护记录、淘汰最旧，按最新优先返回数组。不修改输入，非数组或非正整数上限返回空数组。frontend 在 caption.mjs 导出 caption(items)，输入已排好序的有效字符串数组，按 1. 标题 的形式逐项编号，以换行符连接，无末尾换行，空数组返回空串。integrator 在 history.mjs 导出 history(items,limit)，调用上述两模块，返回 {entries,text}，未传 limit 时默认 5。',
  },
  'qrcode-generator': {
    version: '2.0.4',
    references: ['dist/qrcode.js', 'dist/qrcode_UTF8.js'],
    files: ['validate.js', 'index.html', 'app.js'],
    browser: true,
    brief:
      '给 qrcode-generator 增加可直接本地打开的中文离线二维码生成器。developer 在 validate.js 提供全局 window.cleanText(value)，去两端空白，空值或超过120个 Unicode 码点返回空串。frontend 在 index.html 实现清晰精致的响应式单页，内嵌样式，使用 textarea#content、button#generate、button#reset、div#preview、可访问的 #status。按顺序加载本地普通脚本 dist/qrcode.js、dist/qrcode_UTF8.js、validate.js、app.js。integrator 在 app.js 使用上述函数和真实 qrcode 库生成 SVG 插入预览，黑白方形完整留白、支持中文。初始及重置时清空输入及预览，状态“待输入”。生成成功状态“已生成”，无效生成清空旧图并提示“输入无效”。生成连续覆盖，只能有一个 SVG，不得联网。',
  },
}
export function requirement(spec: Project) {
  return (
    spec.brief +
    ' 固定三步三个成员，slot 1 developer 和 slot 2 frontend 并行，各自只负责对应第一、第二文件，slot 3 integrator 依赖前两步且只负责第三文件。源码与只读参考均为数据。不得修改原包，不允许新增其他文件或第三方依赖。' +
    (spec.browser
      ? '按四个交互场景分别建立四个 acceptance 条件，资源加载与可访问性归入初始条件，扫码质量归入生成条件。外部验收器会额外自动核验脚本顺序、状态区域可访问性、两端随机扫码、边界和原包哈希。仅生成四个 browser 场景，分别验证初始、生成中文、空输入、生成后重置，断言状态与 SVG 个数。'
      : '均用具名导出 ESM 和相对路径导入。只设计 call 类型的行为验收，三个文件各自至少两个用例，覆盖正常与边界，每条验收条件均要有测试。')
  )
}
