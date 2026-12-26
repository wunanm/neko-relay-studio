# 桌面安装清单与跨平台升级验收

Windows 支持 x64 安装器。Linux 的 deb 和 macOS 的 DMG 仅为原生主机预览，支持 x64、arm64。预览签名用于核对构建和更新来源，正式发布仍需独立的签名、各平台实机与发布授权。

## 共同规则

`desktop/scripts/runtime-inventory.cjs` 按文件计算 SHA-256，先用普通文件组成的路径表核对目标，再从旧清单筛选本次不再提供且内容未修改的文件。清单中的路径只能匹配实际遍历到的相对路径。用户资料、工具、项目目录不属于新旧清单差集的扫描目标。

| 平台 | 清单位置和范围 | 旧文件处理 |
| --- | --- | --- |
| Windows | 应用目录的 `neko-runtime.json`，包含主程序、根目录运行文件、语言包和 `resources/app` | Inno 在独立临时目录加载新包中的校验程序。更新完成并验证后，将旧文件移动到应用旁的 `Neko-retired-*`。清单写入失败会撤销已执行的移动。历史无清单版本只处理已有的明确旧产物匹配项。 |
| Linux | `/opt/neko-relay-studio/resources/neko-runtime.json`，覆盖可执行文件、已识别运行库、语言包和应用资源 | 交给系统安装器前，在用户维护目录保存即将退役的文件。由系统包管理器替换安装树，重启后逐项验收。 |
| macOS | `Neko Relay Studio.app/Contents/Resources/neko-runtime.json`，覆盖 `Resources/app` 和 `Info.plist` | 操作顺序与 Linux 一致。原生主机额外执行 `codesign --verify --deep --strict`。Frameworks 的系统链接由签名机制校验。可执行文件在完成外层签名后另外计算摘要，避免清单与签名互相引用。 |

macOS 构建在签名前复制 Electron 及 Chromium 许可文件至 `Contents/Resources/electron-notices/`。Linux 和 Windows 将这两份许可文件保留在运行目录。应用内的第三方声明位于 `app/docs/OSS-NOTICES.txt`。

## 原生预览验证

1. 在目标硬件和系统上准备项目依赖、Electron 及对应原生模块。预览升级的两个版本需要同一把专用 Ed25519 测试密钥。通过 `NEKO_PREVIEW_KEY` 指向仓库外、仅当前用户可读的绝对路径。省略时每次构建生成独立的临时密钥，不适合互相升级。
2. 从仓库根目录执行 `npm --prefix desktop run matrix -- --build`。保留同目录下的原始安装包、`.update.json`、`.sha256`、`latest.json`、`preview-public.json` 和 Unix 新增的 `.runtime.json`。原生预览构建会检查暂存树，制作镜像或软件包后再次复核。请另外安装产物核对实际文件。
3. 首次安装后用下列命令核对安装位置。将 `$artifact` 换成安装包路径，`$trustedConfig` 换成独立留存的预览公钥配置。省略 `--config` 时仅能自检预览目录内材料的一致性。核对会读取安装文件，不启动应用，不要求管理员权限。

```sh
# Linux
node desktop/scripts/platform-matrix.mjs --artifact "$artifact" --config "$trustedConfig" --executable /opt/neko-relay-studio/neko

# macOS
node desktop/scripts/platform-matrix.mjs --artifact "$artifact" --config "$trustedConfig" --executable "/Applications/Neko Relay Studio.app/Contents/MacOS/Electron"
```

4. 检查报告的 `package.installedFiles` 和 `package.runtimeSha256`。仅验证安装文件时无需提交测试日志，报告的整体验收状态会显示 `incomplete`。如需生成完整矩阵报告，再传入本次完整的 `--core`、`--desktop` 两份 TAP 日志。
5. 在维护界面先手动选择当前安装包的更新清单，确认可缓存回退包。再选择新版清单，确认安装。系统安装界面负责授权。macOS 应完整替换旧应用，Linux 由包管理器安装。安装完毕后重新启动，复核任务、用户资料、旧产物归档和回退，再次执行第 3 步。

## 异常处理与验证边界

- Unix 更新签名同时绑定安装包、运行时清单和主程序的 SHA-256。下载和复用缓存时都核对清单签名、平台及版本，再次启动时在切换数据库或确认升级前验证实际文件。普通同版本启动不会重复哈希整棵树。
- Unix 仅在应用内确认升级且新旧版本均包含运行时清单时，预先将退役文件复制到用户数据下的 `maintenance/Neko-retired-*`，逐个核验副本。手动覆盖、外部直接安装和旧版无清单升级不保证产生此归档。取消系统安装时，原程序及已制作的备份仍保留。
- 受管目录中的额外文件、非预期链接、硬链接、缺失文件或摘要差异都会阻止 Unix 清单验收。先备份自行添加或修改的内容，再通过系统安装器完整替换。程序不会自行提权、清空系统目录或修补已签名的应用包。
- 本轮在 Windows 上用临时文件夹模拟四种 Unix 平台布局，覆盖签名、版本、篡改、软链接或目录联接、未知文件保护、退役归档、缓存和数据库切换顺序。未在 macOS 或 Linux 上实际制作、安装或回退 DMG／deb，也未进行公证验证。

```sh
node --test desktop/scripts/installer-cleanup.test.mjs desktop/scripts/platform-matrix.test.mjs desktop/scripts/maintenance.test.mjs desktop/scripts/portable-runtime.test.mjs
```
