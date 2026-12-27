# Windows 本地升级前的完整备份

适用于同一根目录下有 `App`、`UserData` 和 `Backups` 的 Windows 安装。Neko 应用内的任务数据快照仍只保存资料，内置更新缓存仍按安装包摘要保存。过去重复占用空间的是本地升级脚本把整个用户目录反复复制到多个备份目录。

## 日常行为

本机更新流程的 Backup 步骤调用 `desktop/scripts/backup-local-windows.ps1`。新备份保留原目录结构。程序、SQLite、配置、附件、更新清单以及其他普通文件均单独复制。只有历史备份中已核对过的 Windows 安装包可复用。首次备份或全新版本仍会复制一份。

- 复用范围为 `UserData/maintenance/packages/<SHA-256>/Neko-Relay-Studio-<版本>-win-x64.exe`，不会处理下载目录、手动归档或普通 EXE。
- 先比对内容摘要、长度、版本、产品、平台和更新清单，再核对旧快照中安装包和更新清单的摘要。缺少清单、校验不符、文件系统不支持硬链接时，保留独立副本。路径重定向、异常文件或目录不匹配时停止并报告。
- 只在同卷备份之间使用[硬链接](https://learn.microsoft.com/en-us/windows/win32/fileio/hard-links-and-junctions)。不与运行中的安装包缓存共用文件。删除一份快照不会删除其他快照所引用的文件，但原地编辑或损坏一个硬链接的内容会影响全部引用。备份内的安装包请保持只读使用。需要独立容灾时，另用普通复制方式保存到其他磁盘。
- 备份和归档均不覆盖已有同名内容。更新时仍按原有机制校验发布签名及回退包。目录属性中的逻辑大小包含每个路径，统计空间时要按文件标识去重。

## 保留与归档

成功创建并核对新快照后，`-MaxBackups` 默认保留最近 5 份可直接打开的标准快照，包括刚生成的这一份。可指定 1 至 999 的整数。日期按目录名的本地时间倒序比较，支持 `yyyyMMdd-HHmm` 和 `yyyyMMdd-HHmmss`。自动轮转范围从 `before-v5.9.0-` 开始。更早的版本、非标准名称、目录链接、校验不通过的快照和同名归档均不做清理。若空间不足、文件被占用、文件系统不支持硬链接或路径过长，脚本会提示并保留原件，实际散目录可多于设定值。手动核验不会触发轮转。

从构建 6.3.1 起，`-MaxArchiveGiB` 默认将归档总量控制在 12 GiB。保留至少五份已验证的展开快照后，脚本才会从最旧的标准归档开始回收空间。清理前重新核对清单，最新可用归档、校验失败或包含未知文件的目录会保留。硬链接按每条路径的逻辑大小统计，实际释放量可能较少。要长期保存特定快照，请另存到轮转目录之外。

每份归档位于 `Backups\Archives\原快照名`。快照主体通过 .NET ZIP 压缩，包含隐藏文件和空目录。安装包缓存及 UserData 清单放在归档目录内原相对位置。已核对的安装包使用同卷硬链接，普通清单和其他文件保持独立副本。**整体保存归档目录，单独复制 snapshot.zip 不能恢复。** 这会缩小散目录占用，全部历史归档依然占用空间。

脚本在独立暂存区展开 ZIP，校验两份 SHA-256 清单，逐个比对所有目录及文件字节，包括 Dock 配置、快捷方式和可选日志。发布归档后再次检查移入暂存区的原件，验证完成才清理冗余散目录。归档检查和还原期间请不要并行修改备份。若意外断电，先保留 `Archives\.work-*` 目录，核实原快照和归档完整性。归档用于本机回退，校验和用于检测损坏，只还原可信来源的本机归档。

## 维护入口

正常更新自动执行，以下命令供人工备份和复核。使用 Windows 上的 PowerShell 7、Node.js，示例路径按本机部署填写。创建前应退出 Neko 和安装程序。根目录下需已有 `Backups`，新快照名称采用 `before-vX.Y.Z-日期时间` 并保持唯一。目录中可预放本机更新器备份的 Dock 配置与开始菜单快捷方式。

```powershell
$base = 'D:\Neko'
$backup = Join-Path $base ('Backups\before-v6.1.0-' + (Get-Date -Format yyyyMMdd-HHmmss))
npm.cmd --prefix desktop run backup:windows -- -Base $base -Backup $backup
```

复制完成后逐文件核对源目录、备份目录及两份 SHA-256 清单。只将整体成功的快照用于回退。若中断，先检查原因，再用新的目录名重试。旧快照、用户资料和未完成的备份均不会被批量删除。

在维护窗口之外也可以验证已有快照。将变量指向对应的绝对路径，运行下列命令。验证不要求关闭 Neko，不会重写清单。

```powershell
npm.cmd --prefix desktop run backup:windows -- -Base $base -Backup $backup -VerifyOnly
```

需要取回已归档版本时，传入完整目录名。还原脚本先在临时目录检查 ZIP、还原后的文件摘要与目录边界。通过后才把完整快照放回 Backups 下的原目录名，保留现有归档。已有同名目录时停止，整个过程不会覆盖日用程序或资料。

```powershell
$base = 'D:\Neko'
$name = 'before-v5.9.0-20261226-1345'
pwsh.exe -NoProfile -File desktop/scripts/backup-rotation.ps1 -Base $base -Restore $name
$backup = Join-Path (Join-Path $base 'Backups') $name
npm.cmd --prefix desktop run backup:windows -- -Base $base -Backup $backup -VerifyOnly
```

还原时先复验备份，在 Neko 退出后将资料普通复制到独立的还原目录，再按原升级流程恢复。不要将整个硬链接备份目录重命名为日用目录。手动复制整个 UserData 的第三方工具不会自动使用本脚本。

## Windows 资料目录联接

若使用本机维护脚本暂存更新，应以桌面应用打开资料库时使用的路径取得回退清单。默认路径是 `%APPDATA%\Neko Relay Studio\maintenance`。该目录可能通过 NTFS 联接指向其他盘。先验证两者的真实目录及上一版安装包摘要一致，再通过桌面应用路径调用 `updateStore.previous` 并写入待切换状态。直接把目标盘上的绝对路径写入状态会导致清理器无法确认回退来源，保留全部缓存。不要为了触发清理而修改回退版本或安装包摘要。

## 旧版快照

本机旧版完整归档 `Neko-legacy-through-5.8.0.wim` 附有 .sha256、.files.json 和简要恢复说明。使用 7-Zip 将所需的整个 before-v 目录解压到新建的空目录。核对归档与清单摘要后，按文件清单中的相对路径与 SHA-256 逐项验证。旧版完整备份含本机资料，不应随代码或安装包分发。独立回退包的目录索引为 `Installers/index.json`。
