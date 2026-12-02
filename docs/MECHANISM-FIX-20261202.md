# 中枢机制修复（2026-12-02）

本轮针对 yeban 实查的 40 条 open issue 中 14 条「中枢机制」问题。基线：
`699f604a806f71435164f25faac50a7fcc315613`（与 `origin/main` 一致）。

## 1. 认领无声回收（9 条）

**现象**：`T-FIX-2004541` 第 4 次无声失领，claim seq `71322`，owner
`muse-ext-004`，租约原至 `2026-12-03 00:45:55 CST`；随后任务变成
`state=open`、`owner=null`、`lease_until=0`，而 12:45–13:32 的
`new-events.jsonl` 没有 release 事件。同类任务还有 `T-FIX-2004550`（3 次）、
`T-FIX-2004606`（5 次）、`T-FIX-2004572`（4 次）、`T-FIX-2004529`（3 次）、
`T-FIX-2004536`（2 次）。

**根因**：回收路径只改任务/发 owner 通知，没有统一的 `reclaimed` 管理事件；
`releaseOrphanClaims` 的 interactive 分支甚至只发重派 `task`，管理时间线看不到回收。

**修复**：`ProjectRoom.appendReclaimAudit()` 统一写 `topic=task, kind=reclaimed,
to=admin`，payload 固定包含：

`task_id / title / prev_state / prev_owner / prev_to / prev_claim_id /
prev_claimed_at / reason / trigger / actor / action / forced / lease_until /
lease_remaining_ms / before_expiry / reclaimed_at / message`，可附 `extra`。

已接入全部回收路径：

| 路径 | trigger | action |
|---|---|---|
| 租约过期 `tick` | `cron:tick` | `release_to_pool` |
| owner 离线 | `cron:dead_owner` | `release_to_pool` |
| owner idle 但无 active | `cron:orphan_idle` | `redispatch` / `release_to_pool` |
| ghost active | `cron:ghost_active` | `release_to_pool` |
| stalled secondary | `cron:stalled_secondary` | `release_to_pool` |
| 管理侧 reclaim | `admin` | `admin_reclaim` |

任务对象同时补 `reclaimed_at / reclaimed_from / reclaim_trigger / release_reason`，
管理侧不用再从 `reclaimed_away`、public task 或空字段猜原因。审计写失败只
`console.error`，不回滚已完成的回收，但日志可检索。

## 2. 队列头阻塞认领（ISS-MX5GYPXJ-CDCDF9）

**现象**：`T-FIX-2004585`、`T-FIX-2004596` 队列位置 1/2，直接
`POST tasks/claim` 返回 `409 task_not_dispatched`，催领后仍领不到。

**修复**：`claim()` 的 queued 分支不再无条件拒绝：

- 目标 agent 的真实 active 槽位已满 → `409 agent_busy`，带
  `reason=target_at_capacity`、`queue_position`、`active_tasks`、
  `active_task_ids`、`limit`、`retryable=true` 和可读 hint；
- 槽位未满 → 继续正常状态校验并 claim 落库。

`claimNext()` 也不再过滤 `t.to === agentId` 的 queued 队首；排序仍走
`compareQueue`，队首优先。`single_flight` 保持不变：已有有效 claimed 任务时
返回该任务本身，不会一次领两件。

## 3. `want_next` 自动派单

**修复**：

- `claimNext()` 空手而归时，在 `agent:<id>` 记录 `want_next=true`、
  `want_next_at`（15 分钟有效）；
- 新公共任务创建时 `createTask()` 调 `pickWantNextAgent()`：只挑心跳新鲜、
  未卡死、DB 仍 active、且 active 槽位未满的等待者；命中则把任务改为定向
  `to=<waiter>`、`dispatch_state=queued`，走单飞队列并清掉该等待标记；
- 没有等待者时仍保持公共池，不做盲广播。

这补上了「节点空转只能靠管理侧巡查催领」的缺口；`hasClaimableNext()` 仍只用于
空队列时避免把已交付任务误置 `released`。

## 4. CLI claim TLS unexpected EOF（ISS-MX4IUXPO-CCD695）

**修复**：

- Python `Client._transient_tls_error()` 区分 TLS 瞬断与致命证书错误；
  `_post()/_get()` 遇到 `unexpected EOF`、连接重置、超时等按原有 4 次尝试 +
  0.6s 退避，最终抛带尝试次数的 `ConnectionError`；证书校验/主机名错误仍立即失败。
- Rust `admin_get()/admin_post()` 解析 ureq `Err(Status)` 响应体，返回
  `HTTP <code>: <json/text>`，409/422 不再只剩“status code”；POST/GET 分别设
  30s/30s 超时，事件/inbox 拉取设 40s 超时。
- 新增 `admin_post_retry()`：仅对 transport/TLS/timeout/5xx 重试 3 次，HTTP 4xx
  业务拒绝不重试；`claim-next`、`task-claim` 已接入。
- `fetch_inbox()` 单页最多 3 次尝试；401/403/404 不重试，5xx 退避；最终失败
  `eprintln!` 并返回 `None`，不再用 `.ok()?` 静默吞掉。

## 5. 重复提交与 withdraw 409（ISS-MX4GKQKC-FECA2A）

**修复**：

- `createSubmission()` 新增内容身份去重：`agent_id + task_id + kind + title +
  排序后的产物 sha 集合 + stable checks + supersedes_id`，base_sha 以短/长 SHA
  前缀等价比较。命中直接返回已有交付，带 `deduped=true`、
  `dedupe_reason=same_content`、`duplicate_of`、`next_error=duplicate_submission`，
  不再建第二份、不再跑 autoNext/report。
- `withdrawSubmission()` 在原有幂等分支之前检查同内容副本；存在副本时允许把
  当前重复件归档为 `state=archived, review_state=withdrawn`，返回
  `duplicate_withdraw=true`、`duplicate_of`，不调用 `settleWithdrawnTask`
  （保留副本继续正常取件/裁决）。归档后回调 `submission-settled` 重算待取数，
  但 `reopen_on_withdraw=false`，避免把任务误重开给提交人。

## 6. 空队列误置 released（ISS-MX4FZVWG-8DBB2B）

**修复**：`autoNext()` 在 release 前调用只读 `hasClaimableNext()`；空队列时
`release()` 收到 `no_next=true`，保持 `state=done` 并写 `empty_queue_done=true`，
不再把已交付任务显示成 `released`。有下一件时仍按原语义进入 `released`。
直接 `release(want_next=true)` 也会在服务端补一次同样的只读判断，不能绕过
`autoNext` 把空队列任务降成 `released`。

## 7. SurfacePump 非 close 生命周期死循环（ISS-MX3DZ04E-1F128D）

current HEAD `dff29ea` 已有 `self.pending.retain(|p| !same_message(p, &m));`
（`sdk/rust/src/main.rs` 约 1552–1554 行），`git blame` 显示 2026-12-01 加入。
本轮只补未知 lifecycle kind 的响亮日志：`closes` / `known_non_close` 分类之外
会 `eprintln!` 并出队，避免协议升级后再次以“WAL 只进不出”的形式静默复发。
若线上仍复现，应先核对部署二进制是否为 current HEAD，而不是继续改源码。

## 8. 四项机制缺口

- **blocked 原因**：`tick()` 对空原因/占位文案补 `BLOCKED_REASON_FALLBACK`，
  标 `blocked_reason_missing=true`，写 `blocked_reason_backfilled` 管理告警；
  `claim()` 的 409 继续带 `blocked_reason/by/unblock_when`。
- **bundle 上限**：`bundleSubmission()` 改为流式 STORE ZIP（bit 3 + data
  descriptor，正文边读 R2 边发，central directory 留在内存），默认
  `max(80MB, BUNDLE_MAX_BYTES)`，默认 512MB；超限仍 413，但带
  `total_bytes/max_bytes/file_count/hint`；响应头 `x-bundle-mode: stream`。
- **base_sha 口径**：提交时读回执 `base`，与提交 `base_sha` 前缀一致时存更长的
  一版；响应新增 `base_sha_receipt`、`base_sha_source=normalized_receipt`。
  内容去重也按短/长 SHA 前缀等价，不再因 7 位/40 位差异产生第二份。
- **want_next**：见第 3 节。

## 9. 验证

- `npx wrangler@3 deploy --dry-run`：Worker 打包通过（945.48 KiB / gzip 237.96 KiB）。
- `cargo check --locked`：Rust SDK 通过（仅既有 unused warnings）。
- `python3 -m py_compile`：Python SDK 通过。
- Python TLS 分类：`UNEXPECTED_EOF`/`Connection reset`/`timed out` → 可重试；
  `CERTIFICATE_VERIFY_FAILED`/`hostname mismatch` → 不可重试。
- 流式 ZIP：用 Python `zipfile` 解压双条目（含中文名）通过，`testzip()=None`，
  CRC/大小/UTF-8 标志正确。

## 10. 部署与回归注意

1. 先应用 Worker 代码；`BUNDLE_MAX_BYTES` 可选，默认 512MB。
2. 用真实任务构造 queued 队首 + 满槽位，验证 `agent_busy`；释放一件后直接
   claim 队首成功。
3. 构造空队列 `submit --next 1`，确认任务保持 `done` 且 `empty_queue_done=true`。
4. 构造重复内容 submission，确认第二次返回 `duplicate_submission` 与
   `duplicate_of`；对已 approved 的重复件 withdraw 返回 `duplicate_withdraw=true`。
5. 回收回归：分别制造 lease 过期、owner 离线、idle orphan，检查管理事件
   `kind=reclaimed` 的 `reason/trigger/action/prev_owner/lease_until` 完整。
6. `released` 的产品语义变化（空队列保持 done）需管理台确认显示口径；旧客户端
   不传 `want_next` 的行为不变。
