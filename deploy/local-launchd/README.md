# BlueLine 本地 launchd 常驻（macOS）

2026-09-19 巡检后新增：本地 `node server/index.mjs` 与 `node server/worker.mjs` 交给 launchd 管理，
避免「终端一关 cron 就停」，并把 stdout/stderr 落到 `server/logs/`。

> **2026-09-20 实况（根因已定位）**：plist 已拷进 `~/Library/LaunchAgents`，但 `launchctl bootstrap`
> 仍返回 `5: Input/output error`。最小实验证明：**只要 plist 位于（或指向）`~/Desktop`，launchd 就无法
> 引导**（连 WorkingDirectory=/tmp 的探针 plist 放在 Desktop 也一样）——这是 macOS 对 Desktop 的
> TCC 保护，不是 plist 内容问题。
>
> **推荐一次性迁移到非 TCC 路径**（会移动仓库，请在自己的 Terminal 执行）：
>
> ```bash
> bash deploy/local-launchd/move-out-of-desktop.sh
> ```
>
> 脚本会把仓库 `mv` 到 `~/BlueLine`、重写 plist 绝对路径并调用 `install.sh`。迁移后 VS Code /
> 终端改开 `~/BlueLine`。若坚持留在 Desktop，替代方案是给 `/opt/homebrew/bin/node` 授予「完全
> 磁盘访问权限」，但 launchd 自身能否读取 Desktop 仍不保证。

## 安装 / 卸载

```bash
bash deploy/local-launchd/install.sh     # 安装/更新并立即启动（写入 ~/Library/LaunchAgents）
bash deploy/local-launchd/uninstall.sh   # 停止并移除
```

## 文件

| 文件 | 作用 |
|---|---|
| `com.blueline.server.plist` | 后端（路由 + SSE + cron 编排），`WaitFor` 无、`KeepAlive=true`、端口 8787 |
| `com.blueline.worker.plist` | 独立 worker（管理表态/公告表态/分红前瞻，24h 循环） |
| `install.sh` / `uninstall.sh` | 安装/卸载脚本；安装后登录自启、崩溃自动拉起 |

日志：`server/logs/server.{out,err}.log`、`server/logs/worker.{out,err}.log`（已被 `.gitignore` 的 `logs` 规则忽略）。

## 常用命令

```bash
launchctl list | grep com.blueline
launchctl print gui/$(id -u)/com.blueline.server | head -30
launchctl kickstart -k gui/$(id -u)/com.blueline.worker   # 重启 worker
tail -f server/logs/server.out.log
```

## 注意

- plist 内写死 `/opt/homebrew/bin/node` 与仓库绝对路径 `/Users/qinghongshi/BlueLine`；
  换机器/换目录需同步修改两份 plist 的 `ProgramArguments` / `WorkingDirectory` / 日志路径。
- 安装脚本会先 `launchctl bootout` 同 label 的旧任务再 `bootstrap`，可反复执行（幂等）。
- 环境变量由应用自己读 `server/.env`（与手动运行同源），无需在 plist 里注入密钥。
