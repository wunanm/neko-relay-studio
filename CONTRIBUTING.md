# 参与 Neko 开发

欢迎提报问题、补充使用说明和提交代码。即使暂时没有模型账号，也可以用合成数据参与会话、驱动和审批测试。参与前请阅读[行为准则](CODE_OF_CONDUCT.md)。

## 报告问题

在 [Issues](https://github.com/wunanm/neko-relay-studio/issues) 中先搜索相似问题。新建 Issue 时，请写明以下信息。

- **环境**　Windows 版本、应用内构建号、安装版或源码版。手机问题请补充浏览器和系统版本。
- **复现**　用几行合成文本说明操作顺序、预期结果和实际结果。接力问题请注明接入方式、工友顺序、失败发生在哪一棒，以及回执是否已确认。
- **影响**　是否丢失草稿、重复调用、误写文件，或需要重启才恢复。若外部请求结果未知，请先核对调用记录，避免因重复提交产生费用。

分享截图前请遮住私人会话、文件路径、配对二维码、设备地址和账号资料。安全漏洞请按[安全政策](SECURITY.md)私下报告。

## 找到要改的地方

从 `main` 建一个主题分支，按 [README 的源码运行步骤](README.md#从源码运行) 安装依赖并使用独立开发资料目录。请勿在日用数据库或真实客户项目上跑测试。

| 改动 | 源码入口 | 建议覆盖的情形 |
| --- | --- | --- |
| 桌面和手机会话 | [群聊](frontend/src/channels) · [共享组件](frontend/src/shared) · [手机](frontend/src/phone) | 长消息、窄屏、键盘、触屏、断线补收、撤权后禁止访问 |
| 会话执行与工作台 | [执行卡](frontend/src/channels/ExecutionCard.tsx) · [执行范围](packages/protocol/execution.mts) · [服务端复核](backend/src/orchestration/routes/conversationLaunch.mts) | 话题切换、撤回、附件授权、键盘调宽、审批前原文件不变 |
| 工友接入 | [驱动目录](backend/src/orchestration/drivers) · [成员清单](backend/src/orchestration/drivers/catalog.mts) | 未安装、未登录、可派单、提交前失败、提交后结果未知 |
| 圆桌与接力 | [编排层](backend/src/orchestration) · [共享协议](packages/protocol) | 正常交付、返工、停止、超限、重启恢复、用量缺失 |
| 桌面与升级 | [主进程](desktop/main.mts) · [安装与维护脚本](desktop/scripts) | 初装、原位升级、回退、文件占用、用户资料保留 |

新增厂商时，把清单和调用逻辑放在对应驱动目录。测试应能区分外部请求是否已提交，避免自动重放结果未知的调用。手机访问范围须在服务端校验。

## 构建与测试

在仓库根目录的 PowerShell 中执行。先按 README 安装根目录及各子项目的依赖。后端开发和单测可以用 Node 22.18 及以上版本直接运行 TypeScript。

```powershell
node --test frontend/tests/drivers.test.mts backend/src/orchestration/driverRuntime.test.mts
```

桌面和安装脚本从 `.dist-node/` 读取编译产物。运行 `npm run build:node` 生成运行文件和共享协议包。开发版 Electron 和界面测试需要 `node scripts/build-node.mts --desktop` 准备本机依赖和前端资源。生成目录不提交到仓库。

提交前运行以下检查，必要时补充受影响的场景。

```powershell
npm run verify
npm test
node --experimental-transform-types --test backend/scripts/*.test.mts desktop/scripts/*.test.mts frontend/tests/*.test.mts scripts/*.test.mts
```

- `npm run verify` 检查共享协议、Biome、前后端 TypeScript、构建产物和体积。Biome 从 Git 工作区枚举文件，请使用 Git 克隆的副本。
- `npm test` 运行后端核心和集成测试。最后一条命令单独覆盖桌面、前端和维护脚本。部分平台测试需要 PowerShell 7 或额外工具链。
- 界面改动请检查桌面与手机宽度下的布局、焦点、滚动和关键操作。记录测试使用的设备或模拟视口。真实账号测试会消耗额度，请与离线回归分开记录。

## 复验会话执行与协议

在 Windows x64 上先完成 README 的开发构建，确保本地 Electron 已安装并有图形会话。下面的测试使用合成会话、本机回环服务和临时项目，无需配置付费工友。

```powershell
node --experimental-transform-types --test backend/src/orchestration/protocol.test.mts backend/src/orchestration/rpc.test.mts backend/src/orchestration/conversationLaunch.test.mts backend/src/orchestration/acpTools.test.mts frontend/tests/layers.test.mts
node --experimental-transform-types desktop/scripts/verify-conversation-ui.mts
```

桌面脚本会在仓库的同级 `Verification` 目录创建独立资料，记录流式渲染次数，并验证输入法选字不发送、Shift+Enter 换行、连续回车只建一项任务、调节分栏、检查差异、人工批准写回和多步骤计划。实测已安装的同一构建时，可向脚本传入受信的 `neko.exe` 绝对路径。不要用日用资料替换测试目录。

[共享协议](packages/protocol/rpc.mts)按操作声明请求和响应。增加操作时同步检验参数、成功回执和错误路径。前端通过 `ProtocolClient` 获取类型，上传和流式通道保留各自的传输方式。协议校验之外，服务端仍须检查会话身份、成员授权、预算和文件范围。请求结果不明时保留原幂等键，先核对回执。

## 提交 Pull Request

一次 PR 聚焦一个问题。写明用户能观察到的变化、如何复现和验证、仍未覆盖的环境。涉及数据格式或安装升级时，说明旧资料如何迁移及失败后如何恢复。界面改动可附脱敏前后对照图。

请勿提交真实账本、访问令牌、配对资料、签名密钥、私人路径、安装包或美术原稿。原创代码和文档贡献沿用 [MIT 许可](LICENSE)。新增第三方依赖或素材请标明来源和授权范围，遵循[资源使用说明](ASSETS.md)。
