<div align="center">

<img src="frontend/public/sprites/star-gem.webp" width="76" alt="Neko"/>

# Neko 1.0

**把常用的 AI 工友请进一个群，从讨论到交付都在桌面上完成。**

[下载 Windows x64 版](https://github.com/wunanm/neko-relay-studio/releases/tag/v1.0.0)　·　[三步上手](#三步上手)　·　[从源码运行](#从源码运行)　·　[参与开发](CONTRIBUTING.md)

[![Code License](https://img.shields.io/badge/code-MIT-684ba0)](LICENSE)
[![Windows](https://img.shields.io/badge/Windows-x64-3577b8)](https://github.com/wunanm/neko-relay-studio/releases/latest)

</div>

![Neko 工友群，点名、引用、交接和独立检查](docs/neko-chat.png)

*示例会话使用演示数据。可用成员、模型和额度取决于你在本机的接入。*

## 三步上手

1. **接入工友。** 在「工友」里检查本机客户端和账号。可以让小龙使用 Codex，让猫猫和小克通过 Antigravity 工作。Claude Code 也保留了独立入口。模型订阅或 API 费用由各服务商收取。
2. **建群讨论。** 在「消息」点 ＋ 建群。先拖入一份测试文件，输入「@猫猫 @小克 请各找出一个可能导致重复扣库存的输入」。建群和本机留言不会调用模型，点名会向对应服务发送选中的内容。
3. **把讨论变成交付。** 选择「转任务」，核对目录、成员、预算和测试。打开工作台看进度、Diff、终端、文件和预览。需要人工确认时，核对候选后再写入。

| 想做的事 | 从哪里开始 |
| --- | --- |
| 写一条简短通知 | 在会话里点名一位工友。无需组织多人会审 |
| 找人独立核对 | 指定另一位工友与允许的返工次数，在会话中查看修订稿 |
| 处理工程审查中断 | 符合条件时保留开发结果，重试或更换审查人。若调用结果未知，先核对原回执 |
| 找到昨天的成果 | 在任务列表查交付物，回到对应讨论。工作台也提供项目记忆、学习和动态 OpenUI 卡片 |

## 下载与升级

**[安装程序](https://github.com/wunanm/neko-relay-studio/releases/download/v1.0.0/Neko-Relay-Studio-5.0.6-win-x64.exe)** · [校验文件](https://github.com/wunanm/neko-relay-studio/releases/download/v1.0.0/Neko-Relay-Studio-5.0.6-win-x64.exe.sha256) · [版本说明](https://github.com/wunanm/neko-relay-studio/releases/tag/v1.0.0)

**1.0 是首个开源版本。** 为兼容内部预览版 5.0.5 的原位升级，Windows 安装程序、应用内版本和更新清单显示 **5.0.6**。请选择同一安装目录，并先备份资料和自己的项目。

当前构建使用本机测试签名，没有受信任的 Windows 发布者证书或时间戳。请在运行前核对 SHA-256，系统拦截时不要关闭安全防护。也可以自行构建。

```powershell
Get-FileHash -Algorithm SHA256 -LiteralPath .\Neko-Relay-Studio-5.0.6-win-x64.exe
```

```text
215355234ba28d66a96f16dff6e64df3cfcf60ca2fc2dd6b4dfc575b17935a08
```

## 数据与费用

任务、历史和本机学习默认保存在本机。使用外部成员时，需求、选中的附件及任务所需上下文会交给对应服务。请勿发送密钥或未授权材料。账本按成员回执显示用量，缓存、推理、订阅额度和实际账单可能采用不同口径。未知金额不等于免费。

本机学习用于在有足够同类记录时辅助选人，可以暂停。独立审查和自动测试仍可能遗漏问题。重要项目请保留版本控制和独立备份。

## 从源码运行

在 Windows x64 上使用 Node.js 22.23.4 和 npm。下面使用独立开发资料目录，在仓库根目录的 PowerShell 中执行。

```powershell
$env:NEKO_HOME = Join-Path $env:LOCALAPPDATA 'Neko Relay Studio Dev'
$env:NEKO_LIBRARY = Join-Path $env:NEKO_HOME 'library-v1'
$env:NEKO_CHECKPOINTS = Join-Path $env:NEKO_HOME 'checkpoints'
npm --prefix backend ci
npm --prefix desktop ci
npm --prefix frontend ci
npm --prefix frontend run build
npm --prefix desktop run brand
npm --prefix desktop start
```

检查代码与运行回归测试

```powershell
npm --prefix frontend run check:js
node --test desktop/scripts/*.test.mjs frontend/tests/*.test.mjs scripts/*.test.mjs
npm --prefix backend test
```

部分集成用例需要额外的 Python、Go、Rust 或本地客户端环境。打包 Windows 版还需 Inno Setup 6，执行 `npm --prefix desktop run package:win`。本仓库包含运行用插画和本地语义检索模型，不包含私人开发记录、签名密钥、账号或原画源文件。

## 代码与社区

[桌面入口](desktop/main.mjs) · [会话前端](frontend/src/channels) · [编排引擎](backend/src/orchestration) · [成员驱动](backend/src/orchestration/drivers)

[MIT 代码许可](LICENSE) · [插画、品牌和第三方资源](ASSETS.md) · [行为准则](CODE_OF_CONDUCT.md) · [安全政策](SECURITY.md) · [贡献指南](CONTRIBUTING.md)
