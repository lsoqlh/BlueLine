# 部署与运维（脱敏模板）

> 单机部署：一台 VPS + Caddy + systemd + SQLite。没有容器、没有 K8s、没有托管数据库。
> 适合「一个人维护、流量不大、数据敏感」的项目。

---

## 1. 拓扑

同一台主机上的服务共享一份 SQLite 数据库（WAL）和 `server/.env`。只有 Web 监听 `127.0.0.1:8787`。Caddy 负责 HTTPS 与 SSE 转发。

| 进程 | 默认职责 | 开启 `BLUE_LINE_JOBS=1` 后 |
|---|---|---|
| `blueline.service` · `server/index.mjs` | HTTP、SSE、手动刷新、管理操作，默认派生 cron 子进程 | API 接收任务、返回回执与进度，保留兼容路径 |
| `server/shared/cron-child.mjs` | 定时任务和手动 cron；`BLUE_LINE_CRON_IN_WEB=1` 可改由 Web 执行 | 不启动，由独立 worker 调度 |
| `blueline-worker.service` · `server/worker.mjs` | full 模式主库执行管理层、公告和分红同步；macro 模式空闲 | 两种模式都处理持久化任务与 cron；原有个股同步限制不变 |
| `blueline-maintenance.timer` | 单独触发备份和维护 | 保持独立 |

### 独立任务进程的启用与回退

1. 先备份数据库并运行 `node scripts/test-job-requests.mjs`。在隔离环境中使用独立的数据库、无密钥配置和 `SERVER_CRON_ENABLED=0`，避免触发实际的定时采集。该开关不禁止手动请求，也不控制独立维护定时器。
2. 等待当前任务结束，停止原 Web 和 worker，确认旧 cron 子进程退出。在两端共用的 `server/.env` 添加 `BLUE_LINE_JOBS=1`。核对代码版本、产品模式和 `BLUE_LINE_DB_FILE` 均一致。更新 systemd 单元后运行 `systemctl daemon-reload`。
3. 先启动 `blueline-worker`，再启动 `blueline`。检查管理员健康信息中的 cron 归属为 `jobs`、worker 心跳为就绪，且只有一个定时调度者。worker 每 15 秒续约，心跳超过 45 秒失效。检查 `journalctl -u blueline-worker` 与实际任务回执，进程存活本身不能证明任务已完成。
4. 请求超时后按原请求 ID 查询结果。相同请求 ID 必须对应相同操作。任务尚未认领时可跨重启保留；丢失租约的手动刷新和 cron 会进入 `interrupted`，先核对已产生的结果和费用。自动预测仅在尚未发出调用，或只有首次生成调用状态未确认且尚未派发复核时，允许用原操作 ID 回到预算检查一次。首次调用可能已经计费。已确认用量、已派发复核或已经恢复过的任务均不自动重放。恢复备份或重置预测会中断尚未执行的旧请求。回执保存在 `job_requests`，完成后清除输入载荷。
5. 回退时暂停提交、等待 `queued` 和 `running` 清零，再停两端，将 `BLUE_LINE_JOBS` 设为 `0` 后重启两端。已排队请求不会由旧路径接管。保留回执和审计记录以便排查。

## 2. Caddy

```caddyfile
example.com {
    encode zstd gzip
    reverse_proxy 127.0.0.1:8787
    # SSE 必须关缓冲，否则进度推送会被攒住
    @sse path /api/progress* /api/v2/stream*
    reverse_proxy @sse 127.0.0.1:8787 {
        flush_interval -1
    }
}
```

要点：SSE 路径单独开 `flush_interval -1`；其余路径开压缩（`/api/state` 是 JSON，压缩收益显著）。

## 3. systemd

```ini
# blueline.service
[Service]
WorkingDirectory=/srv/app
EnvironmentFile=/srv/app/server/.env
ExecStart=/usr/bin/node server/index.mjs
Restart=always

# blueline-worker.service
[Service]
WorkingDirectory=/srv/app
EnvironmentFile=/srv/app/server/.env
ExecStart=/usr/bin/node server/worker.mjs
Restart=always
```

- 密钥只放 `server/.env`，由 `EnvironmentFile` 注入，**不进仓库、不上传**。
- Node 版本固定（本项目要求 ≥26，用 `.nvmrc` 或 systemd 里写绝对路径）。

## 4. 发布

```bash
./deploy/upload.sh   # 本地 build → rsync → 重启
```

- rsync 排除 `server/*.sqlite*`、`server/.env*`、缓存台账、`node_modules`；
- 发布前本地跑 `npm run build` 与 `npm run ci`；
- 发布后 smoke：`curl https://<host>/api/health`，看 LLM 余额、数据源用量、SSE 连接数。

## 5. 备份

- SQLite 用在线备份（`VACUUM INTO` 或 `.backup`），不要直接 copy 正在写的 WAL 库；
- 备份轮换按体积与份数双阈值（本项目实测轮换一次可释放 2.7 GB）；
- 异地备份与本地备份分开，密钥与备份不同机。

## 6. 观测

| 面 | 看什么 |
|---|---|
| 进程 | `systemctl status` / `journalctl -u` |
| 应用 | `GET /api/health`：LLM 余额、日花费、各源用量、SSE 连接、cron 上次运行 |
| 数据 | `scripts/db-doctor.mjs`：孤儿、FK 违例、重复、体积构成 |
| 信源 | `source_heartbeat`：谁停了、停了多久 |

## 7. 常见故障

| 现象 | 排查 |
|---|---|
| 页面一直转圈 | SSE 被反代缓冲（检查 `flush_interval -1`） |
| 保存后数据消失 | 请求体超限被静默拒收（检查反代 `client_max_body_size` 与上限旋钮） |
| 数据不再更新 | cron 是否被关（`SERVER_CRON_ENABLED`）、预算是否触顶、任务是否卡在租约 |
| 库变大 | 先看体积构成（行情旁路表通常是主要消耗），不要先删事件 |
| 进程被 OOM | 单次同步的批大小/并发上限调低 |

## 8. 安全边界

- 管理写接口一律 `x-admin-token`；令牌只在服务端 `.env`。
- 抓取用户提供的 URL 的端点（正文/图片代理）存在 SSRF 面：出网白名单 + 内网段拒绝 + 限流。
- 生产 IP、域名、备份路径**不写进公开文档**。

> 数据截至 2026-12-09（本次只读复算/代码核对；库在持续采集，行数会随后续写入变化）。
