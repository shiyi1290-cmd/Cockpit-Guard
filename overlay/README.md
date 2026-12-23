# Cockpit Tools + Quality Guard：仅补丁跟版

此目录只发布守护补丁和编排脚本。**不提交上游源码、桌面数据、签名密钥或构建目录**。当前补丁基于官方 1.6.5（`9b732afbf5656bda0f83c40113b393d16033667f`），使用独立的 `overlay-vX.Y.Z` 便携版通道。实际发布版本以 Releases 中的便携版标签为准。

## 冲突如何处理

- 若 Git 把换行格式变化误判成整份文件冲突，先用同一换行格式重新三方合并，再保留新版文件原有的 LF 或 CRLF。此步骤不调用模型；如果仍有代码冲突，才进入下面的候选选择流程。混合换行、二进制或非法 UTF-8 文件须人工检查。
- 每 6 小时检查官方稳定版。先用 Git 三方合并；无冲突不下载模型。新冲突只处理源文件里可保留双方改动的局部合并，如移动新增代码块、合并函数改名和新增参数。一次最多 8 处；测试、构建脚本、二进制、文件增删冲突和没有合适候选的改动留给人工处理。
- 在 GitHub 的 Linux 运行器上按需下载并校验 [llama.cpp b12847](https://github.com/ggml-org/llama.cpp/releases/tag/b12847) 和 [MiniCPM5-15B-A2.5B Q4_K_M](https://huggingface.co/openbmb/MiniCPM5-15B-A2.5B-GGUF/tree/b88a7997e986940c7c55bb6f584ff73d2322ae66)（约 9.12 GB）。模型在 CPU 上运行，每处冲突最多分配 512 个思考 token，只看冲突片段和附近代码，不接收仓库令牌，只能选择候选编号或拒绝。脚本先排除仅复制原文或单方改动的候选（忽略首尾空白），保留原编号。没有合格候选时直接转人工。无需额外 API 密钥。将 Actions 变量 `GUARD_OVERLAY_AI` 设为 `false` 可停止新推理，已验证的选择仍可重放。
- Linux 回归与 Windows 打包按片段、选项和整棵 Git 树的哈希重放同一份结果，不重新调用模型。测试还核对账号延迟轮转、暂停账号拦截和 Windows 便携版更新入口。只有全部通过才进入原发布流程，在 `tested.json` 记录通过的选择哈希；不会把模型输出当作代码提交。
- 模型拒绝、下载或测试失败时不发布候选包。GitHub Actions 会给仓库所有者分配一个跟踪 Issue，后续失败更新同一条，成功后关闭。邮件取决于个人 GitHub 通知设置。手动运行时勾选 `verify_ai` 会用同一次模型加载检查函数参数、设置值和账号校验顺序等 6 个样例，包括全部候选都不合适时转人工处理，后续仍按原发布开关执行。

## 集成

1. 将 `.github/workflows/guard-overlay.yml`、`overlay/`、`scripts/overlay*.cjs`、`scripts/overlay-*.py` 和 `scripts/refresh-overlay.cjs` 放入独立仓库主分支，不要复制临时目录。不要将原版的工作树、原版工作流或本机备份一起提交。若同一主分支已有旧版全量跟版流程，应暂停旧流程的定时同步，保留旧发布记录。
2. 若补丁重新生成，先审阅新增、删除、上下文行是否包含真实凭据，再在库根执行 `node scripts/refresh-overlay.cjs <补丁绝对路径>`。脚本更新 `overlay/guard.patch` 和 `overlay/base.json` 的 SHA-256，**不修改基线版本或已通过测试的记录**。改用新基线时需单独复核并更新其官方版本与完整提交 SHA。
3. 离线自测：Node 22 运行 `node --test scripts/overlay.test.cjs scripts/overlay-repair.test.cjs`，Python 3.11+ 运行 `python scripts/overlay-package-test.py`。发布工作流只在 `shiyi1290-cmd/Cockpit-Guard` 的 main 运行，默认不开启公开发布。仓库应允许该工作流写入 `overlay/tested.json`；若分支策略要求 PR，保留候选包并人工审核，不要强推。
4. 首次可手动运行 Actions 的 `Cockpit Tools + Quality Guard · Windows portable`。定时任务无变化不重建，手动运行强制重测。先通过前端类型、单元、发行、构建及 Rust 守护/网关联动测试，再在 Windows 构建 x64 便携版。按官方 Tauri 资源表映射到 EXE 同级相对路径；跨运行器核对映射清单哈希、Windows x64 PE 文件以及整个 ZIP 的 SHA-256。
5. 首次验收后可将仓库 Actions 变量 `GUARD_OVERLAY_PUBLISH` 设为 `true`，再次手动运行或等待下一次排程。此时才发布独立标签 `overlay-vX.Y.Z`（`--latest=false`），只上传 `Cockpit-Tools-Guard_X.Y.Z_x64-portable.zip`、`SHA256SUMS.txt` 和 `overlay.json`。旧 Guard 的 latest 与签名清单保持不动；没有安装器、没有应用内强制安装。不要替换已发布的同名标签。
6. 下载前验证是独立通道，校验 ZIP 的 SHA-256。它沿用原版账号和本机资料目录；先备份，退出原版（包括托盘），解压到独立目录运行。不要在两个实例间同时写入，亦不要覆盖原版安装目录。若要撤回，正常退出便携版后启动原版；纯官方程序不执行守护的自动隔离名单。
