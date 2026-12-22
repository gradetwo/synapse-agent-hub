# 0147：任务完整性加固（2026-12-13）

基线：`f7525a4`（0.7.1）。本补丁只改 Worker 与 Rust 客户端，不重新打整包，不推 GitHub。

## 1. 任务所有权 fencing

- `Task` 新增 `claim_epoch`、`owner_epoch`、`state_version`；每次 claim / 改派 / 回收递增。
- claim 响应返回 `claim_id` 与 `claim_epoch`；Rust 客户端把 `claim_id` 写入 `active_task.json`。
- 提交时自动带 `claim_id`，服务端与任务当前 `claim_id` 不一致返回 `409 stale_claim`。
- release 同样校验 `claim_id`；改派/回收仍向旧 owner 发送 `reassigned_away` / `reclaimed_away`，并清理旧 prompt 队列。
- release / fail / close / reopen / reclaim / reassign 都会清空 `claim_id`；`taskDirective` 只对 `state=claimed` 输出 fencing token，避免旧 claim 被带到 open/blocked 任务。

## 2. 提交读取同源

- `resolveSubmissionTask` 用 `tasks/get` 的 `full:true` 读取 Durable Object 权威任务对象（含 `claim_id`），缓存只用于 active 任务集合，不再在 404 时回退到陈旧缓存。
- 上游非 404 时返回 `503 task_state_unavailable`，不再把状态存储故障误报成 `422 task_not_found`。
- 任务确实不存在才返回 404/422，交付物不需要因为缓存陈旧而重建。

## 3. 终态清理

- `release(done/blocked/open)`、`fail`、`admin-close`、`admin-retry`、`admin-requeue`、`admin-reassign`、`admin-reclaim`、reclaim 改派都会删除旧 owner/to 的热窗口提示，并同步删除 D1 `archive` 中对应 `task/queued/reassigned` 行。
- `inbox` 读取时继续按任务终态过滤；找不到任务的 `task/queued/reassigned` 提示直接丢弃，旧 `dispatch_count` 的重复 prompt 也丢弃。
- Rust 启动时用 `/p/{project}/tasks/{id}` 对账 `active_task.json`：终态、`open`（尚未 claim）或 owner 已变则清本地 active，不再显示“忙”。
- `task-claim` 收到 `already_done`/`task_done` 时同时清理 active 与本地 WAL 中该任务的旧消息。

## 4. 节点身份自检

- `run/ws` 启动阶段请求 `/p/{project}/whoami`；配置 `agent_id` 与 token 实际身份不一致时拒绝启动（exit 4），并记录 `identity` 客户端错误。
- 网络暂时不可用时只告警，不阻断启动；`whoami` 继续可用于人工核对。

## 5. 能力感知调度

- 任务可声明 `requirements`：`min_mem_mb`、`min_cpu_cores`、`build`、`platform`。
- Rust 心跳上报 `load.mem_total_mb`、`load.cores`、`env.platform`、`build_capable`；服务端据此计算 `capabilityShortfall`。
- `claim` 返回 `409 resource_ineligible`；`claim-next`、定向派发、队列提升都会跳过能力不匹配的节点，不会把构建单硬塞给小机器。
- 平台匹配同时识别 `env.platform` 与 `launch.platform`（win32/darwin/linux 归一化）；未显式声明 `requirements.platform` 时，标题含“Windows + 黑盒/实机/活窗口”等实机测试任务会自动补 `platform=windows`，公共池、claim-next、改派与定向建单统一按此过滤。
- 管理/系统事件默认 append 限流为 600 条/分钟（普通 agent 仍 60），避免批量裁决时 admin 自己触发 429；`queue_stale` 同任务提醒冷却调整为 24 小时。
- Admin 观测：`GET /x/admin/p/{project}/error-stats?days=1..30` 生效；`GET .../messages?limit=1..500&before=<seq>` 可按 seq 向后翻页回看历史消息。

## 6. blocked 台账治理

- `blocked_code` 支持 `premise/resource/context/missing_artifact/permission/dependency/other`。
- `release(state=blocked)` 无 `reason` 直接 `422 blocked_reason_required`；旧任务可在管理台用 `tasks/annotate-block` 补 `reason` / `blocked_code`。
- blocked claim、aging 列表、事件和 release 响应都返回 `blocked_code`，便于按类型批量复核。

## 7. 产物引用

- 交付元数据（title/notes/report）里出现 `/home/.../workspace/...synapse-deliveries/...` 或 Windows 盘符路径时，提交返回 `422 local_path_in_delivery`。
- 正确做法是先 `PUT /p/{project}/artifact/{sha256}`，再用 `refs` 的 sha256 引用；服务端不依赖执行机本机路径。

## 8. “已认领未开工”可观测

- 任务新增 `prompt_sent_at`、`prompt_acked_at`、`started_at`、`last_progress_at`。
- `/x/admin/p/{project}/tasks` 返回 `dispatch_phase`（`claimed_no_prompt` / `prompt_sent_no_ack` / `working`）、`claim_age_ms`、`prompt_age_ms`。（0148 起第三态按心跳证据判定，`prompt_sent_no_ack` 更名为 `not_started`，见 `docs/TASK-LIST-0148.md`。）
- 同一响应新增 `dispatch_health`：`claimed`、`claimed_no_prompt`、`prompt_sent_no_ack`、`oldest_claim_age_ms`、`oldest_prompt_age_ms`，可作为最小 canary 指标接入告警。

## 验证

```bash
cd /tmp/synapse-hardening-0147/sdk/rust
cargo test --locked --bin synapse-agent        # 62 passed
cd /tmp/synapse-hardening-0147
npx wrangler@4 deploy --dry-run --config wrangler.toml --outdir /tmp/synapse-worker-dry-0147g
```

## 部署注意

- 先部署 Worker，再替换 Rust 客户端；旧客户端不带 `claim_id` 时服务端保持兼容，只做 owner 校验。
- `blocked_reason_required` 会让旧节点的“无原因 release(blocked)”失败，这是有意的：先补原因，避免继续产生 395 条无法复核的阻塞。
- 生产验证建议先看 `/p/yeban/tasks` 的 `dispatch_health` 与 `dispatch_phase`，再抽查 `T-AUDIT-20261213-059/060/061` 是否从 `wb-win-189` 的 inbox 消失。
