# 内外网提交排队示例

使用 [固定状态 Issue](https://github.com/D0503/test/issues/1) 保存提交资格。每位协作者在空闲时为自己申请资格；只有当前持有人本人可以开始内网同步、确认完成并释放。代码继续在原来的 `main` 分支开发。

正常 `git push` 会通过本地 `pre-push` 实时读取状态，核对账号和目标分支。状态不可读或格式错误时阻止推送。

## 环境和安装

- Node.js 18 及以上、Git、GitHub CLI（`gh`）。
- 每位协作者使用自己的账号执行 `gh auth login`，并确保该账号与 Git 推送的账号一致。
- 需要对该仓库具有代码写入和 Issue 读写权限；不是任意外部账号都能申请。

维护人 `D0503` 仅在 `config.json` 尚无 Issue 编号时执行一次初始化：

```powershell
node submit-queue/queue.mjs init
```

初始化会创建状态 Issue 并更新 config.json。该配置需要随代码提交。首次部署时，在启用钩子前推送示例代码和配置。

每个本地克隆分别安装钩子：

```powershell
node submit-queue/queue.mjs install
node submit-queue/queue.mjs status
```

通常在 PATH 中使用已登录的 gh。若 gh.exe 未加入 PATH，安装时传入它的完整路径：

```powershell
node submit-queue/queue.mjs install "C:\实际路径\gh.exe"
```

安装只设置本仓库的 `core.hooksPath=.githooks`，不会设置全局 Git 配置。已有其他 hooksPath 时会停止，需先合并钩子。检查仅作用于配置中的 GitHub 外网仓库，不拦截其他内网 remote。

若本机访问 GitHub 需要代理，可只为当前仓库设置：

```powershell
git config --local submitqueue.httpsProxy "http://127.0.0.1:7890"
```

地址应使用本机实际代理。脚本只为启动的 GitHub CLI 子进程使用代理，不修改系统设置。独立执行 `gh auth login` 时，如也需要代理，应先在该终端设置 `$env:HTTPS_PROXY`。

## 在当前 main 分支真实测试

在仓库根目录执行。先查看状态，确认没有其他人正在占用：

```powershell
node submit-queue/queue.mjs status
```

### 1. 为自己申请

```powershell
node submit-queue/queue.mjs grant REQ-REAL-001 main
```

owner 自动使用 GitHub CLI 当前登录账号，不能指定其他人。只要当前是 idle，任一具备权限的协作者都可以申请；已有占用时申请会失败。

### 2. 修改、提交并推送

```powershell
Set-Content -Path submit-demo.txt -Value 'REQ-REAL-001: real push test'
git add submit-demo.txt
git commit -m "REQ-REAL-001: add submission test"
git push origin main
```

持有人对授权分支的推送会放行。其他账号、其他分支、删除分支和标签推送均会被钩子阻止。

### 3. 开始同步内网

由本次 grant 成功的本人执行：

```powershell
node submit-queue/queue.mjs sync
```

脚本取得外网已推送分支的完整 SHA，记录为 sourceSha，并进入 internal_sync。此时所有人的外网推送暂停，包括持有人本人。只同步已经确认的需求提交范围，不再追随外网分支的新变化。

其他账号不能执行持有人的 sync 或 finish，维护人也没有脚本中的代办权限。

### 4. 内网合入完成后释放

由本次持有人先核对内网远端 MR 已合入，再执行：

```powershell
node submit-queue/queue.mjs finish --confirm-merged INNER-MR-123
```

将编号换成可在外网仓库共享的实际合入编号。脚本不自动核验内网，也不会替你合入内网代码；它把确认记录写入 Issue 评论，再恢复 idle。下一位协作者可以申请自己的需求。

仅测试流程时，可以使用 `DEMO-INNER-MR-001`；以 `DEMO-` 开头的编号会明确记录为模拟内网合入。

## 状态和权限

Issue 正文只保存 JSON；排队申请、进度和历史放在评论中：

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

| 操作或阶段 | 规则 |
| --- | --- |
| init | 仅配置中的维护人初始化 Issue |
| grant | 空闲时，具备权限的登录账号为自己申请 |
| sync / finish | 仅当前持有人本人 |
| idle | 尚无人申请，阻止外网推送 |
| external_submit | 仅放行 owner 对指定分支的推送 |
| internal_sync | 暂停所有外网推送，保存 sourceSha |

## 同时申请

grant 使用短暂的 GitHub 标签 `submit-queue-grant-lock` 作为申请互斥锁：先创建唯一引用，再重新读取 Issue；只有仍为空闲时才写入自己的资格，最后删除本次取得的锁标签。两个申请同时发生时，不会仅凭各自读到的旧 idle 状态都成功。此技术标签不是开发分支，不存放业务代码。

如果申请进程中断或网络异常，锁标签可能残留，后续申请会失败。先查看 Issue；由维护人确认没有正在执行的申请后，人工清理该技术标签。不要在其他人正在申请时删除它。状态更新与标签清理不是跨接口事务，网络异常后应先查看 status，避免盲目重试。

本地钩子不能验证实际 SSH/HTTPS 推送身份，也不能阻止关闭钩子、修改脚本、直接编辑 Issue 或通过网页更新仓库。阶段切换也不能撤回已经通过本地检查的在途推送。这是协作约束，不是 GitHub 服务端权限门禁；所有协作者都需使用并启用当前脚本。

## 本地离线测试

```powershell
node --test submit-queue/queue.test.mjs
```

覆盖放行、拦截、持有人权限、并发申请、占用不可覆盖、失败清理等情况，不修改 GitHub 状态。

## 停用本地钩子

确认当前 hooksPath 是本示例的 `.githooks` 后，在当前仓库执行：

```powershell
git config --local --unset core.hooksPath
```
