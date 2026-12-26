<div align="center">

<img src="frontend/public/sprites/star-gem.webp" width="76" alt="Neko"/>

# Neko 1.1

**让几位 AI 工友在同一个群里读代码、讨论方案、互相复核。你来决定哪些修改可以写回。**

[下载 Windows x64 版](https://github.com/wunanm/neko-relay-studio/releases/tag/v1.1.0)　·　[三步上手](#三步上手)　·　[手机协作](#手机协作)　·　[从源码运行](#从源码运行)　·　[参与开发](CONTRIBUTING.md)

[![开源版本 1.1.0](https://img.shields.io/badge/Neko-1.1.0-7852ae)](https://github.com/wunanm/neko-relay-studio/releases/tag/v1.1.0)
[![Windows x64](https://img.shields.io/badge/Windows-x64-3577b8)](#下载与升级)
[![代码许可 MIT](https://img.shields.io/badge/code-MIT-427965)](LICENSE)

</div>

![Neko 1.1 工友群示例，展示点名、引用、交接和独立核对](docs/neko-chat.png)

*Neko 1.1 桌面端 · 猫猫给出检查思路，小克接手复核。截图使用演示数据，可用模型取决于本机接入。*

## 三步上手

假设你在排查一个问题。顾客只点了一次「提交订单」，库存却扣了两次。

1. **把工友请进群。** 在「工友」检查本机接入，在「消息」点 ＋ 建群。可以让小龙用 Codex，让猫猫和小克通过 Antigravity 使用 Gemini 和 Claude，让大肥鱼通过百炼使用 DeepSeek。接入一位就能开始私聊。
2. **先查一遍代码。** 在「群项目」关联目录，选一位支持只读查阅的工友，勾选「探索」，再发送「从提交订单到扣库存，哪些地方可能重试？请列出文件和函数」。发出后只授权本次查阅，回复里可以展开阅读记录。
3. **再决定改哪里。** 引用发现，请另一位工友核对。选中合适的回复点「转任务」，写清验收条件，例如「同一订单重复提交两次，库存只减少一次」。在右侧「任务详情」里查看进度、差异、终端和预览，确认后再写回。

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

<details>
<summary>查看圆桌讨论和手机审批示例</summary>

选好议题和工友，检查调用上限，再发起讨论。

![三位工友参加圆桌，开启交叉质询和生成纪要](docs/roundtable.png)

手机端可以在授权范围内查看交付内容，再决定是否采纳。

<img src="docs/mobile-approval.png" width="300" alt="手机端显示待确认交付与核对结果"/>

</details>

## 下载与升级

**[Windows x64 安装程序](https://github.com/wunanm/neko-relay-studio/releases/download/v1.1.0/Neko-Relay-Studio-6.2.2-win-x64.exe)**　·　[SHA-256 校验文件](https://github.com/wunanm/neko-relay-studio/releases/download/v1.1.0/Neko-Relay-Studio-6.2.2-win-x64.exe.sha256)　·　[版本说明](https://github.com/wunanm/neko-relay-studio/releases/tag/v1.1.0)

**GitHub 上的 Neko 1.1 对应桌面构建 6.2.2。** 从 1.0 升级时，应用内版本会从 5.0.6 变成 6.2.2。安装程序和更新清单沿用递增的构建号，便于识别升级与回退。先在「版本与数据」备份资料，另行备份自己的项目。退出应用后安装到原目录。

在下载目录打开 PowerShell，计算哈希并与下方完整值核对。

```powershell
Get-FileHash -Algorithm SHA256 -LiteralPath .\Neko-Relay-Studio-6.2.2-win-x64.exe
```

```text
aef8da3372f9c92e3543451a5ae29d47dd34c338222bbd42dbbc2f94e618e24c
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

npm --prefix backend ci
npm --prefix desktop ci
npm --prefix frontend ci
npm run build:node
npm --prefix frontend run build
npm --prefix desktop run brand
npm --prefix desktop start
```

环境变量仅对当前 PowerShell 会话及其子进程生效。下次调试时重新设置这三个变量。修改前端后重新构建，测试命令和目录说明见[贡献指南](CONTRIBUTING.md)。

## 代码与社区

[桌面入口](desktop/main.mts)　·　[会话界面](frontend/src/channels)　·　[编排引擎](backend/src/orchestration)　·　[成员驱动](backend/src/orchestration/drivers)　·　[共享协议](packages/protocol)

原创代码和文档文字采用 [MIT 许可](LICENSE)。角色插画、截图、品牌和第三方资源适用各自的[使用说明](ASSETS.md)。

[贡献指南](CONTRIBUTING.md)　·　[行为准则](CODE_OF_CONDUCT.md)　·　[安全政策](SECURITY.md)
