# 构建体积和桌面首屏基线

在仓库根目录执行。预算定义和失败条件集中在 [check-budgets.mjs](../scripts/check-budgets.mjs)。前端构建通过 npm 的 postbuild 触发静态检查。Windows、macOS 和 Linux 原生打包脚本在生成安装文件后自动运行全套检查，通过后才生成更新元数据。

```powershell
npm.cmd --prefix frontend run build
node scripts/check-budgets.mjs
node --test scripts/check-budgets.test.mjs
```

单独复验安装包时运行 `node scripts/check-budgets.mjs <应用可执行文件> <同一构建的安装包>`。它会启动指定程序，请只使用可信的本机构建。桌面测量要求有图形会话，Linux 使用原生显示环境或虚拟显示器。没有可执行文件和安装包时只检查静态资源和依赖，不产生运行时结论。

| 项目 | 上限 | 口径 |
| --- | ---: | --- |
| 首次静态加载 JS / CSS | 345 / 120 KiB | 入口、预加载与静态依赖去重后的原始字节，另记 gzip |
| 工友群首屏 JS / CSS | 505 / 155 KiB | 加入三次加载中 Chromium 实际请求的延迟模块和样式，按文件取并集 |
| 冷启动 | 5000 ms | 启动独立进程到 React 群聊主导航挂载并有布局的耗时，三次取中位数 |
| 空闲内存 | 550 MiB | 每次就绪后等 3 秒，每 500 ms 采样一次，取 5 次的中位数，再取三次启动的中位数 |
| 安装包 | Windows 195 MiB，Linux 210 MiB，macOS 240 MiB | 最终 EXE、deb 或 DMG 的文件长度 |
| 直接依赖 | 运行 21，开发 13 | 三个 npm 项目分别计数，项目内合并运行、可选和 peer 名称 |

初版阈值按本机 Windows 运行和安装包体积留出余量，非 Windows 包体积上限为预设，需在相应原生主机校准。不要在 CI 中自动将测量值写回上限。回归先查新增依赖、提前加载、主线程工作量与压缩策略。确需调整时，提交变更前后同口径的数据和理由。

## 隔离和复核

每次运行创建独立的临时用户目录，禁用真实工友接入，隐藏窗口并正常退出。冷启动使用空白应用资料，操作系统文件缓存可能已热。计时不含安装、真实账号登录和首个模型回复。内存按 Electron [app.getAppMetrics](https://www.electronjs.org/docs/latest/api/app#appgetappmetrics) 返回的各进程 [workingSetSize](https://www.electronjs.org/docs/latest/api/structures/memory-info) 求和，共享页可能重复计算，结果不等于独占物理内存。

每次成功取样会在 `desktop/build/budgets/` 留下带版本、平台与时间的 JSON。桌面另在安装包旁生成 `.budgets.json`，包括逐轮样本和加载清单。超限返回非零并保留结果。缺文件、数据不全、启动超时、无渲染进程或启动了错误版本都会失败。脚本不采集对话、凭据或项目正文。
