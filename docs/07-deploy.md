# 部署与运维（脱敏模板）

> 单机部署：一台 VPS + Caddy + systemd + SQLite。没有容器、没有 K8s、没有托管数据库。
> 适合「一个人维护、流量不大、数据敏感」的项目。

---

## 1. 拓扑

```
公网 ──▶ Caddy（自动 HTTPS、反代、SSE 不缓冲）
            │
            └──▶ 127.0.0.1:8787  blueline.service（web：路由 + SSE + cron 编排）──┐
                                                                                  ├──▶ server/blueline.sqlite（WAL）
                blueline-worker.service（worker：旁路同步/长任务）─────────────────┘
                （worker 只连库，不 listen、不占端口）
```

两个 systemd 单元跑**同一个代码库**，用不同入口（`server/index.mjs` / `server/worker.mjs`），共享一个库；只有 web 监听 8787，worker 只连库、不 listen、不占端口。分开的好处：worker 的长任务不会被 HTTP 请求阻塞，web 重启不影响旁路同步。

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
