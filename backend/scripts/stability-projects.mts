// Only task contracts and source locations. Independent probes are in stability-check.mjs.
import path from 'node:path'
export const root = path.resolve(import.meta.dirname, '../..')
const deps = 'desktop/build/verification/deps/node_modules'
export const scenarios = {
  typescript: {
    name: 'zod',
    version: '4.1.12',
    source: 'frontend/node_modules/zod',
    files: ['src/contact/validate.ts', 'src/contact/summary.ts', 'src/contact/import.ts'],
    references: ['src/v4/core/regexes.ts'],
    brief:
      '给 Zod 源码增加联系人导入检查模块，复用已有 src/v4/core/regexes.ts 的 email 正则，不要重新实现正则。三个文件必须是 strict TypeScript，具名导出，使用相对路径加 .ts 后缀导入，可由 Node 类型擦除运行。developer 在 validate.ts 导出 normalize(value: unknown): string|null，非字符串非法，字符串去两端空白、转小写后通过 email 才返回该字符串，否则 null。frontend 在 summary.ts 导出 summary(valid: number, invalid: number, duplicates: number): string，三项都是非负整数时返回“有效 N，错误 N，重复 N”（各 N 换成相应数量，无引号），否则抛 RangeError。integrator 在 import.ts 导出 inspect(values: unknown)，非数组按空数组；依次调用 normalize，按首次出现顺序保留唯一有效地址，收集非法和重复项的零基原下标，调用 summary 返回 {emails:string[],invalid:number[],duplicates:number[],label:string}，有效数为去重后数量。不修改输入。',
  },
  python: {
    name: 'packaging',
    version: '24.2',
    source: 'desktop/build/verification/py',
    python: true,
    files: ['packaging/release_order.py', 'packaging/release_label.py', 'packaging/release_report.py'],
    references: ['packaging/__init__.py', 'packaging/version.py', 'packaging/_structures.py'],
    brief:
      '为 PyPA packaging 增加 PEP 440 发布版本报告。Python 3.11，包内相对导入，不依赖外部库，函数有类型注解。developer 在 release_order.py 实现 ordered(values)，非列表当空列表，忽略非字符串与非法版本。用已有 .version.Version 解析、按其比较规则去重和降序排序，等价项保留第一个的规范化 str(Version) 表示，返回字符串列表，包含预发布。frontend 在 release_label.py 实现 label(latest,count)，latest 是字符串或 None，缺失时返回“暂无稳定版”，否则返回“最新稳定版 VERSION（共 N 个）”，VERSION 和 N 分别替换成版本和稳定版数。integrator 在 release_report.py 实现 report(values)，复用两模块与 Version，过滤预发布与开发版，保留正式、post 和 local，返回 {stable:稳定版本字符串列表, latest:首项或 null, label:调用 label 的结果}。不得按字符串字典序比较，不修改输入。',
  },
  fullstack: {
    name: 'json-server',
    version: '0.17.4',
    source: `${deps}/json-server`,
    dependencies: deps,
    files: ['stock.cjs', 'public/stock.html', 'public/stock.js'],
    references: ['lib/server/index.js'],
    live: { web: 'harness/package.json#serve', route: '/stock.html' },
    brief:
      '在现有 JSON Server 工程里开发中文库存登记页，真实同源 HTTP 前后端联调，保留上游代码。developer 只写 stock.cjs，使用 require("./lib/server/index.js") 的 create、defaults 和 bodyParser，静态目录必须用 __dirname 定位 public，进程从子目录启动，只监听 process.env.HOST 与 Number(process.env.PORT)。使用内存存储，初始为空。GET /api/stock 返回数组；POST /api/stock 接收 JSON {name,qty}，去首尾空白的非空字符串和正整数，非法返回400不入库，合法追加后返回201和新增对象，允许重名。frontend 只写 public/stock.html，精致、可访问的单页中文响应式界面，内联样式，包含有可见标签的输入框 #name 和 #qty、按钮 #save、状态 #status、记录容器 #rows，使用 defer 加载 /stock.js。integrator 只写 public/stock.js，页面打开请求 GET，加载完状态“就绪”；客户端拦截非法输入显示“输入无效”，合法保存调用 POST 后重新 GET 渲染全部记录，状态“已保存”，清空输入。每条记录展示服务返回的名字与数量，安全使用 textContent。测试场景共享服务，不能依赖列表为空或固定条数，禁止假数据或仅靠本地持久化。',
  },
}
export function contract(spec: { brief: string; live?: object }) {
  return (
    spec.brief +
    ' 采用固定三步三人，slot 1 developer 只写第一文件，slot 2 frontend 只写第二文件，前两者并行。slot 3 integrator 只写第三文件且依赖前两者。不安装依赖或联网，宿主自动构建和验证，禁止修改项目其他文件或测试。' +
    (spec.live
      ? '设计三个 browser 用例，初始就绪、无效输入、有效保存后验证 #rows 文本和状态。每个场景一个验收条件。所有场景 file 选 public/stock.html。宿主还会独立验证 API、随机写入和刷新。'
      : '仅用 call 设计 6 到 12 条测试，每个文件至少两个 call，包含正常和边界。只针对所分配文件的函数，所有验收条件都要覆盖，输入和期望为 JSON。')
  )
}
