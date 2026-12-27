<div align="center">

<img src="frontend/public/sprites/star-gem.webp" width="76" alt="Neko"/>

# Neko 1.3

**让几位 AI 工友在同一个群里读代码、讨论方案、互相复核。你来决定哪些修改可以写回。**

[下载 Windows x64 版](https://github.com/wunanm/neko-relay-studio/releases/tag/v1.3.0)　·　[三步上手](#三步上手)　·　[手机协作](#手机协作)　·　[从源码运行](#从源码运行)　·　[参与开发](CONTRIBUTING.md)

[![开源版本 1.3.0](https://img.shields.io/badge/Neko-1.3.0-7852ae)](https://github.com/wunanm/neko-relay-studio/releases/tag/v1.3.0)
[![Windows x64](https://img.shields.io/badge/Windows-x64-3577b8)](#下载与升级)
[![代码许可 MIT](https://img.shields.io/badge/code-MIT-427965)](LICENSE)

</div>

![在任务详情中核对外部修改和工友的修改，选择要保留的内容](docs/workspace-review.png)

*Neko 1.3 桌面端 · 两处修改碰到同一行时，在写回前逐段核对。截图使用演示数据。*

## 1.3 有哪些变化

- **保留同时发生的修改。** 你在另一个编辑器里改了无关文件，工友仍能交付。同一文件中互不重叠的改动会合并成新候选，等你看过最终差异再写回。冲突可逐段选择。
- **工友只拿到获准的快照。** 每个工作区有独立的文件和 Git 元数据，不接入原仓对象库或历史。大批小文件可提前准备，交付前再核验。
- **任务记录按需读取。** 查看列表时先读摘要，打开任务再载入明细。过去的操作回执继续保留所引用的内容。
- **更容易核对发出的材料。** 转任务时，主动上传的文本和项目源码引用分开选择。窄窗口下仍可返回会话和断开手机。长差异可以分段浏览。

**5,000 个文件实测**　Linux 内存文件系统从零创建工作区用时 80.50–118.38 毫秒。Windows 11 的 NTFS 从零创建用时 **3,520.78 毫秒**。提前建好后，重新核验并交给另一进程用时 59.92–67.99 毫秒。预建尚未完成时，工友仍需等待。安装后另做的 24 次调度复验有一次用时 354.34 毫秒。 [了解测试条件和限制](docs/PERFORMANCE.md#工作区耗时)

## 怎样分工和审批

- 智能编排可以把纯文本任务和范围明确的单文件修改直接交给一位工友。需要判断范围时，先请一位轻量工友分流。跨模块改动、指定测试套件或多人分工仍保留完整规划。
- 在桌面确认本轮成员、权限和预算后，符合条件的任务可以直接在隔离工作区开始。修改不会直接写回原项目。已有授权不够或需要运行项目脚本时，应用会要求核对计划。
- 局部错误可以在原工作区续修。需要换人时只用已授权的工友。新增路径或调整计划须重新确认。上次调用是否执行还不明确时，先核对回执。
- 常用手机可以单独记住 7 天的会话和计划审批权限。文件写回始终需要另行授权。[查看手机协作说明](#手机协作)

关于自动分流、测试和费用边界，见[智能编排说明](docs/ORCHESTRATION.md)。启动优化、备份和临时文件清理见[桌面维护说明](docs/PERFORMANCE.md)。

## 三步上手

假设你在排查一个问题。顾客只点了一次「提交订单」，库存却扣了两次。

1. **把工友请进群。** 在「工友」检查本机接入，在「消息」点 ＋ 建群。可以让小龙用 Codex，让猫猫和小克通过 Antigravity 使用 Gemini 和 Claude，让大肥鱼通过百炼使用 DeepSeek。接入一位就能开始私聊。
2. **先查一遍代码。** 在「群项目」关联目录，选一位支持只读查阅的工友，勾选「探索」，再发送「从提交订单到扣库存，哪些地方可能重试？请列出文件和函数」。发出后只授权本次查阅，回复里可以展开阅读记录。
3. **再决定改哪里。** 引用发现，请另一位工友核对。选中合适的回复点「转任务」，写清验收条件，例如「同一订单重复提交两次，库存只减少一次」。在右侧「任务详情」里查看进度、差异、终端和预览，确认后再写回。

<details>
<summary>查看转任务时的资料选择和授权示例</summary>

示例选中了工友原稿和本轮文本附件。展开「预览提交的需求和参考资料」可以核对本轮提交的文字。还需在底部确认授权范围、调用上限和时限。

![新建工程任务，四份参考资料中选择两份，底部显示权限和预算](docs/task-consent.png)

</details>

## 什么时候用圆桌，什么时候用接力

| 你想得到什么 | 怎么做 |
| --- | --- |
| 几份独立意见 | 在群里输入「这个方案请 @猫猫 和 @小龙 各找一个反例」。一次最多点名 4 位，每位单独计量。 |
| 一份可比较的方案 | 在主群打开「圆桌讨论」，选 2–4 位。大家先独立回答，再按需交叉质询、生成纪要。圆桌只带议题，请在议题中写明已知事实。 |
| 一份核对过的结果 | 用「交接」逐次确认，或授权本轮接力。指定核对人、调用上限和可返工次数，常用组合可以保存为本群默认。 |
| 先自己整理资料 | 选「备忘」只在本机记一条消息。也可以在「群项目」中搜索文件、查看源码，选好片段后再发给工友。 |

普通会话可一次附上最多 6 个文件。新群默认携带最近的问答，可以在「更多选项」关闭。点发送前请看清收件人，群里没有点名时也可能调用工友。

## 手机协作

电脑可以接网线，手机连同一可信局域网的 Wi-Fi。手机浏览器通过电脑上的 Neko 工作，电脑需要保持开机并运行应用。

1. 在电脑右上角点「手机协作」，只勾选需要共享的会话或任务，选择时长，点「开启局域网共享」。
2. 手机扫码打开，在两端核对配对数字并在电脑确认。遇到不认识的证书或安全警告时先停下，核对地址与证书，勿将二维码或配对码发给他人。
3. 默认仅查看。按需在电脑授权后，可用手机参与群聊、私聊、接力和审批。用完关闭共享，或撤销该设备的权限。

常用手机可在「常用手机与证书」开启固定地址。默认使用端口 52147，端口受限或被占用时尝试 42147。地址或端口变化需重新配对。首次配对时选择记住手机，30 天内再次打开同一地址、共享相同的会话和任务时，可免扫码查看。还可以单独勾选「记住此设备的操作权限」，在 7 天内、同一局域网段恢复已选的会话发言与咨询、计划审批。交付审批、写入文件、补充要求和新建任务每次都要重新授权。更换网段或超过 7 天后仅恢复查看权限。

每次共享都要在电脑开启。点标题栏「手机已连接 · 一键断连」会结束本次共享，保留已记住的授权。要取消后续重连，请在「手机协作」撤销在线设备或选择「忘记已配对手机」。重新扫码且只授权本次连接时，旧设备授权会被移除。若提示授权记录无法保存，请先关闭共享，恢复磁盘写入后清除授权记录，再重新配对。

<details>
<summary>查看授权、断连和手机审批示例</summary>

首次配对时单独勾选可记住的操作，弹窗会列出本次可恢复的权限。演示使用本机测试地址，核对码已隐藏。

![桌面授权面板，显示七天权限与写回限制](docs/phone-permissions.png)

连接期间，桌面标题栏提供随时断开的入口。

![工友群标题栏的手机连接状态和断连按钮](docs/phone-connected.png)

选好议题和工友，检查调用上限，再发起讨论。

![三位工友参加圆桌，开启交叉质询和生成纪要](docs/roundtable.png)

手机端可以在授权范围内查看交付内容，再决定是否采纳。

<img src="docs/mobile-approval.png" width="300" alt="手机端显示待确认交付与核对结果"/>

</details>

## 下载与升级

**[Windows x64 安装程序](https://github.com/wunanm/neko-relay-studio/releases/download/v1.3.0/Neko-Relay-Studio-6.4.0-win-x64.exe)**　·　[SHA-256 校验文件](https://github.com/wunanm/neko-relay-studio/releases/download/v1.3.0/Neko-Relay-Studio-6.4.0-win-x64.exe.sha256)　·　[签名更新清单](https://github.com/wunanm/neko-relay-studio/releases/download/v1.3.0/Neko-Relay-Studio-6.4.0-win-x64.exe.update.json)　·　[版本说明](https://github.com/wunanm/neko-relay-studio/releases/tag/v1.3.0)

**GitHub 上的 Neko 1.3.0 对应桌面构建 6.4.0。** 从 1.2.0 升级时，应用内版本会从 6.3.1 变成 6.4.0。

**这次升级会迁移任务库。** 先在「版本与数据」创建备份。退出 Neko 后另存一份完整应用资料，独立备份项目，再安装到原目录。旧版不能直接打开迁移后的任务库。回退时请恢复升级前的整套应用和资料。[查看升级与回退步骤](docs/WORKSPACE.md#升级前先备份)

在下载目录打开 PowerShell，计算哈希并与下方完整值核对。

```powershell
Get-FileHash -Algorithm SHA256 -LiteralPath .\Neko-Relay-Studio-6.4.0-win-x64.exe
```

```text
e1ef342f22da11568d80bf2162abe4ac515aef8c73ae15688e85b8459edff3dc
```

这个构建使用本机测试签名，尚无 Windows 受信任发布者签名。哈希可用来核对文件是否一致。哈希不符或系统拦截时请停止安装，保留系统防护，不要导入测试签名证书。

## 数据与费用

- 会话、任务和学习记录默认保存在电脑。使用外部工友时，问题、勾选的附件、相关历史或经授权查阅的代码可能发送给对应服务。只读探索允许读取代码，选目录前请确认这些内容可以交给所选服务。
- 建群和本机备忘不调用模型。多人提问、圆桌、接力和重新生成可能消耗多次额度。安装包不含账号或额度，费用以服务商账单为准。若回执未确认，先核对记录再决定是否重试。
- 单独接入的 **Claude Code、Moonshot Kimi、OpenCode** 仍属实验性支持。通过 Antigravity 使用 Claude 与独立 Claude Code 是两条接入路径。

## 从源码运行

在 Windows x64 上准备 Git、Node.js 22.18+ 和 npm。本版使用 Node.js 22.23.4 验证。用 PowerShell 克隆仓库，将开发资料放到独立目录，避免测试影响日常会话。

```powershell
git clone https://github.com/wunanm/neko-relay-studio.git
Set-Location neko-relay-studio
$env:NEKO_HOME = Join-Path $env:LOCALAPPDATA 'Neko Relay Studio Dev'
$env:NEKO_LIBRARY = Join-Path $env:NEKO_HOME 'library-v1'
$env:NEKO_CHECKPOINTS = Join-Path $env:NEKO_HOME 'checkpoints'

npm ci
npm --prefix backend ci
npm --prefix desktop ci
npm --prefix frontend ci
npm run build:node
npm --prefix frontend run build
npm --prefix desktop run brand
npm --prefix desktop start
```

如需编译工作区加速组件，请先准备 C++ 构建工具并运行 `npm run build:workspace`，详见[构建和验证隔离对象池](docs/WORKSPACE.md#构建和验证隔离对象池)。

环境变量仅对当前 PowerShell 会话及其子进程生效。下次调试时重新设置这三个变量。修改前端后重新构建，测试命令和目录说明见[贡献指南](CONTRIBUTING.md)。

## 代码与社区

[桌面入口](desktop/main.mts)　·　[会话界面](frontend/src/channels)　·　[编排引擎](backend/src/orchestration)　·　[成员驱动](backend/src/orchestration/drivers)　·　[共享协议](packages/protocol)

原创代码和文档文字采用 [MIT 许可](LICENSE)。角色插画、截图、品牌和第三方资源适用各自的[使用说明](ASSETS.md)。

[贡献指南](CONTRIBUTING.md)　·　[行为准则](CODE_OF_CONDUCT.md)　·　[安全政策](SECURITY.md)
