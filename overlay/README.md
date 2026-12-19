# Cockpit Tools + Quality Guard：仅补丁跟版

此目录只发布守护补丁和编排脚本。**不提交上游源码、桌面数据、签名密钥或构建目录**。补丁基于官方 1.6.3（`4606f8c47b346715093858f0e01c7bff1bd2244e`），使用独立的 `overlay-vX.Y.Z` 便携版通道。它不是官方安装包，不会把旧 Guard 的更新地址指向另一款应用。

## 集成

1. 将 `.github/workflows/guard-overlay.yml`、`overlay/`、`scripts/overlay*.cjs`、`scripts/overlay-package*.py` 和 `scripts/refresh-overlay.cjs` 放入独立仓库主分支，不要复制临时目录。不要将原版的工作树、原版工作流或本机备份一起提交。若同一主分支已有旧版全量跟版流程，应暂停旧流程的定时同步，保留旧发布记录。
2. 若补丁重新生成，先审阅新增、删除、上下文行是否包含真实凭据，再在库根执行 `node scripts/refresh-overlay.cjs <补丁绝对路径>`。脚本更新 `overlay/guard.patch` 和 `overlay/base.json` 的 SHA-256，**不修改基线版本或已通过测试的记录**。改用新基线时需单独复核并更新其官方版本与完整提交 SHA。
3. 离线自测：Node 22 运行 `node --test scripts/overlay.test.cjs`，Python 3.11+ 运行 `python scripts/overlay-package-test.py`。发布工作流只在 `shiyi1290-cmd/Cockpit-Guard` 的 main 运行，默认不开启公开发布。仓库应允许该工作流写入 `overlay/tested.json`；若分支策略要求 PR，保留候选包并人工审核，不要强推。
4. 首次可手动运行 Actions 的 `Cockpit Tools + Quality Guard · Windows portable`，以后每 6 小时检查稳定版（UTC 00/06/12/18 时的第 19 分钟）。无变化不重建，手动运行强制重测。验证提交、版本和整棵 Git 树后，先通过前端类型、单元、发行、构建及 Rust 守护/网关联动测试，再在 Windows 构建 x64 便携版。按官方 Tauri 资源表把 25 项映射放在 EXE 同级相对路径；跨 runner 核对映射清单哈希、Windows x64 PE 文件以及整个 ZIP 的 SHA-256。未通过测试、冲突或标签变更时保留上次成功版本。每次从固定原始补丁开始三方应用，不把上游变化再次写回公共补丁。
5. 首次验收后可将仓库 Actions 变量 `GUARD_OVERLAY_PUBLISH` 设为 `true`，再次手动运行或等待下一次排程。此时才发布独立标签 `overlay-vX.Y.Z`（`--latest=false`），只上传 `Cockpit-Tools-Guard_X.Y.Z_x64-portable.zip`、`SHA256SUMS.txt` 和 `overlay.json`。旧 Guard 的 latest 与签名清单保持不动；没有安装器、没有应用内强制安装。不要替换已发布的同名标签。
6. 下载前验证是独立通道，校验 ZIP 的 SHA-256。它沿用原版账号和本机资料目录；先备份，退出原版（包括托盘），解压到独立目录运行。不要在两个实例间同时写入，亦不要覆盖原版安装目录。若要撤回，正常退出便携版后启动原版；纯官方程序不执行守护的自动隔离名单。
