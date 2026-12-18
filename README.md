# Cockpit Guard

基于 [jlcodes99 / Cockpit Tools](https://github.com/jlcodes99/cockpit-tools) 的非官方 Windows x64 衍生版。在 **Codex → 进入 API 服务 → 账号池** 内直接管理糖果质量守护，无需另开 CandyGuard、填写账号密钥或创建唤醒任务。

[查看发布版本](https://github.com/shiyi1290-cmd/Cockpit-Guard/releases) · [构建状态](https://github.com/shiyi1290-cmd/Cockpit-Guard/actions/workflows/guard-release.yml) · [上游版本记录](.guard-upstream.json) · [原版说明](docs/README.upstream.md)

## 使用

1. 首次使用默认关闭，处理模式为「仅监测」。本项目采用独立的程序标识和数据目录，不会自动导入正式版的账号、配置或旧版历史。先在本应用的 API 服务中添加需要的账号；请不要让旧版和内嵌版同时发题。
2. 打开守护后等待真实的模型请求。第一次请求不等待检测完成。守护在后台按账号检测整个服务池的可用成员，不只检查接到请求的账号。手动暂停、授权不符、暂不可用或接近额度保底的成员会跳过。模型列表、健康检查和守护自身不保活。
3. 默认每 6 小时一次，可设 1–168 小时，支持 1 或 2 路并发。业务请求全部结束后，连续 30 分钟无新业务即暂停所有自动发题（可调整）。重新使用时只处理到期任务，不补发旧轮次。重启保留设置与进度，但等待新的实际业务。手动检测单独触发，不改变常规周期。
4. 「自动隔离与恢复」仅改变路由分配资格，不删除成员。首次明确答错默认 5 分钟后复测；确认后隔离，按 30、60、120、240 分钟退避复测，可在高级设置调整。恢复后观察 2 小时。全局和专属账号池均保护最后可用成员。关闭守护时可保留或解除已有自动隔离。
5. 检测会消耗账号额度。超时、认证、限流、异常格式或结论矛盾不计答错；HTTP 429 暂停新任务 30 分钟。单题仅是参考信号，不代表整体能力。历史仅保存本地限量记录与脱敏摘要。

## 第三方登录

本版不发布上游内嵌的 Google OAuth 客户端凭据。如需使用 Antigravity 或 Gemini Desktop 的 Google 登录及续期，请自行配置对应的 OAuth 客户端（进程变量 ANTIGRAVITY_OAUTH_CLIENT_ID / ANTIGRAVITY_OAUTH_CLIENT_SECRET、GEMINI_DESKTOP_OAUTH_CLIENT_ID / GEMINI_DESKTOP_OAUTH_CLIENT_SECRET）。Codex 账号守护不需要这些配置。

## 更新与构建

GitHub Actions 每 6 小时检查上游稳定版，三方合并后运行前端、Rust 及 Windows 构建。冲突或测试失败时保留原有发布版。成功构建后由维护者在本机对安装包签名、验签并发布；签名私钥不进入仓库或 CI。应用使用本项目独立更新源，有新版会提醒，用户确认才安装。首次安装请选择已发布的安装包，不要用未签名 CI 制品替换原版。

开发：Node.js 22、Rust stable、Windows 构建工具及 WebView2。执行 `npm ci`、`npm run typecheck`、`npm test`、`npm run test:release`。原生检查：`cargo test --locked --package cockpit-tools --lib -- codex_quality_guard quality_guard_gateway_tests`。开发入口为 `npm run tauri:dev`，使用独立测试数据和端口 14560。

## 署名与许可

原作者 jlcodes 及 Cockpit Tools 贡献者。本项目修改了 Codex 网关、检测调度、账号界面、存储标识及更新流程，沿用 [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/deed.zh-hans)。仅限非商业使用，保留原作者署名和第三方许可，不代表上游官方发行。
