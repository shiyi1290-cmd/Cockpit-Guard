# Cockpit Tools + 糖果质量守护

这是基于 [jlcodes99 / Cockpit Tools](https://github.com/jlcodes99/cockpit-tools) 的**非官方 Windows x64 版本**。守护功能放在 **Codex → 进入 API 服务 → 账号池**，无需另装插件或启动 CandyGuard。

[查看全部发布版本](https://github.com/shiyi1290-cmd/Cockpit-Guard/releases) · [便携版构建记录](https://github.com/shiyi1290-cmd/Cockpit-Guard/actions/workflows/guard-overlay.yml) · [跟版与打包说明](overlay/README.md) · [原版说明](docs/README.upstream.md)

## 选哪个版本？

| 渠道 | 适用情况 | 在哪里找 |
| --- | --- | --- |
| **原版界面 + 守护便携版** | 已在用官方 Cockpit Tools，希望继续使用现有多平台账号和设置。 | 在全部发布版本中找 `overlay-vX.Y.Z`，下载 `Cockpit-Tools-Guard_X.Y.Z_x64-portable.zip`。 |
| 旧版 Cockpit Guard | 正在使用独立版，需要继续使用其独立数据目录和签名更新渠道。 | 保留[旧版发布入口](https://github.com/shiyi1290-cmd/Cockpit-Guard/releases/latest)。旧渠道只保留手动构建，不再定时跟版。 |

**便携版不占用 GitHub 的 Latest 标记。** 若没有对应的 `overlay-v` 发布记录，说明该版本尚未公开发布。不要把旧版安装包、源码压缩包或未发布的测试制品当作便携版。

## 第一次启动便携版

1. 在原版 **设置 → 数据管理** 中备份账号和设置。退出原版，包括系统托盘里的进程。不要让两份程序同时读写同一份数据。
2. 在同一发布页下载 ZIP、`SHA256SUMS.txt` 和 `overlay.json`。在下载目录运行 `Get-FileHash .\Cockpit-Tools-Guard_X.Y.Z_x64-portable.zip -Algorithm SHA256`，将文件名换成实际版本，核对结果与校验文件一致。
3. 将 ZIP **完整解压到新目录**，保留配套文件和子目录。双击主程序 `cockpit-tools.exe`，不要运行 `cockpit-cli-bundled.exe`，也不要覆盖原版安装目录。
4. 确认账号和设置后，再开启 API 服务和糖果质量守护。原版的导航、设置及各平台账号入口仍在原位置。

这里的“便携”指无需安装，**不是数据隔离**。同一 Windows 用户、同一数据目录下，便携版直接沿用原版账号库，包括原版已管理的其他平台账号，不需要挨个导入。它不会从旧版独立 Guard 或其他电脑搜集账号，也不能替代平台要求的重新授权。

**回到原版：** 先从托盘退出便携版，再打开原来安装的 Cockpit Tools。原版不会执行守护的自动隔离规则。切换程序不会撤销对共用账号库的修改；要恢复此前的数据，请使用启动前的备份。

## 守护怎么工作？

- 首次默认关闭，模式为「仅监测」。开启后，新的实际模型请求才会触发首轮后台检测。业务请求不必等检测结果。检测范围只包括已加入 Codex API 服务的可用成员，不包括其他平台账号。**检测会消耗账号额度。**
- 默认每 6 小时检测，可设为 1–168 小时。业务结束后默认闲置 30 分钟暂停，重新使用时只处理到期任务。重启会记住开关和设置，等待新的业务请求；打开页面、查看模型列表或守护自身的请求都不算业务。
- 可切换为「自动隔离与恢复」。首次明确答错默认 5 分钟后复测，确认后暂停该成员的路由分配，不删除账号。高级设置可调整复测时间。超时、限流或认证失败不直接判作答错。

## 如何更新？

**用户：** 开启「更新提醒」后，可从左侧「更新」查看新版本，也可在 **设置 → 关于 → 检查更新** 手动检查。Windows 便携版的「立即更新」只打开本仓库对应版本的发布页，不会静默下载或安装。按上述步骤校验并解压到新目录，退出旧版后启动新版；确认正常前保留旧目录。关闭「允许外连」会停止自动检查。

**维护者：** [便携版工作流](.github/workflows/guard-overlay.yml) 在主分支每 6 小时检查一次上游稳定版，也可手动重测。它从[固定基线](overlay/base.json)和[守护补丁](overlay/guard.patch)生成独立候选源码，核对上游标签、提交和文件树，再运行前端、Rust 守护及网关测试、Windows x64 构建和 ZIP 校验。冲突或测试失败时不替换已有发布版。

公开发布默认关闭。通过首次验收后，维护者可将仓库 Actions 变量 `GUARD_OVERLAY_PUBLISH` 设为 `true`，再手动运行或等待下一轮。工作流只发布独立的 `overlay-vX.Y.Z` 标签，不覆盖旧版的签名更新清单。详细步骤见[跟版说明](overlay/README.md)。

仓库根目录的应用源码和 [.guard-upstream.json](.guard-upstream.json) 仍属于旧版独立渠道，直接编译它不会得到新版便携版。旧版的 [手动构建流程](.github/workflows/guard-release.yml) 与已发布版本保留。旧版不提供内置 Google OAuth 客户端凭据；使用 Antigravity 或 Gemini Desktop 的 Google 登录及续期时，需自行配置相应 OAuth 客户端。

## 署名与许可

原作者为 jlcodes 及 Cockpit Tools 贡献者。本项目在原版基础上修改了 Codex 网关、检测调度、账号池界面和更新流程，沿用 [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/deed.zh-hans)（署名、非商业性使用、相同方式共享）。请保留原作者署名、修改说明及第三方许可。项目与上游官方发行无关，更多出处见[原版说明及致谢](docs/README.upstream.md)。
