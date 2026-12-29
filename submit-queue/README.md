# 内外网提交排队示例

在 `D0503/test` 的固定 Issue 正文保存提交资格。每个开发者安装本地 `pre-push` 后，正常 `git push` 会实时读取状态、核对账号和目标分支。状态不可读或格式错误时阻止推送。

## 环境

- Node.js 18 及以上、Git、GitHub CLI（`gh`）。
- 每位开发者使用自己的账号执行 `gh auth login`，并确保该账号与 Git 推送所使用的账号一致。
- 本地钩子不能验证实际 SSH/HTTPS 推送身份，也不能阻止关闭钩子、跳过验证或通过 GitHub 网页修改仓库。

## 本地离线测试

在仓库根目录运行：

```powershell
node --test submit-queue/queue.test.mjs
```

测试覆盖 A 放行、B 拦截、内网同步阶段全部拦截、错误分支/删除/标签拦截及损坏状态拦截，不修改 GitHub 状态、不向远端推送。

## 初始化和安装

维护人 `D0503` 先执行一次（`config.json` 已有 Issue 编号时跳过 init）：

```powershell
gh auth login
node submit-queue/queue.mjs init
```

`init` 创建一个初始阶段为 `idle` 的状态 Issue，并把实际 Issue 编号写入 `config.json`。该配置需要随示例代码一起提交，让所有人读取同一个 Issue。部署示例代码的首次推送应在安装钩子前完成。

每个本地克隆分别安装：

```powershell
node submit-queue/queue.mjs install
node submit-queue/queue.mjs status
```

如果 gh.exe 没有加入 PATH，安装时传入它的完整路径：

```powershell
node submit-queue/queue.mjs install "C:\实际路径\gh.exe"
```

安装只设置本仓库的 `core.hooksPath=.githooks`，不会设置全局 Git 配置。如果已有其他 hooksPath，安装会停止，需先合并钩子。检查范围仅为配置中的 GitHub 仓库，不拦截另一个内网 remote。

如果 GitHub CLI 必须通过代理访问 GitHub，可只为当前仓库配置，地址按本机实际情况填写：

```powershell
git config --local submitqueue.httpsProxy "http://127.0.0.1:7890"
```

脚本只为它启动的 GitHub CLI 子进程使用这个代理，不修改系统代理。`gh auth login` 是独立命令，登录时若也需要代理，在该终端中先设置 `$env:HTTPS_PROXY`。

## 一个人测试完整流程

下面的授权和交接命令由维护人 `D0503` 执行。先新建测试分支：

```powershell
git switch -c feature/REQ-DEMO-001
```

1. 验证空闲时阻止：

```powershell
node submit-queue/queue.mjs check
```

应提示“尚未分配提交资格”，退出码为 1。

2. 模拟轮到别人：

```powershell
node submit-queue/queue.mjs grant another-developer REQ-DEMO-001 feature/REQ-DEMO-001
node submit-queue/queue.mjs check
```

你的账号是 D0503，因此应被阻止。接着在状态 Issue 网页把正文恢复为下文的 idle JSON（仅限这次尚未提交的演示），再继续。

3. 给自己分配资格：

```powershell
node submit-queue/queue.mjs grant D0503 REQ-DEMO-001 feature/REQ-DEMO-001
node submit-queue/queue.mjs check
git push -u origin feature/REQ-DEMO-001
```

`check` 应显示放行；正常 push 会实际经过 pre-push。

4. 固定本次来源 SHA，开始内网同步：

```powershell
node submit-queue/queue.mjs sync
node submit-queue/queue.mjs check
```

`sync` 从 GitHub 读取已推送分支的完整 SHA，记录为 `sourceSha`，并把阶段切为 `internal_sync`。此时包括 D0503 自己在内都应被阻止。内网只处理已经确认的需求提交范围，不再追随外网最新分支。

5. 完成内网同步后交接：

```powershell
node submit-queue/queue.mjs finish --confirm-merged DEMO-INNER-MR-001
```

测试时该编号代表模拟内网合入；正式使用时必须先核对内网远端 MR 已合入，再填写可在该外网仓库共享的合入编号。此命令不会自动核验内网，也不会替你合并内网代码。它在 Issue 评论记录交接，再把正文恢复 idle，随后可以 grant 下一人。

## 状态 Issue

正文只包含 JSON，不在 JSON 外追加说明。排队申请、进度和历史放在评论中。初始状态：

```json
{
  "version": 1,
  "owner": "",
  "requirement": "",
  "branch": "",
  "stage": "idle",
  "sourceSha": ""
}
```

| 阶段 | 行为 |
| --- | --- |
| `idle` | 没有分配资格，阻止外网推送 |
| `external_submit` | 只放行 owner 对指定 branch 的推送；拒绝删除、标签和其他分支 |
| `internal_sync` | 阻止所有外网推送，保存固定 sourceSha |

状态由维护人逐次分配。这不是自动抢占锁：不支持多名维护人同时 grant，也不能保证切换阶段前已通过本地检查的推送被撤回。Issue 编辑权限和本地脚本都不是服务端权限门禁。

## 停用本地钩子

确认当前 hooksPath 是本示例的 `.githooks` 后，在当前仓库执行：

```powershell
git config --local --unset core.hooksPath
```
