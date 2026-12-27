# Neko 工友驱动接入与验证

本指南供新增驱动的开发者、审核 PR 的维护者和本机验收人员使用。设计参考 [harness-bus 的原生 CLI 分层](https://github.com/leaveWhite9088/harness-bus)，按厂商隔离适配器，由宿主统一决定账户、权限、计量和接力。下面的接口和命令适用于 Neko。

## 桌面接入

打开「Agent 接入中心 → 实验性接入」，选择 Claude Code、OpenCode、Kimi 或 Kimi Code。

- Claude Code 和 Kimi Code 可点「探测本机 ACP」，核对来源与型号后保存。接力、工程文件和费用权限见 [ACP 接入说明](ACP.md#在桌面启用-acp)。
- 使用手动文本路径的 Claude Code 与 OpenCode 先在官方客户端登录，再在系统文件框选择可信的本机程序。Windows 需选 .exe 文件。Claude Code 填模型 ID，OpenCode 填“服务商/模型 ID”。
- Kimi 使用 Moonshot API。在本机填写密钥和模型 ID，地址固定为 api.moonshot.cn。系统凭据加密不可用时，桌面绑定不会写入。
- 保存后本机绑定优先于同名启动配置，已有会话更换配置时需重新确认型号。移除后同名启动配置保持停用，需手动开启。
- 「测试连接」只检查客户端或模型目录。「真实自检」经二次确认后向对应的单人自检群发一次固定问题，不附带历史、项目或附件。调用会消耗额度或产生费用，账本可在该群查看，未确认的请求不自动重发。通过自检只能说明这次调用收到回复。

这些驱动仍为实验性接入。下面的开发者验证脚本只读取启动环境，不读取桌面保存的配置。

## 命令行验证

在仓库根目录用 Node.js 22 运行。每次只检测启动进程中的配置。密钥由宿主进程提供，避免写进仓库、命令行、截图、报告或群消息。修改配置后重新启动客户端。

| 目标 | 协议 | 启动环境 | 免计费检查能确认什么 |
| --- | --- | --- | --- |
| `claude` | Claude Code CLI | `NEKO_CLAUDE_ENABLED=1`、`NEKO_CLAUDE_EXECUTABLE`、`NEKO_CLAUDE_MODEL` | 可执行文件、必需参数、官方登录状态 |
| `kimi` | Moonshot API | `NEKO_KIMI_ENABLED=1`、`KIMI_MODEL`、`MOONSHOT_API_KEY` | 只确认配置，密钥与模型权限需真实请求验证 |
| `opencode` | OpenCode CLI | `NEKO_OPENCODE_ENABLED=1`、`NEKO_OPENCODE_EXECUTABLE`、`NEKO_OPENCODE_MODEL` | 可执行文件、参数、指定服务商的登录状态 |

- CLI 需使用可信可执行文件的绝对路径。Windows 需要 `.exe`。在相应客户端登录后启动 Neko。Claude Code 使用单一型号标识，OpenCode 使用 `服务商/型号`。
- 小克可有多种接入。即使 Antigravity 内的 Claude 已经验证，也不能替代 Claude Code CLI 的验证。Kimi 使用 Moonshot 按量计费接口，下表的 `kimi` 检查不覆盖 Kimi Code CLI。
- 三条接入的「实验性支持」由版本清单标注。配置完整、登录成功、连接测试通过和真实模型通过是四种不同证据。真实回执经复审后再调整对应清单，任何一次本机检测都不会自动改动发布状态。

```powershell
node --test backend/scripts/driver-smoke.test.mts
node backend/scripts/driver-smoke.mts --probe
```

默认与 `--probe` 一致，不提交模型请求。零计费回归完成后，只有获得账户持有人授权时才执行下一组中的一条命令。每个已就绪目标最多提交一次独立合成题，模型请求可能消耗额度。以下两种写法是不同的测试范围，避免重复执行。

```powershell
node backend/scripts/driver-smoke.mts --live claude
node backend/scripts/driver-smoke.mts --live
```

可用空格分隔多个目标。目标重复或不在清单中时整次拒绝执行。每个目标使用独立临时数据库，创建一对一会话，点名精确驱动，发送一次带随机标记的算术题，再从会话读取回复和用量回执。没有关联项目或用户历史。脚本只清理自己的临时目录，第三方客户端可能保存自身运行记录。

标准输出为一份可留存的 JSON。单项验收同时检查 `mode=live` 和对应目标的 `status=passed`。只有同一次运行中三家全部实际通过，`allLivePassed` 才会为 `true`。单家通过、免计费检查和注入测试替身的 `fixture` 结果均不满足这一条件。若进程带有 `NEKO_SIMULATION=1`，脚本会以 `SIMULATION_NOT_ALLOWED` 阻止实测。

发送前按指定接入与型号选路。发送后核对双方消息中的成员、驱动与型号、随机题目的答案和正数输入输出用量，另从本次临时账本只读核对服务商、会话和历史条数。对 OpenCode，这里的服务商指 Neko 接入层的 OpenCode，具体上游由 `服务商/型号` 指定。报告证明该配置完成一次私聊，不证明账号所有权、实际扣款金额、接力能力或长期稳定性。检查失败应先核实账单和现有回执，脚本不会自动补发。进程退出码 0 表示所选模式全部通过，1 表示至少一项阻塞或失败，2 表示参数或运行环境出错。

| 状态或代码 | 下一步 |
| --- | --- |
| `configured` / `authenticated` | 仅通过配置或登录检查，等待实际验证 |
| `CONFIG_REQUIRED` | 按 `missing` 填写缺失配置名，检查开关值为 1 |
| `CLI_LOGIN_REQUIRED` / `CLI_MODEL_UNAVAILABLE` | 在官方客户端检查目标服务商的登录状态和模型权限 |
| `CLI_FEATURE_MISSING` / `CLI_NOT_READY` / `DRIVER_NOT_READY` | 检查路径、型号、必要参数和版本，勿删减隔离参数 |
| `ANSWER_UNCONFIRMED` / `USAGE_UNCONFIRMED` | 检查输出格式及该型号的计量支持，保留未确认状态 |
| `ROUTE_OR_RECEIPT_MISMATCH` / `CHANNEL_CHECK_FAILED` | 在本机检查绑定、会话和账本，报告不要包含原始输出 |

## 新增厂商

源码根为 [backend/src/orchestration](../backend/src/orchestration)。新增原生 CLI 可对照 [Claude Code](../backend/src/orchestration/drivers/claude/cli.mts) 或 [OpenCode](../backend/src/orchestration/drivers/opencode/cli.mts)，HTTP 推理可对照 [本地模型](../backend/src/orchestration/drivers/local/agent.mts) 与 [Kimi](../backend/src/orchestration/drivers/kimi/agent.mts)。MiniMax Code、Qoder、豆包等 CLI 需要按各自实际的非交互能力实现适配。Ollama 或 vLLM 若提供兼容的本地聊天接口，可先评估复用已有的 `NEKO_LOCAL_MODEL` 和 `NEKO_LOCAL_PORT` 路径。

1. 在 `drivers/<vendor>/manifest.mts` 声明 `entries` 并加入 `drivers/catalog.mts`。选择唯一 `id` 或前缀，精确条目放在通配前缀之前。通过 `member` 归并同一工友的不同接入，用 `name`、`avatar` 保留个性。标注 `experimental: true`、接入指南 `guide`、本机检测 `program` 或 `requires`。仅确认接力与项目探索协议后才开启 `relay`。
2. CLI 在同目录实现 `cli.mts`，通过 `externalCli.mts` 复用 `drivers/shared/cli.mts` 的隔离执行，清单导出 `transport` 并在 `drivers/cliContract.mts` 登记连接。HTTP 驱动通过 `textAgents.mts` 绑定宿主提供的账户。不同厂商不要互相导入。
3. 特殊生命周期需要独立池时，在 `driverPools.mts` 注册工厂，由宿主注入。池提供 `members`，按需实现 `refresh`、`configure`、`close`。驱动不得反向导入编排、任务存储或上层路由模块。
4. `drivers/channelMembers.mts` 根据清单生成可选路线。前端只提交成员及不透明的选项键。路径、账户、用户目录和命令参数不得来自消息、模型输出或仓库文件。只在宿主执行前核对当前绑定，不暴露密钥、账户标识、私有推理或 CLI 原始日志。

### CLI 契约

| 字段 | 实现约束 |
| --- | --- |
| `id`、`providerId`、`displayName`、`modelParts` | 清单 ID 应与环境变量前缀、精确连接及型号校验一致 |
| `keep`、`environment(cwd)` | 按最小需要继承环境，禁用更新、仓库配置、插件及不需要的工具 |
| `help`、`required`、`authenticate(run, flags, model, env)` | 先查必需能力和登录状态，返回账户绑定或可枚举原因，探活不发送模型消息 |
| `args(model, legacy)` | 固定非交互参数，问题通过标准输入传入。缺少必要隔离能力就拒绝运行 |
| `result(stdout, model)` | 只提取公开正文和厂商提供的用量，拒绝错误记录、额外工具、错误型号与不完整结束帧 |

宿主对每个请求独立绑定账户，支持取消与超时。尚未提交时返回 `not_started`。启动后断线且结果不明时返回 `unknown`，不得把缺失的用量伪造成零。成功时返回 `succeeded`、`summary` 和实际可用的 `usage`。接力额外遵守 [submit_relay](../backend/src/orchestration/drivers/relayTool.mts) 契约，由宿主验证唯一决定并推进状态。适配器不要自行转派、执行项目工具或跳过用户审批。

### 提交验证

```powershell
node --test backend/src/orchestration/externalCli.test.mts backend/src/orchestration/driverRuntime.test.mts backend/scripts/driver-smoke.test.mts
node --test frontend/tests/drivers.test.mts frontend/tests/layers.test.mts frontend/tests/channel-boundaries.test.mts
npm.cmd --prefix frontend run verify
```

新增驱动时补齐本地假响应、未登录、缺参数、账户变更、取消、异常退出、重复请求和不完整计量的断言。把新目标加入冒烟脚本的显式允许列表，隔离其他接入。复审材料只保留日期、平台、驱动、模式、结果、耗时、用量与失败代码。若账号暂不可用，请记录阻塞原因并保留实验性标识。

## ACP 连接与选人依据

已授权的 ACP 扩展可在同一任务内复用 JSON-RPC 子进程。每轮创建独立会话和空目录，最多 16 轮，闲置 60 秒后退出。撤销授权或异常会回收进程。已提交的请求若无明确结果，保留待核对状态并停止自动重试。设置 `NEKO_ACP_REUSE=0` 可停用复用。原厂 CLI 不会自动转换为 ACP 扩展。

自动选人先核对候选、授权、能力和角色。至少 3 个有验收证据的同类任务才计入历史分，按（首次通过工作项数 + 3）/（工作项数 + 6）平滑。相同账号、连接、职责和任务类型的内置模型可以合并小版本，未知配置修订、不同账号和自定义连接各自隔离。旧预测网络仅供离线比较与预训练工具使用。
