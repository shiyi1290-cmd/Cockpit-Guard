# Cockpit Guard：同步、构建与本地签名

唯一启用的流水线是 `.github/workflows/guard-release.yml`，限 `shiyi1290-cmd/Cockpit-Guard` 的 `main`。上游工作流归档在 `.github/upstream-workflows/`，不参与发布。

## 自动与手动入口

每 6 小时（UTC 00:19、06:19、12:19、18:19）计划检查一次 GitHub 最新正式发行版。仓库停用 Actions、长期不活跃或 GitHub 调度延迟时，不能保证准时执行。也可以手动运行：

```powershell
gh workflow run guard-release.yml --ref main -f mode=validate
gh workflow run guard-release.yml --ref main -f mode=release-current
gh workflow run guard-release.yml --ref main -f mode=sync
```

- `validate`：测试和编译当前代码，不产生可供发布脚本接受的待签名包。
- `release-current`：首发和修复重跑使用，测试当前 main 并生成待签名制品。**不会自行发布**。
- `sync`：仅接受比 `.guard-upstream.json` 更新的正式版。按两版真实提交计算差异，用三方合并保留本地改动。单独按字段合并 Tauri 配置，避免相邻的产品名和版本号互相干扰。禁止自动更换应用标识、协议、更新源和公钥。保留自定义工作流、发布脚本、README 和已归档的工作流测试。官方中文 README 另存于 `docs/README.upstream.md`。

候选版本通过前端、Rust 和 Windows 打包后，流水线将待签名制品保存为 `guard-signing-input`（30 天），绑定运行编号、重跑次数、候选提交和版本。只有最后的快进作业有源码写权限。合并冲突、测试失败或 main 已变化，均不强推。请查阅 Actions 中对应作业的日志和摘要。发生冲突时，在独立开发分支解决、复核上游版本戳，合并后重新运行 `release-current`。

## 发布

首次以外的同步可能已在远端快进 main；签名前先检查合并结果，使本地 HEAD 与远端 main 一致，并保持已跟踪文件干净。需要 Windows x64、PowerShell 7、Node.js 22、Git、tar 和已登录且具有本仓库发布权限的 GitHub CLI。只对确认过的成功运行编号执行：

```powershell
pwsh -NoProfile -File scripts/guard/release-local.ps1 -RunId 123456789
```

脚本检查工作流、仓库、分支、提交、版本、运行结果及文件校验值，只下载本次运行的两份 Windows 产物及来源信息。签名工具优先从项目 npm 缓存中提取，通过固定 SHA-512 核验；缓存缺失时下载同一版本。私钥和由当前 Windows 用户保护的口令在源码目录外的 `../backups/signing/guard.key` 与 `password.dpapi`。仅本地签名子进程取得口令；不将它放进参数、Git、GitHub Secrets、制品或安装包。

输出位于 `../builds/run-<编号>-<随机标识>/signed/`。脚本验证安装程序签名、签名版本和客户端公钥，生成 `latest.json` 和 `SHA256SUMS.txt`，上传安装包、签名、便携版和这两个文件。五个文件在 GitHub 草稿中逐个核对摘要后才转为正式版本。若出错，检查草稿；只允许恢复同一提交的草稿，不覆盖正式版或已有标签。请妥善备份签名密钥，避免后续版本失去更新能力。

直到本地签名并正式发布之前，用户仍收到上次成功发布版本的更新信息。Tauri 更新签名不等同于 Windows Authenticode 证书。撤回有问题的版本时保留旧包，停止该版本分发，修复后发布更高版本；不要把旧包伪装成更高版本。
