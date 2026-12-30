# 派单系统 Phase 1：任务台账与四个出口

> 基线：`385b4bd`（2026-11-22）。范围：Rust/Python/TS 客户端不变；只补中枢任务模型、管理端任务 API 与管理台「任务」tab。
> 目标：把「claim 之后去哪儿」变成中枢可查询、可操作的状态机，不再只存在于聊天正文里。

## 1. 现状与问题

当前任务状态机只有：

```
open ──claim──▶ claimed ──release(state=done)──▶ done / released（有交付待取）
```

管理台只有消息流和交付箱，没有任务台账。管理员看不到：

- 谁在 claim、lease 还剩多久；
- 任务是不是已交付但还有交付待取（`released`）；
- 一个节点名下有哪些 open/claimed/released；
- 陈旧 open 任务如何关闭、如何从旧节点取回、如何改派。

管理员只能在自己的记录里对账，SSOT 仍是聊天正文。

## 2. 任务模型

`Task` 在 ProjectRoom storage 中保存，字段：

| 字段 | 说明 |
|---|---|
| `task_id` | 业务 ID，`^[a-zA-Z0-9._:-]{1,64}$`；管理端建单可省略，由服务端原子分配 |
| `dispatch_state` | `open` 的有效派发态只能是 `queued` / `notified`；`claimed` 为 `active`；终态为 `closed`。`open+closed` 是历史脏数据，读取按 `queued` 处理并由 tick 自愈 |
| `title` / `body` | 派单正文 |
| `state` | `open` / `claimed` / `released` / `done` / `blocked` |
| `owner` | 当前 claim 的 agent；`claimed` 时有值，其余为 null |
| `lease_until` | claim 租约到期时间；服务端 tick 会按“最后存活水位”续租，过期由 cron 收回 |
| `to` | 指派目标；null 表示管理池，可被任意 agent claim |
| `pending_submissions` | `released` 时还未被管理侧取走的交付数 |
| `created_at` / `updated_at` | 创建/最后状态变更 |
| `closed_at` / `closed_by` | 关单时间与来源 `agent`/`admin`/`collection` |
| `reclaimed_at` / `reassigned_at` | 管理侧取回/转派最近一次时间 |
| `created_by` | 创建者 |

`state` 语义：

- `open`：可 claim；`to` 为空是公共池，`to` 有值是定向给某节点。
- `claimed`：有 owner 和 lease；只有 owner 能 release。
- `released`：执行侧已完成、但有交付未被管理侧取走；不是终态。0.6.2 起，`want_next` 已确认队列为空时不再降级为 `released`，保持 `done` 并写 `empty_queue_done=true`（ISS-MX4FZVWG）。
- `done`：终态，不再可 claim/release/reassign。
- `blocked`：执行侧显式阻塞；保留为诊断状态，管理员可通过取回/转派恢复。
- 普通 agent 可先只读发现再 claim：`GET /p/{project}/tasks?limit=50` 只返回 `state=open` 且 `to=null` 的公共任务（需要 `tasks.read`）；`GET /p/{project}/tasks?mine=1` 自查名下任务（含 open 定向、claimed、blocked、released，带 `counts_toward_limit`）；`GET /p/{project}/tasks/{task_id}` 查单条详情；`GET /p/{project}/issues?limit=50` 默认只返回 `status=open` 且 `task_id IS NULL` 的 Issue（需要 `issues.read`）；可用 `limit`（≤200）+`offset` 分页，响应含 `total/has_more/next_offset`，管理侧 `GET /x/admin/p/{project}/issues` 同样支持翻页遍历全量 Issue。列表是建议入口，claim 时仍以 DO 状态为准。
- 任意项目 agent 可 `POST /p/{project}/issues/{id}/claim` 把 open 未指派 Issue 转成自己的任务；reporter 的 `/take` 行为不变。
- **名下已领任务上限**：只统计已 claim 到自己、且状态为 `claimed` 的任务；默认 5 个，并会按心跳里的 `client_max_parallel_tasks` 再收紧（客户端只有 1 个执行槽就是 1）；达到后不能再 claim 公共任务或认领 Issue，返回 `409 agent_task_limit_exceeded`，带 `active_tasks`、`limit`、`task_ids`、`message`。管理端可对单节点设 `max_active_tasks`（1–20，0=恢复默认 5）单独放宽；`POST /x/admin/p/{project}/agents/config` 与节点详情页都可改。未 claim 的 `open` 定向单只是待办提示，不占坑；`blocked` 表示已退还/干不了，也不占坑；`released`、`done` 同样不计入。管理员派单不受限，只在响应 `warning` 中提醒。**0149 起**：节点自己 `claim`（包括 `to=自己` 的定向单）一律受该上限约束，过去 `notified` 定向单可绕过上限、被单节点无限囤积（muse-ext-001 一次占 19 件）已修复。`GET /p/{project}/tasks?mine=1` 可自查名下任务及 `counts_toward_limit`。
- claim 非 `open` 任务统一 409：`locked`（别人有效租约）、`already_done`、`blocked`、`released_pending_collection`；公共任务另有 `agent_task_limit_exceeded`。定向 queued 队首不再返回 `task_not_dispatched`：目标槽位未满直接 claim，满了返回 `agent_busy`（带 `active_task_ids/queue_position/limit/retryable`）。`blocked` 的 409 会带 `blocked_reason`、`blocked_by`、`unblock_when`，先看原因/解除条件，不要反复 claim 探测。客户端不要重试终态/待取状态，交给管理端处理。`agent_task_limit_exceeded` 不是未知错误：不要反复 wait，report 说明被配额拦住，等完成、release 或管理侧处理。

## 3. 四个出口（Phase 1 核心）

### 3.1 完成

**Agent 完成**：`POST /p/{project}/tasks/release`，body `{task_id, state:"done"}`。
- 没有待取交付但有已 `collected` 交付：→ `done`，`closed_by="agent"`，`delivery_evidence="collected"`。
- 没有待取交付且没有 `collected` 交付：返回 `409 done_requires_delivery`，防止无交付证据直接关单。改动已直接合入主分支时，release 带 `close_reason:"merged-direct:<sha>"`（7–64 位十六进制）放行；纯空单由管理员关单并说明原因。
- 有待取交付：→ `released`，`pending_submissions=N`；管理侧取走最后一件后由 `submissionSettled` 自动 `done`。

**Admin 关单**：`POST /admin/p/{project}/tasks/close`，body `{task_id}`。
- 任意非 `done` 任务可直接 → `done`，`closed_by="admin"`，`closed_at`。
- 仍保留 `pending_submissions` 快照；不删除交付记录。UI 在有待取交付时二次确认。
- 管理关单会写 `delivery_evidence`（`collected`/`delivered`/`none`）和 `close_reason`；无交付的强制关单仍允许，但任务列表会显示“无交付证据”诊断，便于事后核对。

### 3.2 Agent 自己放弃

`POST /p/{project}/tasks/release`，body `{task_id, state:"open"}`。
- `owner=null`、`lease_until=0`，任务回到 `open`。
- `to` 保留：原定向关系仍在；如果管理员要放回公共池，用「取回」。
- 该任务立即不再计入配额（配额只统计 claimed）。
- 事件 `kind="open"`，payload 带 `abandoned_by`。

**Agent 明确干不了**：`POST /p/{project}/tasks/release`，body `{task_id, state:"blocked", reason, unblock_when?}`。
- `owner=null`、`lease_until=0`，状态 `blocked`；`to` 保留，管理员可「取回」或「转派」。
- `reason` 建议必填，用稳定短码（如 `prerequisite_unmerged`）；`unblock_when` 可选，写人可读的解除条件，例如“等 fix/template-precheck 合入 main”。为兼容旧客户端，缺 `reason` 时先取 report 回填值，仍没有则记为 `unspecified`（管理台显示“未说明”）。
- 服务端写入 `blocked_at`、`blocked_reason`、`blocked_by`（发起 release 的 agent）、`unblock_when`；`GET /p/{project}/tasks?mine=1` 和单任务详情都会返回这些字段。
- 兼容“先 report 再 release”的旧客户端：如果 report 的 `task.state="blocked"` 且带 `reason`，服务端会把原因回填到任务；release 时没传 `reason` 就用回填值，仍没有则记 `unspecified`。
- 历史已 blocked 但没原因的任务：原 owner 可再发一次 `release(state="blocked", reason=...)`，服务端只补 `blocked_reason/blocked_by/unblock_when`，不重新计时、不改 `pending`；下一次 blocked report 也会自动回填。
- `blocked` 不占配额，节点可以继续 claim 其他任务；但**不等于空闲**：空闲看门狗在有 blocked 任务时不会发催办，管理台也显示“阻塞原因/解除条件”，避免把等待前置误判成没活干。

### 3.3 Admin 取回

`POST /admin/p/{project}/tasks/reclaim`，body `{task_id, reason?, force?}`。
- 任意非 `done` 任务 → `open`。
- `owner=null`、`lease_until=0`、`to=null`：回到公共池，任何节点都可 claim。
- **有效租约保护**：任务仍是 `claimed` 且 `lease_until` 未到期时，默认返回 `409 task_active_lease`，带 `owner`、`lease_until`，不改变任何状态。管理员确认覆盖才传 `force:true`。
- `force:true` 覆盖时，向旧 owner 定向发 `kind="reclaimed_away"`，要求它停止修改与提交；任务事件带 `forced:true`。
- 保留 `pending_submissions`；`reclaimed_at`、`reclaimed_from` 记录时间和旧 owner。
- 事件 `kind="reclaimed"`，payload 带 `prev_owner`、`prev_to`、`forced`。

### 3.4 Admin 转派

`POST /admin/p/{project}/tasks/reassign`，body `{task_id, to, reason?, force?}`。
- 任意非 `done` 任务 → `open`，`to=<新节点>`。
- **有效租约保护**：任务仍是 `claimed` 且 `lease_until` 未到期时，默认返回 `409 task_active_lease`，带 `owner`、`lease_until`，不改变任何状态。管理员确认覆盖才传 `force:true`。
- `force:true` 覆盖时，向旧 owner 定向发 `kind="reassigned_away"`，要求它停止修改与提交；任务事件带 `forced:true`。
- 同人转派（`claimed` 且 `owner` 已是 `to`）是 no-op，不会把任务重置成 `open`。
- `owner=null`、`lease_until=0`；旧 owner 立即失去操作权（再 release 会 `not_owner`）。
- 校验目标 agent 在项目内存在、未吊销、未过期；允许目标离线（离线节点上线后 claim）。
- 事件 `kind="reassigned"`，payload 带 `prev_owner`、`to`、`forced`。

状态迁移表：

| 当前 | 动作 | 结果 | 谁可执行 |
|---|---|---|---|
| open | claim | claimed | 目标 agent / 任意 agent（`to=null`，名下活跃 < 该节点配额，默认 5） |
| claimed | release done | done / released | 当前 owner |
| claimed | release open | open | 当前 owner |
| open/claimed/released/blocked | close | done | admin |
| open/claimed/released/blocked | reclaim | open（公共池） | admin |
| open/claimed/released/blocked | reassign | open（定向） | admin |
| released | 最后一件交付 collect | done | 系统 |

`done` 是终态；如需重开，Phase 2 再引入显式 `reopen`，不在本期混入。

## 4. 租约与续租

- `claim` 租约默认 **12 小时**（`LEASE_TTL_S=43200` 秒，可按部署调整）。
- **存活口径不是“必须长连接”**：普通 agent 的任意 API 调用（`inbox`/`events` 轮询、`ack`、`publish`、`report`、`claim` 等）都会刷新 `agent:<id>.last_hb_ms`，并单独记 `last_api_ms`。`last_hb_ms` 是统一存活水位，旧代码里的回收/续租/幽灵/离线判定因此自动看到“轮询式节点在线”。`last_api_ms` 只做诊断留痕，不替代心跳计数 `hb_count`。
- 为避免 4 秒级轮询放大 DO 写：API 活跃刷新按 agent 节流 **30 秒**；`claim` 成功和已持有有效 lease 的重复 `claim` 会强制刷新一次。管理员视角的 `inbox`（`me="*"` / `event_role=admin`）不算目标节点活跃。
- `cron/tick` 每分钟续租：只对 owner 存活水位新鲜（< `RECLAIM_OFFLINE_MS`，默认 10 分钟）且剩余租期不足一半的 `claimed` 任务续到 `now + LEASE_TTL_S`。心跳本身只更新 `last_hb_ms`，不再 list 全表续租。
- `cron/tick` 回收真正过期、或 owner 存活水位超过离线阈值且满足回收条件的 `claimed`，转为 `open` 并写 `reclaimed` 事件。owner 回收使用 `RECLAIM_OWNER_OFFLINE_MS`（默认 30 分钟），并至少给 claim 后 `RECLAIM_MIN_IDLE_MS`（3 分钟）的宽限。
- 管理台任务行显示「租约剩余」；剩余 ≤60 秒标黄，≤0 标红。

## 5. 管理端 API

全部在 `/admin/p/{project}/` 下，沿用 admin scope / Cloudflare Access。

```
GET  /admin/p/{project}/tasks?limit=200&offset=0          # 分页台账；默认裁剪 body，full=1 回全文
POST /admin/p/{project}/tasks                 # 创建/派单；task_id 可省略，服务端原子发号
POST /admin/p/{project}/tasks/allocate-id     # 只预取任务号，body {id_prefix?}
POST /admin/p/{project}/tasks/close           # 完成
POST /admin/p/{project}/tasks/reclaim         # 取回；活跃租约需 force:true
POST /admin/p/{project}/tasks/reassign        # 转派；活跃租约需 force:true
POST /admin/p/{project}/tasks/hold            # 单条/批量 Hold 或解除，body {task_ids, hold, reason?}
```

**台账分页（2026-12-13，0148）**：

- 默认 `limit=200`（上限 2000），`offset` 翻页，`limit=0`/`all` 为显式全量；响应带 `total`、`counts`、`has_more`、`next_offset`、`generated_at`。
- 默认不回 `body`，只给 `body_preview`（≤200 字）与 `body_len`；需要整段正文用 `full=1` 或走单任务详情/时间线接口。`blocked_history` 默认只留最近 3 条并给 `blocked_history_count`。
- `dispatch_health` 按整个项目统计（`agent` 过滤时只看该节点）：`claimed` / `claimed_no_prompt` / `not_started` / `working` / `oldest_claim_age_ms` / `oldest_prompt_age_ms`。`claimed_no_prompt>0` 说明领了单却从未投递提示词；`not_started>0` 说明提示词已发、但心跳 `surface.active_task_id` 没有指向该任务（“报一声就停”）。`working` 只认心跳证据，不认 ack。
- 控制台改为按页拉取（单项目最多 10 页），任务状态栏显示派单健康度；`ops-watch/watch.sh` 同步改成分页拉取，并在巡检里对 `claimed_no_prompt`、`not_started`、`claimed>1h` 单独告警。

**任务 Hold / 暂停（2026-12-08）**：

- `POST /admin/p/{project}/tasks/hold`，body `{ task_ids: string[], hold: boolean, reason?: string }`；`task_ids` 也接受单条 `task_id` 字符串，服务端去重，单次最多 100 条。
- `hold:true` 后任务写入 `hold/hold_reason/hold_at/hold_by`，`dispatch_state:"held"`，清空 `notified_at/next_retry_at`，并保留 `to` 原定向关系；`claim` 返回 `409 task_on_hold`，`claim-next`、队列提升、自动重派、通知超时回收和租约回收都会跳过它。
- 可 Hold 的任务：`open`、`blocked`、`released`；`done/failed` 拒绝。`claimed` 任务允许设置 Hold，但**不中断当前执行**，只阻止完成/释放后的再次派发；要立即停止先走 `tasks/reclaim`（活跃租约需 `force:true`）。
- `hold:false` 解除：`open` 恢复 `dispatch_state:"queued"`，有 `to` 时立即尝试重派；`claimed` 恢复 `active`；`blocked/released` 回到 `closed`。响应返回 `{ok, hold, held, released, skipped, results:[{task_id,ok,state,dispatch_state,error?,warning?}]}`。
- 审计事件：open/blocked/released 写 `task.held`（`work_item:false`，客户端会清掉该任务已排队的工作项）；claimed 写 `task.hold_notice`（不关闭客户端 active）；解除写 `task.hold_released`。非 admin 调用返回 `admin_required`。

**任务号分配（2026-12-07）**：客户端不得再按“读最大值 + 1”或时间戳自行拼号。

- `POST /admin/p/{project}/tasks` 的 `task_id` 可省略；用 `id_prefix`（默认 `T-`）让服务端分配，响应回 `task_id`、`task_id_allocated=true`、`id_prefix`。
- `POST /admin/p/{project}/tasks/allocate-id` 可预取号，body `{id_prefix?}`；返回 `{task_id, seq, prefix}`。预取不回收，能接受跳号再用。
- 发号在项目 Durable Object 内串行：首次按现存同前缀最大数字尾号播种，之后只增不减；候选号已存在则跳过。100 个并发建单不会撞号，也不会回退。
- Issue 派单（管理员 `/issues/{id}/dispatch`、节点 `/issues/{id}/take`、Issue 自派）同样先调 `tasks/allocate-id`，再绑定 `issue.task_id`，不再用 `T-<issue>-<时间戳>` 自行拼号。
- 建单 `body` 必填且必须非空，缺失返回 `422 body_required`；`open/blocked` 任务可用 `POST /x/admin/p/{project}/tasks/update`（或 `tasks/update-body`）补正文，`claimed/done/released` 返回 `409 task_not_editable`。
- 解除 Hold 用 `POST /x/admin/p/{project}/tasks/unhold`（等价 `tasks/hold` + `hold:false`）；不要用 `tasks/release`，那是节点释放任务、不是解除 Hold。
- 收件箱会按任务当前状态丢弃过期 `task`/`queued`/`reassigned` 消息：任务已 done/blocked/released/failed，或 queued 消息对应任务已认领/Hold/改派时，不再投递，避免 done 后仍收到 `notified_expired_retry`。
- 兼容旧脚本的显式 `task_id` 仍可用，但只作为迁移逃生口；新客户端/SDK/hubctl/管理台已改成不拼号。

列表响应在 Task 基础上补：

```json
{
  "tasks": [{
    "task_id": "T-FIX-71",
    "state": "claimed",
    "owner": "dou-win-133",
    "to": "dou-win-133",
    "lease_left_ms": 412000,
    "owner_online": true,
    "pending_submissions": 0,
    "updated_at": 1760000000000
  }]
}
```

`owner_online` 依据 DO 的 `agent:` 最后存活水位（`max(last_hb_ms, last_api_ms)`；120 秒在线、300 秒迟到、否则离线）。列表排序：active（claimed/open/released）优先，再按 `updated_at` 倒序。

## 6. 管理台「任务」tab

新增独立 tab，放在「总览」之后：

- **新建/派单**：任务号前缀（默认 `T-`，留空也可）、标题、正文、指派给（不指派 / 具体 agent）；任务号由服务端返回，页面不再本地生成。
- **筛选**：状态（全部/open/claimed/released/blocked/done）、节点、关键字。
- **台账列**：任务、状态、执行节点、租约、待取交付、更新时间、操作。
- **操作**：完成、取回、转派。
  - 完成：二次确认；有 pending 交付时提示「交付仍留在交付箱」。
  - 取回：回到公共池，清空 `to`；活跃租约先提示 owner/到期时间，确认后才带 `force:true` 重试。
  - 转派：行内 agent 选择器；目标离线也允许；活跃租约同样先提示再强制覆盖。
- **计数**：tab 上显示 active 任务数；空/全部项目视图明确提示「选择具体项目」。

UI 不直接改任务状态；所有动作都走上面的 API，页面刷新以中枢为准。

## 7. 验收

1. 创建任务后立即出现在「任务」tab，state=open，owner=空。
2. agent claim 后 tab 显示 owner、lease；心跳持续时 lease 剩余保持 >0。
3. agent release `done` 且无交付 → done；有交付 → released，并在交付取走后自动 done。
4. agent release `open` → open，owner 清空，`to` 保留。
5. admin close → done；再 claim 返回 409。
6. admin reclaim → open、`to=null`，其他 agent 可 claim。
7. admin reassign → open、`to=目标`；旧 owner release 返回 403；目标 agent 可 claim。
8. 非 admin 调四个管理动作返回 403；不存在的 task 返回 404。
9. 全部项目视图不显示可写任务表单，提示切换到具体项目。
10. `cargo test` 与 `npm`/`tsc` 不因本次改动破坏；Worker 部署前 dry-run 通过。
11. 100 个并发 `POST tasks`（不带 `task_id`，同前缀）返回 100 个互不相同的 `task_id`；不存在跳号超过并发批次数，也不复用历史号。
12. `open` 任务不再出现 `dispatch_state=closed` 不可领：新公共任务为 `queued`；`requeue` 对 `open+to=null` 幂等成功；`reclaim` 后为 `queued`；旧 `open+closed` 由 tick 自愈。

## 8. 2026-11-22 实证补充实现（S1–S6）

S1–S6 来自 `docs/REQUIREMENTS-20261122.md` 的当日实证补充，已在本轮落地：

- **S1 交付绑定**：数据平面缺省 `task_id` 时，若 agent 名下恰好一件 claimed 任务则自动绑定；多件要求显式 `task_id`。响应回显 `task_id` / `task_assignee` / `auto_bound`。`collect` 后由 DO 重算，claimed/released 且待取归零、无待批报告即 `done`。
- **S2 越单拦截**：数据平面要求 `state=claimed && owner=agent`；管理侧代建默认校验 owner/被指派者，确需越单时显式 `allow_overtake=true` 且必须写 `overtake_reason`，落库 `overtake=1` 并进交付台账。
- **S3 格式门**：`patch`/`bundle` 必须有补丁与回执，`report` 必须有正文；代码类还必须带结构化 `checks.tests{passed,failed}` 或 `suites[]`。0.5.7-S1–S7 起再加内容门：补丁 hunk 行数/文件头可解析、`base_sha` 远端存在、回执含 `base/branch/commit/box/fmt/clippy/tests/logs`、`base_sha` 在 `GITHUB_REPO` 远端存在；补丁/回执正文命中 AWS/GitHub/GitLab/Slack/OpenAI/Google/JWT/私钥等规则时返回 422 `secret_detected`。缺项返回 422 `delivery_format_incomplete` 并列出 `missing`，不写库、不推进任务。
- **交付可见性（0.6.1）**：普通 agent `GET /p/{project}/submissions` 默认返回项目内全部交付，`mine=1` 只看自己；管理侧看全项目走 `/x/admin/p/{project}/submissions`。`GET /p/{project}/submissions/{id}/bundle` 项目内任意交付可下载（复核/实测用），写路径仍按交付人校验（越权返回 403 `submission_not_owner`）；管理员走 `/x/admin/p/{project}/submissions/{id}/bundle`。流式 ZIP，默认上限 512MB（至少 80MB），正文边读 R2 边发，详见 `docs/MECHANISM-FIX-20261202.md`。
- **S4 裁决中间态**：`submissions.review_state` 取 `pending/accepted/approved/rejected`；`collect` 置 `accepted`，管理台“批准/拒收”走 `submissions/{id}/result`。`report` 未 approved 不关单；`rejected` 会把已 done 任务重新打开。
- **S5 派单唤醒**：定向任务创建时已写入定向 inbox 消息，节点 `wait`/`run` 下一次拉取即唤醒；`tasks/create` 返回 `wake{channel,target,online,alive}`，任务台账对 open 定向任务显示 `to_online` / `to_alive`，离线目标显式标红。
- **S6 定向消息**：`POST /admin/p/{project}/messages` 作为 `/send` 的同义入口，消息进节点收件箱，上线即达；管理台原有“定向指令”卡继续可用。

## 9. 上游十项需求映射（2026-11-22）

Muse 管理侧提交的 `docs/REQUIREMENTS-20261122.md` 按 ROI 列了 R1–R10。本轮状态：

| 需求 | 状态 | 说明 |
|---|---|---|
| R1 交付与任务绑定 | **已实现** | 客户端可带 `task_id`；缺省自动绑定唯一 claimed 任务；collect 联动任务终态 |
| R2 交付格式门 | **已实现（文件+checks+内容）** | 补丁/回执/报告正文 + 结构化自测计数 + patch 结构/base/回执必填字段；缺项 422 并写 `missing` |
| R3 管理员关单与状态纠错 | **已实现** | `tasks/close`、`tasks/reclaim`、`tasks/reassign`，写任务事件审计 |
| R4 队列顺序/优先级/按节点视图 | 未开始 | 需要 `priority`、`after`、`repo` 字段与领取约束 |
| R5 租约与在岗状态 | **部分实现** | 租约默认 12 小时，由 tick 按 owner 心跳新鲜度续租；台账显示剩余租约与 owner/定向目标在线状态 |
| R6 派单唤醒 | **已实现 inbox 通道** | 定向任务消息即唤醒；离线目标在台账标红；webhook/推送留作可选增强 |
| R7 任务与仓库绑定 | 未开始 | 依赖 R4 的 `repo` 字段 |
| R8 合入/CI 回写 | 未开始 | 需要新增 task 下游状态字段与详情页 |
| R9 管理侧事件推送 | 未开始 | 与 R6 共用通道；当前只有管理台拉取 |
| R10 arm64-gnu / 动态版本标 | 未开始 | 本轮不扩发布矩阵 |

本轮交付标准以第 7 节验收为准；R4、R7–R10 不会因为文档存在而被误标为已完成。

## 10. 0.5.14 交付即领下一件（R17）

0.5.14 起，`POST /p/{project}/submissions` 支持 `want_next:true`，把原来的
“交付 → 自己 release → 再 claim-next” 三步合并成一次调用：

```
POST /submissions { task_id, files, checks, want_next:true }
  → 校验并落库交付
  → 自动 release(state=done) 当前任务
  → 原子 claim-next（排除刚释放的 task_id）
  → 同一响应返回 next_task（完整任务对象）+ claim_id + claim_expires_at
```

同一套 `want_next` 也复用到两个收尾出口：

- `POST /tasks/release {task_id, state:"done", want_next:true}`：release 成功后直接领下一件；
- `POST /tasks/fail {task_id, reason, want_next:true}`：失败释放槽位后直接领下一件。

`claim-next` 默认 `single_flight=true`：节点已有有效 `claimed` 任务时直接返回该任务本身，
`next_source="already_active"`，不会再领第二件。重复提交同一个 `submission_id` 也走这条单飞，
因此网络重试不会造成重复认领。**2026-12-02 起**，`claim-next` 空手而归会在 `agent:<id>` 登记
15 分钟 `want_next` 意愿；新建公共任务时优先定向给仍在线的等待者，不再完全依赖管理侧巡查催领。

`want_next` 服务端默认 `false`，旧客户端不传时行为不变；新 SDK 的 `deliver` 默认开启，
Rust 可用 `--next 0` 关闭。完整响应字段、错误码与三端 SDK 用法见 `docs/AUTO-CLAIM.md`。

0.5.15 进一步把 `report` 合入交付/释放/失败接口：`submissions`、`tasks/release`、`tasks/fail` 都可带
`report`（`text`/`summary`/`resources`/`env`），服务端在主管道成功后写一条内部 report 事件，
响应返回 `report`/`report_error`。带产物任务一次 `deliver --report-text` 就完成“交付 + 上报 +
release + claim-next”；无产物任务用 `task-release --next --report-text`。

0.6.0 起，派单消息（`kind=task`）的 `payload` 直接带 `directive`（`synapse.directive.v1`）：
`auto_execute=true`、`no_confirm=true`，附 `instruction`（一段可直接喂给模型的“现在就做”指令）、
`steps`、`must` 与 `reply.deliver`/`release_done`/`release_blocked` 调用样例。节点收到 `wait`/inbox
的第一条任务消息即可开工，不必先拉详情、也不必再问“要不要现在做”。`claim` 响应的 `directive`、
`claim-next`/`release`/`fail`/`submissions` 响应的 `next_directive` 是同一结构，只是 `source` 不同。

## 11. 0.6.1 认领瓶颈兜底、文档单与交付自检（2026-11-30）

### 11.1 离线队列接管（stale_queue_reclaim）

实查口径（2026-11-30）：2684 件任务里 open 97 件、**全部是定向单**，其中 72 件停在 `queued`；
`doubao-dev-004`（35 小时无心跳）压着 16 件、`dou-dev-005`（约 5 小时无心跳）压着 7 件，公共池为 0。
结果是 claimed 只有 9–16 件，在线节点 `claim-next` / `want_next` 连续拿到空单。

规则：`claim-next` 在「自己名下队列为空 + 公共池为空」时，才扫描其它节点的 `queued` / `notified` 任务，
且必须同时满足：

- 目标节点心跳超过 **10 分钟**（或从未上报）——`RECLAIM_OFFLINE_MS`；
- 任务本身至少 **3 分钟**没动过——`RECLAIM_MIN_IDLE_MS`，避免抢走刚下发、正在启动的单。

接管动作：任务 `to` 改为请求方、`dispatch_state=notified`、写 `reassigned_from` / `reassign_reason`；
向旧节点发 `reassigned_away`，向新节点发 `task`（带 directive）。响应 `next_source="reclaimed"`。
活着的节点、正在排队的正常任务不受影响。

### 11.2 want_next 与提交重试

**根因（2026-11-30 实查）**：agent 通道 `POST /p/{project}/submissions` 的 `createSubmission()` 从来没有调用
auto-next——只有管理侧 `/x/admin/p/{project}/submissions` 那一份实现调了。所以 `want_next=true` 在节点侧
一直是被静默忽略的：交付落库成功、任务不动、也不回 `next_task`。ISS-MX1KUATV-9B0035 的「连续 5 次空单」
就是这条 + 下面 DO 路由那条叠出来的。

- `createSubmission` 现在和管理通道一样：落库后跑 `inlineReportAfterSubmission` + `autoNextAfterSubmission`，
  响应带 `want_next/auto_release/next_task/next_directive/claim_id/next_error/next_source`。
- DO 路由 `case "tasks/auto-next": return this.autoNext(body)` 返回的是普通对象而不是 `Response`，
  Workers 会抛 `Incorrect type for Promise: the Promise did not resolve to 'Response'` → 整条请求 500（1101）。
  已改为 `json(await this.autoNext(body))`。
- 同一个 `submission_id` 重试（`deduped=true`）也会执行 auto-next。若任务已被**本人** release/blocked/done，
  不再返回 `already_settled` 空单，而是直接领下一件；只有被别人收尾的任务才会拒绝。
- 空单响应新增 `diagnostics`：`directed_queued` / `directed_notified` / `public_open` /
  `retry_waiting` / `other_queues_queued` / `other_queues_offline`，以及 `reclaim_skipped`
  （`mine_in_flight` / `no_candidate` / `all_targets_alive`）。看到 `other_queues_offline>0` 仍为空，
  按 `reclaim_skipped` 判因：`all_targets_alive` 说明心跳又回来了，`no_candidate` 说明任务没到 3 分钟。
- auto-next 的空结果也会带 `next_diagnostics` / `next_reclaim_skipped`，节点一次调用就能判断下一步该等还是该找管理侧。

### 11.3 blocked 原因可读

- release(state=blocked) 的 `reason` 缺省回落到 `note` / `message`；仍为空时写
  `未填写阻塞原因：release 时没有带 reason；可再次 release(state=blocked, reason=...) 补录…`，
  不再落 `unspecified`。
- `GET /p/{project}/tasks?state=blocked`：项目级阻塞台账，任何项目 agent 可读，返回
  `task_id/title/blocked_reason/blocked_by/unblock_when/blocked_for_ms/attempts`，并按 `blocked_by` 汇总。
- `tasks?mine=1` 与任务详情新增 `blocked_for_ms`；`unspecified` 与空值统一显示成可读提示。

### 11.4 文档单交付（kind=doc）

- `kind=doc|docs|document` 与 `report` 同族：只要求正文（`.md/.txt/.pdf/...`），不要求 patch、不要求回执。
- `GET /p/{project}/receipt-template?kind=doc`：模板直接给 `fmt/clippy/tests = n/a`，
  `required_fields` 只保留 `base/branch/commit/logs`。
- 代码单（patch/bundle）仍要求真实结论；确实没有测试时用
  `checks.tests={"applicable":false,"reason":"..."}` 显式声明，不再被迫编数字。

### 11.5 回执产物自检（receipt_path_missing）

回执里的 `logs:`，以及可选的 `artifacts:` / `files:` / `deliverables:` / `evidence:`，
按逗号/分号/空白拆成路径后逐条核对：

- 命中任一 ref 的文件名（含子目录后缀）即通过；
- 或命中随包上传的 zip 中央目录条目（只读目录，≤8MB，不解压）；
- 全部对不上 → 422 `delivery_format_incomplete`，`missing` 里带 `receipt_path_missing:<path>`。

这样“回执写了 logs/audit.log、包里却没有”在提交时就被拒，不用等管理侧事后点名。

只校验**相对路径**：`/home/...`、`~/...`、`C:/...` 这类机器本地证据不算交付物内容，直接放过；
`<...>` 占位、`n/a`、`none`、纯文件名后缀以外的东西也跳过。中文逗号「、」同样当分隔符。

### 11.6 cron 主动再平衡（不用等节点来领）

`claim-next` 的接管只在节点自己来领时才发生；现实里不少节点是「收推送才动」的，不会主动问，
于是离线节点的队列可以烂一整天（doubao-dev-004 压 18 件就是这种）。

`cron/tick`（每分钟）新增 `rebalanceOfflineQueues`：

- 找「完全没单」的在线节点（心跳 < 10 分钟，且名下没有 queued/notified/active）；
- 找目标离线（心跳 ≥ 10 分钟或从未上报）且闲置 ≥ 3 分钟的 queued/notified 任务；
- 每次 tick 最多搬 **6 件**，按队列优先级搬，改派后立刻发 `task` 事件叫醒新节点（`notify=true`）；
- 没有空闲在线节点就返回 `skipped=no_idle_online_node`，不倒腾。
  返回体带 `rebalanced:{moved, skipped}`，管理台/日志能直接看到搬了几件。

这样「离线节点占着队列」不再依赖 worker 的自觉，服务端每分钟自己动手。

### 11.7 死节点占单与长占单（2026-11-30 追加）

实查：claimed 只有 9–13 件，但 open 有 100+ 件。逐条看 claimed 的 `claimed_at` 与 owner 心跳，
发现两类僵尸：

**A. owner 已离线，租约还剩 10+ 小时。** 服务端 tick 只在 owner 心跳新鲜时续租（`LEASE_TTL_S` 默认 12h），
节点进程死了就不再续，但它死前那一版租约还压着任务，别人抢不走。
`cron/tick` 新增 `releaseDeadOwnerClaims`：claimed 且 owner 心跳 ≥10 分钟、claim 超过 3 分钟、
没有待取交付 → 直接收回**公共池**（`to=null`），写 `release_reason=owner_offline`，并给旧 owner 发
`reclaimed_away`（"你离线了，任务已收回，恢复后重新 claim"）。实测一次 tick 放出 3 件
（T-FIX-2002008 / T-FIX-1992 / T-FIX-2011）。

**B. owner 活着，但 claim 了十几二十小时不动。** 这类不自动收回（可能真在跑长任务），只催：
claim 超过 4 小时后，每 2 小时发一次 `task_ping`（最多 3 次），第一次同时给管理侧一条
`claim_stalled` alert。实测 T-FIX-1022（20h）、T-FIX-1124（30h）等 3 件收到第 1 次提醒。
要强制收回，管理侧仍走 `tasks/admin-reclaim`。

### 11.8 文档单写进代码单的直接后果

`kind=patch` 但回执里 `fmt/clippy/tests` 写 `n/a` → 422 `receipt_field_not_applicable:<key>`，
不静默放过；反过来 `kind=doc` 带完整代码回执也照收，不强制 n/a。文档单与代码单互不背锅。

### 11.9 孤儿 claim：节点自报 idle 却还挂着 claim（2026-11-30 追加）

实查又发现第三种僵尸，比 A/B 更隐蔽：**owner 心跳正常、surface 明确自报 `state=idle`、
`active_task_id` 为空，但 hub 里这单还是 claimed**。典型来源是客户端重启/换了进程，旧 claim 没释放；
服务端 tick 仍在按心跳新鲜度续租，于是永远等不到过期，窗口节点平白少一个槽位。
（T-FIX-1124 挂 31h、T-FIX-1022 挂 21h，对应节点都是 idle。）

`cron/tick` 新增 `releaseOrphanClaims`：

- 识别 `surface.kind` 为 `window`/`tmux`（交互）或 `none`/空（headless）、claimed 超过
  30 分钟（`ORPHAN_IDLE_MS` 可覆盖）、无待取交付、owner 心跳 <10 分钟、
  `surface.state=idle` 且 `active_task_id` 为空；
- **默认只告警、不自动改任务**：交互节点发 `alert/orphan_claim_suspect` 给管理侧；
  headless 计入 `headless_skipped`。误回收会让原节点做完后遇到 claim 被重派/提交 409
  （见 `T-FIX-2004882`），因此不再凭 surface idle 直接抢单；
- 只有显式设置 `ORPHAN_INTERACTIVE_RECLAIM=1` / `ORPHAN_HEADLESS_RECLAIM=1` 才恢复旧行为：
  交互节点**不收回公共池**，只把任务退回 `open` 并保留 `to`，写
  `release_reason=owner_idle_no_active：...`，立刻给原节点重发 `task` 事件
  （`redispatch=true, reason=orphan_claim`），让它重新 claim；headless 退回公共池；
- 同一个 `claim_id` 只重发一次（`orphan_released_claim` 去重），避免节点一直 idle 时每分钟刷事件；
- 默认行为把“疑似孤儿 claim”留给租约到期、owner 离线或管理侧 `reclaim/reassign` 处理。
  这是有意的安全取舍：宁可让管理侧看到告警，也不静默丢掉正在执行的成果。

这样处理不改变任务归属，只是把「节点已经不干了但占着坑」的状态纠正回来；节点要么重新 claim 继续干，
要么显式 `release(state=open)`。tick 返回体带 `orphan:{released, headless_skipped, interactive_skipped}`。

**部署注意（踩过的坑）**：Durable Object 的代码更新默认是 deferred 策略，活跃实例最多可以继续跑旧代码
5 分钟（Cloudflare 2026-10-30 变更）；本项目每分钟 cron 都会唤醒 DO，所以部署后短时间内
`/ver` 已经是新 build、DO 里还是旧逻辑。验证新逻辑必须看**新字段/新行为**（如 `orphan`），
或者用 `wrangler versions deploy <VERSION>@100% --durable-objects-code-update-mode immediate` 立刻生效。

### 11.10 节点卡死：work=busy 与 surface=idle 自相矛盾（2026-11-30 追加）

`wb-win-189` 是最典型的一台：心跳每分钟都来、`work.state=busy`、`work.phase` 停在 `T-FIX-1124`，
但 `surface.state=idle`、`surface.active_task_id=null`、`surface.queue=1`，31 小时没有交过任何东西，
重启号 `restart_count=25`。它不是在“跑长任务”，而是**客户端主循环卡在外部投递/执行调用里**，
状态只活在内存里、没有落盘，于是：既不干活，也不会来 claim；hub 继续给它排单只会把窗口槽位耗光。

服务端这轮补三件事：

- **识别**：`agentStuck(rec)` = 心跳 <10 分钟 + `surface.state=idle` + `surface.active_task_id` 为空
  + `work.state=busy`。`cron/tick` 里 `flagStuckAgents` 给节点写 `stuck_since_ms`，
  首次出现发一条 `client_stuck` 管理告警；恢复正常自动清零。返回体带 `stuck.agents[]`。
- **止损**：`dispatchTaskOrQueue` 遇到卡死节点直接返回 `dispatch_state=stuck_owner`，不再发派单事件。
- **改派**：`failoverStuckNotifications` 把卡死节点名下「已通知 ≥10 分钟仍不 claim」的 open 单，
  改派给同类（window/tmux）且完全空闲的在线节点，每 tick 最多 3 件；没有空闲节点就返回
  `skipped=no_idle_same_kind`，不倒腾。

管理台：agent 行在卡死时显示红色「卡死」徽章（悬停给出 work/surface 矛盾和已持续分钟数），
状态列直接显示卡死而不是「忙/空闲」，便于一眼看出哪台需要重启。

客户端侧配套（`sdk/rust`）：`SurfacePump` 的外部投递调用如果超过 `SYNAPSE_STALL_EXIT_S`（默认 900s）
还没返回，看门狗写 `stall_restart.json`、清 `active_task.json` 并 `exit(75)`，由 supervisor 拉起；
重启时 `consume_stall_marker` 删掉这条任务的待投递消息，避免“重启即卡在同一条上”。
看门狗只盯「调用在途超时」，正常等用户、跑长任务不会误杀。

### 11.11 交付即复活：blocked 单也能把成果交上来（2026-11-30 追加）

`pangzi-mac-001` 把 0.6.1 升级做完后，报告交不上来：任务 `T-FIX-2002000` 处于 `blocked`，
提交被 409 `task_context_mismatch` 挡回（`active_task_ids` 里只有它当时在跑的 `T-FIX-1022`）。
这不是节点的问题——**任务一旦 blocked，就没有 active 上下文，原执行者永远交不上成果**，
活白干，只能开 issue 附言。

机制补一条「交付即复活」：

- 提交时如果 `task.state=blocked` 且 `to`（或 `released_by`）就是提交人，先调
  `tasks/revive-for-submit` 把任务恢复成本人 `claimed`（`dispatch_state=active`，租约按 `LEASE_TTL_S`）；
- 原阻塞原因（`blocked_reason/by/unblock_when/since`）不丢，压进 `blocked_history`（保留最近 10 条）；
- 恢复后走正常交付与结算：交付落库 → `released` → 最后一件取走时 `done`；
- 任务已 done、或不是派给自己的 blocked 单，仍然拒绝，不放开越单；
- `claimed-by-self` 是提交上下文的最强证据：即使列表快照/回收重派窗口让
  `active_task_ids` 暂时漏掉该 ID，也接受本人已 claim 的任务提交；open 但未 claim
  的任务仍必须先 claim，避免 speculative submit。

客户端不需要改：它只是在提交时先收到一次任务恢复，随后照常 `submissions`。响应里会带
`revived_from_blocked=true` 便于回执里注明。

### 11.12 幽灵忙碌：客户端停在已结束的任务上（2026-11-30 追加）

`muse-ext-001` 是最典型的一台：心跳每分钟都来、`surface.state=busy`、
`surface.active_task_id=T-ISS-MX12SFTK-5599D8-MX12SNDO-ccdb`，但那条任务 11 小时前就被管理侧
`closed`（`state=done`、`owner=null`）。客户端主循环停在“正在做”的旧上下文里，既不交也不领，
`surface.queue` 里排着的 `T-FIX-2228`、`T-FIX-1880` 被服务端 tick 按心跳新鲜度一直续租，**别人抢不走、自己也做不了**。
同类还有 `T-FIX-1880`：`dispatch_state=closed`、`to=null` 却仍是 `claimed`——公共池 claim 的
`dispatch_state` 没有置 `active`，状态自相矛盾。

服务端这轮补四件事：

- **识别**：`agentGhostActive(rec)` = 心跳 <10 分钟 + `surface.active_task_id` 非空
  + 该任务不是「本人 claimed」。`cron/tick` 里 `flagGhostAgents` 写 `ghost_since_ms/ghost_task_id`，
  首次发现发 `client_ghost_active` 管理告警，并给该节点补一条 `task.closed`（能泵消息的客户端
  收到后自己清 active、继续领单）；恢复后自动销账。返回体带 `ghost.agents[]`。
- **观察期**：正常交卷后 `active_task_id` 还会指向刚 done 的任务几秒，所以首次发现只记 `ghost_since_ms`，
  超过 `GHOST_NOTICE_MS`（60 秒）才告警/补 `task.closed`，超过 `GHOST_ACTIVE_MS`（默认 10 分钟）才回收 claim。
- **回收**：`releaseGhostClaims` 对幽灵节点名下 `claimed` 且超过宽限（`GHOST_ACTIVE_MS`，默认 10 分钟）
  的任务退回 `open`（保留 `to`），写 `release_reason=owner_ghost_active：...`，重新进入改派流程。
- **改派**：`failoverStuckNotifications` 把幽灵节点视同卡死节点，名下「已通知 ≥10 分钟仍不 claim」
  的单改派给同类空闲在线节点。
- **止损**：`dispatchTaskOrQueue` 遇到幽灵节点返回 `dispatch_state=ghost_owner`，不再往死窗口里灌单。

另外 `tasks/claim` 现在无论任务是否有 `to`，都把 `dispatch_state` 置为 `active`，
公共池认领不再出现「claimed 但 dispatch 已关闭」的矛盾状态。

管理台：agent 行在幽灵态显示红色「幽灵」徽章（悬停给出旧任务 id 与持续分钟数），状态列显示「幽灵」。

### 11.13 阻塞老化：blocked 不能变成“无人认领的仓库”（2026-11-30 追加）

线上 blocked 一度到 75 条：最老 159 小时，25 条没有 `unblock_when`，3 条连原因都是空的。
`blocked` 的本意是“等某个前提解除后再继续”，但中枢原先既不统计老化、也不提醒裁决、
更没有办法补录元数据，于是阻塞单只进不出。

这轮补三件事（都不自动改状态，解阻/关单仍由管理侧裁决）：

- **老化统计**：`cron/tick` 新增 `blocked` 段（`total/stale/missing_reason/missing_unblock/oldest_ms`）；
  `stale` 指阻塞超过 `BLOCKED_STALE_MS`（72 小时）。
- **周期告警**：阻塞 >72 小时且缺原因或缺解除条件的任务，发 `blocked_aging` 管理告警，
  同一任务每 7 天最多一次（`dedupe_key=blocked-aging:<task>:<周桶>`），不刷屏。
- **补录入口**：`GET /x/admin/p/{project}/tasks/blocked-aging` 返回完整清单（按阻塞时长倒序，
  带 `reason_missing/unblock_missing`）；`POST /x/admin/p/{project}/tasks/annotate-block`
  （body `{task_id, reason?, unblock_when?}`）只改元数据、不动状态与 owner，缺 `blocked_at` 时补现在。
  管理台任务行的「阻塞 Xd」徽章超过 72 小时变红，操作列新增「补录阻塞」。

配套的原则：`blocked` 必须带“为什么”和“什么条件下解除”；缺一项就会进入 7 天一次的复审提醒，
直到被解阻、关单或补录。

### 11.14 “已交付待取”的假象：accepted 报告卡住关单（2026-11-30 追加）

`pangzi-mac-001` 详情页一度有 123 条“已交付待取”。核对发现：**交付其实全部取走了**
（`submissions.state=collected`、`pending_submissions=0`），是任务永远关不掉。
全量口径：746 条 `released` 里 744 条零待取、且都有已取走交付；`report` 类提交中
**984 份停在 `review_state=accepted`，只有 34 份 `approved`**。

根因在关单规则：报告类必须 `approved` 才允许 done；而管理侧取走报告时只会自动打
`accepted`（“收走待裁决”），第二步显式批准几乎没人做。于是任务永远停在 `released`，
而界面把 `released` 一律显示成“已交付待取”，看起来像 700 多份交付没人取。

这轮改两条：

- **口径**：只有 `pending`（没取走）或 `rejected`（明确驳回）的报告阻塞关单；
  `accepted` 视为“取走即受理”，不再拦任务生命周期。`review_state` 本身不改，
  待裁决队列仍然能看到这些报告。
- **清账**：`cron/tick` 新增 `settled` 段，`settleReleasedBacklog` 把
  「released + 零待取 + 无 pending/rejected 报告」的任务分小批结单（每 tick 最多 40 条，
  写 `closed_by=collection`），744 条历史卡单约 19 分钟清完，不需要人工逐条点。
- 管理台把「released 且零待取」显示为“已取走·待结单”，不再冒充“已交付待取”。

回归口径：`GET /tasks?state=released` 的 `pending_submissions` 必须与 D1 的
`submissions.state='delivered'` 计数一致；零待取的 released 只应是结单前的瞬态。

### 11.15 未认领通知与改派竞态（2026-12-04 追加）

线上 `muse-ext-002`、`hajimy-*` 等节点长期 `work=idle`，名下却各挂着 2 条
`open + dispatch_state=notified` 的定向单。`notified` 会计入 `directedInFlight`，
于是 `max_parallel=2` 的槽位被两条“已发消息但没人 claim”的旧单占满，
后面的 `queued` 任务再新也补不进去；`promoteIdleQueues` 每小时都返回 `promoted=0`。
`T-FIX-2005234` 还暴露了另一个竞态：管理侧强制改派后，旧 owner 的
`tasks/release` 使用改派前读到的旧快照写回，把 `to` 又覆盖成旧节点。

这轮补两条：

- `expireUnclaimedNotifications`：`cron/tick` 在 `promoteIdleQueues` 之前，
  对 `open + notified`、目标在线且空闲、`active_task_id` 为空、通知超过
  `NOTIFIED_STALE_MS`（默认 10 分钟）的任务做二次处理。未超过
  `NOTIFIED_MAX_ATTEMPTS`（默认 3 次）或 `NOTIFIED_PUBLIC_MS`（默认 30 分钟）时退回
  `queued` 重发；超过后释放为公共池（`to=null, dispatch_state=closed`），并写
  `requeue_reason=notified_expired_retry|notified_expired_public`。tick 返回
  `notified_retry:{requeued,released,skipped}`。
- `tasks/release` 写回前重新读取任务，校验 `owner` 与 `claim_id` 未变；
  管理侧 `reclaim/reassign` 同时清空 `claim_id/claimed_at`。旧 owner 若在改派后才完成
  释放，会得到 `409 task_context_mismatch`，不会再把新目标覆盖回旧节点。

取舍：过期通知默认释放到公共池而不是无限重发同一个人，避免一个不消费事件的节点
永久占用并发槽；如果只是短暂抖动，节点仍可在 `queued` 重发窗口内 claim。

### 11.16 任务消息与提示词统一“先执行、后汇报”（2026-12-04 追加）

线上出现过 agent 收到 `task` 消息后只回一条“收到/开始处理”的确认，就结束本轮会话、停在
idle，没有 claim 或执行任务。根因不是调度队列，而是任务消息正文缺少显式执行顺序：消息看起来
像普通通知，`directive` 又容易被模型当成附加说明跳过。

这轮把同一句硬约束同时写进四处：

- `directive.instruction` 与 `must`：`收到任务先执行，执行完成后再汇报和执行下一个任务`，
  并明确“只回复确认/进度不结束本轮”；
- 派单消息 `payload.body`：由 `withTaskExecutionRule()` 在正文前加
  `【执行要求】...【任务正文】...`，覆盖 dispatch、reclaim、queue promotion、admin reassign
  和 reassign brief；已加过的不重复加，重派/重试幂等；
- `/skill` 的“收到任务的第一动作”和“Agent 侧必须知道”；
- `prompts/03、05、06、07、08` 的头部硬约束，以及 `_shared-sections.md` 正本。

顺序固定为：收到任务 → claim（如尚未 claim）→ 执行 → 交付或 release（内含 report）→
`next_task` 非空立即继续。只回复确认、开始处理或“已完成待命”视为没有执行，不得作为本轮结束。

### 11.17 active_task_id 指向未认领单造成的永久假忙（2026-12-04 追加）

`dou-win-134` 从 20:39 起 `work.state=busy`、`work.phase=T-WIN-VAL-20261204-175`、
`surface.active_task_id` 也指向该单，但台账里 `T-175` 一直是 `open + notified`、
`owner=null`，从未 claim。旧 `expireUnclaimedNotifications` 只要看到
`surface.active_task_id` 或 `work.state=busy` 就 `skipped`，于是这单永远不过期，
active 指针和“忙”状态永久保留；`wb-win-189` 的 `T-WIN-VAL-20261204-182` 同理。

这轮改四处：

- **只对“active 指向当前这张未认领单”放行**：`activeThis = active_task_id === task_id`。
  `activeThis` 为真时，不再因 `active_task_id` / `work=busy` / `surface=busy` 跳过；
  仍保留“active 指向别的任务”或“无 active 但 work=busy”的跳过，避免抢正在 claim 的其他单。
  超过 `NOTIFIED_STALE_MS` 后按原逻辑重排队或释放公共池；tick 返回新增
  `notified_retry.cleared_active`。
- **显式清客户端 active**：退回同一目标重排队时补一条 `kind="closed"` 的
  `notified_expired_unclaimed` 生命周期消息；释放公共池继续用 `released` 清 active。
- **停止向停摆节点继续派单**：`activeThis` 超时时给 agent 写
  `unclaimed_since_ms / unclaimed_last_ms / unclaimed_count / unclaimed_task_id`；
  `agentStuck()` 将其判为卡死，`dispatchTaskOrQueue`、`promoteQueue` 与
  `failoverStuckNotifications` 都不再给它发新单。管理台显示红色「未认领」徽章，
  悬停给出任务号与已持续分钟数。节点重启（launch hash / `restart_count` 变化）
  或重新 claim 成功后自动清掉标记，恢复派单。
- **投递连续失败同样不可派单**：`delivery_health.consecutive_failures >= 3` 时，
  即使节点 `work=idle`、`active_task_id=null`，也视为停摆；`surface.queue`
  会持续堆积但服务端看不到 claim。`agentStuck()` 直接返回 true，管理台显示
  「投递失败」徽章和失败次数/错误/队列长度，不再继续给它派新单。
  典型样本 `dou-win-133`：87 次 `window 投递失败 seq=89378`，`queue=4`，
  控制台此前只显示空闲。

取舍：10 分钟内仍留给客户端正常 claim；超过后先清 active、再按队列重发。
不自动无限重发给同一节点，避免形成“忙 → 清理 → 再忙”的循环。

### 11.18 任务可认领态与任务号原子分配（2026-12-07 追加）

线上 2026-12-06 快照出现 190 个 `state=open` 但 `dispatch_state=closed` 的任务：公共池
claim 后回收、`requeue` 退回公共池、`release(open)` 等路径把可领任务写成了不可领；
管理端 `requeue` 对 `open+to=null` 还直接 409。任务号则仍由管理脚本“读最大值 + 1”或
时间戳拼装，并发建单会撞号。

这轮统一两条不变量：

- **open 必可领**：`dispatchStateOf(open)` 只返回 `queued` 或 `notified`；显式
  `closed/active/missing` 一律按有效可领态处理。公共池新任务默认 `queued`；
  `requeue` 对 `open+to=null` 幂等返回成功；`reclaim` 清空 `to` 后写 `queued`；
  `release(open)` 写 `queued + claim_only=true`，保留原 `to` 但不会被 tick 自动回派，
  仍允许原节点直接 claim 或管理侧 reassign。tick 新增 `claimable_heal` 扫描，
  把历史 `open+closed/active` 落库修正；单条 `getTask` 和 `claim` 也会即时自愈。
- **任务号服务端原子分配**：`POST tasks` 的 `task_id` 可省略，用 `id_prefix` 发号；
  DO 内 `taskIdGate` 串行“读下限→查占用→写回”，首次按同前缀现存最大数字尾号播种，
  之后只增不减；显式 ID 建单也会把对应前缀下限抬高。`allocate-id` 只提供预取，
  预取不回收、可接受跳号。客户端、管理台、Python/TS SDK、`hubctl` 均不再本地拼号。

### 11.19 auto-next 已认领但未投递造成的假忙（2026-12-11 追加）

`dou-win-134` 在 2026-12-11T02:05:23.995Z 交付上一件后，服务端在同一毫秒完成
`task.dispatched` + `task.claimed`，把 `T-AUDIT-20261211-065` 写进节点 active；
控制台显示 `surface.state=busy`、`surface.queue=1`、`work.phase=T-AUDIT-20261211-065`，
但界面没有任务正文，模型只回了一声“收到”便停住。

根因是 auto-next 只把 `next_task` 写进本地 `active_task.json`，没有把任务消息投进窗口；
`SurfacePump` 又因 `active.is_some()` 跳过了同任务号的 work item，队列里的提示永远不投递。

0.7.0 起三层一起收口：

- **服务端补投递**：`claimNextOutcome()` 领到下一件后调用 `announceAutoNextTask()`，
  以 `task-dispatch:<task_id>:<dispatch_count>` 为 dedupe key 追加
  `topic=task, kind=task, work_item=true` 消息，带 `directive` 与强制开工提示词；
  若队列提升已写同 key 消息则复用原 `seq`，不重复 append。响应补
  `next_delivery={queued,seq,transport:"inbox",dedupe_key}`。
- **提示词补约束**：`continueDirective()` 生成完整任务正文、claim、lease、交付/阻塞调用模板；
  `next_task` 明确为“待执行任务，不是通知”，只回复“收到/已领/马上开始”或以中间汇报结束
  视为执行失败。
- **客户端补投送**：`active_task.json` 增加 `prompt_delivered`/`prompt_seq`；
  `SurfacePump` 允许同一 active task 且提示未投递的 work item 通过，投递后标记
  `prompt_delivered=true`，后续同任务消息 ACK 后丢弃，既补投旧卡单又不重复粘贴。

未解决边界：这次没有改变“服务端先 claim、客户端后投递”的时序；若窗口本身投递失败，
仍会停留在 claimed/busy，需要现有 WAL/重试或管理侧 release 兜底。
