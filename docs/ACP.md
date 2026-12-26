# 工友群的长连接与账号隔离

Neko 在群聊和私聊的纯文字咨询中，可以通过 Agent Client Protocol（ACP）复用本地进程。表中的变量由桌面宿主在启动时读取。切换账号、变更登录资料或更新程序后请完全退出 Neko 再启动。

| 接入 | 启动和启用条件 | 握手失败时 |
| --- | --- | --- |
| Antigravity | 已启用猫猫，且本机 `agy acp --help` 同时提供 stdio、沙箱、自定义工具限制和关闭默认定制的选项 | 提交前可以回到原型号的咨询 CLI。设 `NEKO_AGY_ACP=0` 可停用 ACP |
| OpenCode（实验性） | 已启用并配置 OpenCode，确认登录归属且程序支持 [`opencode acp`](https://opencode.ai/docs/cli/acp/) | 提交前可回到 [`opencode run --standalone`](https://opencode.ai/docs/cli/commands/)。旧版 1.19.6 仅支持经过探测的 `--pure` 路径。设 `NEKO_OPENCODE_ACP=0` 可停用 ACP |
| Claude Code（实验性） | 已启用并配置 Claude Code，另行准备 [Claude Agent ACP 适配器](https://github.com/agentclientprotocol/claude-agent-acp)。以 `NEKO_CLAUDE_ACP_EXECUTABLE` 指定可信程序的本机绝对路径，或在可信 PATH 中安装后设 `NEKO_CLAUDE_ACP=1` | 提交前可回到 Claude Code CLI。设 `NEKO_CLAUDE_ACP=0` 可停用适配器。Neko 不下载或执行 npm 包装脚本 |
| Kimi Code（实验性） | 单独启用下文的原生 [`kimi acp`](https://moonshotai.github.io/kimi-cli/en/reference/kimi-acp.html) | 中断并显示失败，绝不自动改用 Moonshot API |
| Codex | 使用 Codex 自己的 app-server 协议 | 只复用进程，每轮新建临时线程，结束后取消订阅 |

## Antigravity 会话认证与型号确认

- 通过 [Google 官方 ACP 说明](https://antigravity.google/docs/ide/extensions/acp/)中的本机登录方式接入。使用 Windows 同一用户的登录环境，先确认 Neko 使用的 agy 路径、网络和用户配置目录。无权访问登录存储或网络的受限环境也可能收到 -32000。仅凭此错误不能断定用户已登出。
- 登录确实失效时，由用户在正常终端中执行同一程序的 `agy acp --login`，按 Google 指引完成授权后重试。Neko 不代填授权码、不搬运登录凭证、不自动弹出登录。连接遇到认证错误时使用 ACP_AUTH_REQUIRED 记录原因，暂停探测 60 秒。只有没提交过提示词的咨询才可退回同型号原有 CLI。
- 1.6.4 的型号目录提供完整档位，配置分为型号与思考等级。Neko 先确认型号，依据新型号返回的可选等级设定档位，发送前再次确认二者一致。找不到指定档位或回执不一致时不向该会话提交。首次冷启动时，进程初始化最多 20 秒。初始化成功后，新建会话与选档共用接下来的 20 秒，两段合计最多 40 秒。复用时只给会话和选档 20 秒，选档不会重置计时。取消和本轮总时限仍优先。单次超时或型号不可用不会让其他型号一起进入冷却。

## 接入独立的 Kimi Code 登录

原来的 Kimi 继续走 Moonshot API，保留原有密钥管理和计费规则。Kimi Code 使用自己的登录、额度和账本记录，仅提供纯文字咨询。两条渠道都可以保留。没有对应账号时无需配置。

1. 为 Neko 准备单独的本机登录目录。仅在准备登录的终端中将 `KIMI_SHARE_DIR` 指向该目录，通过已安装且可信的官方 CLI 执行 `kimi login`。Neko 不会自动启动授权。
2. 核对该目录内的 `config.toml` 中实际存在的 `[models."kimi-code/…"]` 项，使用由官方登录生成、提供商为 `managed:kimi-code` 的准确型号。不要把配置或凭据发到群里。
3. 启动 Neko 时设置下表中的四个变量。配置完整后在工友列表选择 **Kimi Code**。只配置 Moonshot 密钥不会开启 Kimi Code。

| 环境变量 | 值 |
| --- | --- |
| `NEKO_KIMI_ACP` | `1` |
| `NEKO_KIMI_ACP_EXECUTABLE` | 本机可信的 Kimi Code CLI 绝对路径。Windows 仅接受 exe |
| `NEKO_KIMI_ACP_PROFILE` | 上述专用登录目录的本机绝对路径 |
| `NEKO_KIMI_ACP_MODEL` | 上述完整型号键，包含 `kimi-code/` 前缀。仅在该模型支持时追加 `,thinking` |

Neko 仅检查登录文件元数据，从配置中提取选定型号和上下文长度。每个进程有单独的临时工作目录及配置，凭据目录通过 Windows 目录联接提供给官方 CLI，以便它正常刷新登录。临时配置仅允许 Kimi Code 官方服务。它不会携带 Moonshot 密钥、自定义服务、插件或 MCP 配置。凭据更新可能导致之前的绑定失效，此时重新启动 Neko 并核对选择。若本机不支持目录联接、使用其他登录存储、未登录或版本不兼容，该渠道会停止发送。

## Codex 与结构化接力

Codex 通过本机 app-server 走 stdio。普通咨询与结构化接力可以复用进程，每轮重新核对账号及额度，接力决定通过 `turn/start.outputSchema` 约束。临时线程不在轮次之间共享历史。只有完成本轮并成功取消订阅的进程才会重新入池。其他 ACP 入口按纯文字咨询启用，工程执行和接力保留各自的能力与授权检查。

## 复用、失败和费用

* 进入群聊或聚焦输入框时，Neko 可以为当前选中的 Antigravity 工友预先建立空会话并确认型号。同一频道和席位在 30 秒内只请求一次。预热只传递频道、版本与席位标识，草稿、附件和历史不会发给工友。发送时仍会核对账号、额度和权限。
* 设 `NEKO_NATIVE_ACP=0` 可停用本表中的 ACP 接入，设 `NEKO_ACP_REUSE=0` 可关闭 ACP 进程复用与预热。每个连接池默认保留最近使用的 4 个空闲进程，宿主常驻内存超过 380 MiB 时收缩至 2 个。回收从最早空闲的一项开始，不影响正在执行的轮次。默认空闲 10 分钟、累计 16 轮或创建 16 个会话后回收进程。
* 只有宿主提供明确账号绑定时，Antigravity 才允许同一驱动、可执行程序和账号跨席位复用进程。没有账号标识时，进程保留频道和席位隔离。每个新会话使用独立的临时目录，只有频道、版本、型号、话题与席位匹配，且本轮选中的历史与前一轮完成后的内容完全一致，才会沿用对话。撤回、隐藏、清空及历史裁剪后会在可用的热进程中新建会话。禁用历史、显式引用和新对话也不会续用旧会话。
* 客户端拒绝文件、终端和授权 RPC，发现咨询中调用工具会停止本轮。协议层拒绝不能替代操作系统沙箱，请仅启用可信的本地程序和适配器。
* 仅在能确认尚未发送提示词时允许退回原渠道。提交后的超时、断开、协议错误或结果不完整都保留“未确认”，不会自动重发。CLI 内部的服务请求由各厂商管理。Neko 按真实回执登记令牌用量，缺失部分保持待核对，不猜测价格或将未知费用记成零。
* 本仓的子进程测试覆盖握手、权限拒绝、账号变化、跨群隔离和断开后不重发。真实账号、模型与额度需要单独验收。
