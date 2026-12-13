# 0149：台账切片前置、claim 投递证据与定向领单上限（2026-12-13）

基线：`b71a959`（0.7.2 / build `perf-hardened-20261213`）。只改 Worker 与文档，不重新打整包，不推 GitHub。

## 1. 为什么 0148 上线后第一眼像没生效

- Cloudflare 自 2026-10-30 起，Durable Object 的代码更新默认**延迟**：活跃对象最多继续跑旧代码 300 秒，之后重置并采用新代码。
- 0148 部署后 4 分钟内测 `/x/admin/p/yeban/tasks?limit=2` 仍是 36.6MB 的旧整包、`q` 参数被忽略；到第 6 分钟再测变成 4.5KB 分页响应。
- 结论：改动同时落在 Worker 和 DO 时，验收要等 **≥5 分钟**；`/ver` 只证明 Worker 新代码，不证明 DO 已切换。0149 把这一点写进 `docs/CI-CD.md`。

## 2. claim 会清空 `prompt_sent_at`，派单健康度误报

- 现场：27 条 claimed 里 24 条 `prompt_sent_at=null`，`dispatch_health` 报 `claimed_no_prompt=24`；但这些任务其实都推送过（`notified_at`/`dispatch_count` 有值），只是被 claim 覆盖掉了。
- 根因：`claim()` 写入 `claimedTask` 时固定 `prompt_sent_at: null`，把「提示词已发」的证据抹掉；claim 自身又是一次同步投递。
- 修复：
  - claim 时保留已有 `prompt_sent_at`，从未推送过的补 `now`（claim 响应即投递）。
  - `promptSentAtOf(t)` 用 `prompt_sent_at || notified_at` 兜底，旧数据也能正确分到 `not_started`，而不是 `claimed_no_prompt`。
  - `claim_age_ms`/`prompt_age_ms` 只在 `state=claimed` 时输出，避免 done/blocked 行被读成“还在跑”。

## 3. 定向任务绕过并发上限，单节点囤单

- 现场：`muse-ext-001` 名下 19 条 claimed，心跳 `surface.active_task_id` 只有 1 条在跑；19 条都是 `to=muse-ext-001` 的定向单。
- 根因：`claim()` 只在 `dispatch_state=queued` 时检查 `activeTaskLimit`；定向单一旦是 `notified`（已推送过）就跳过检查，节点可按 `task_id` 无限 claim。
- 修复：对**所有新 claim**（open / released / 过期 claimed）统一查 `activeTaskLimit`，达到上限返回 `409 agent_task_limit_exceeded`（定向单同样受限）。已在自己名下且租约有效的 claim 仍走 `already` 分支，不受影响。

## 4. 单页 2–6 秒：切片前先 enrich 了 1.3 万条

- 现场（0148 已生效后）：`limit=1` 约 2.0s、`limit=200` 约 6.0s、`state=done&limit=200` 约 4.2s；控制台 10 页要 40–60s。
- 根因：`listTasks` 对全部 13,549 条任务逐条 enrich（effective_priority、seenMs、在线态、queue_position）后才切片。
- 修复：`task-list.ts` 拆出 `selectTaskPage()`（只做过滤/排序/计数/切片，13.5k 条约 2.5ms），DO 只对当前页 ≤200 条 enrich；队列位置仍按全项目 open 队列算，保持稳定。
- 派单健康度只看 claimed（最多几十条），不再扫全库。

## 5. 版本

- `VERSION.build` 与 `BUILD_TAG` bump 到 `perf-hardened-20261213b`；SDK 保持 0.7.2（客户端无改动）。

## 6. 验证

- `wrangler@4 deploy --dry-run`：Total Upload 962.82 KiB / gzip 232.27 KiB。
- `selectTaskPage` 合成 13,549 条：切片 200/offset 400 正确，计数 `total/open/claimed/blocked/done` 正确，耗时 ~2.5ms。
- `buildDispatchHealth`：27 条 claimed（5 条 prompt_sent_at、15 条仅 notified_at、7 条都没有）→ `claimed_no_prompt=7`、`not_started=13`、`working=7`，证明 `notified_at` 兜底与三态判定正确。
- `trimTaskForList`：默认无 `body`、`body_preview=200` 字；非 claimed 任务 `claim_age_ms/prompt_age_ms` 为 null。

## 7. 上线后验收

1. `/ver` 的 `build` 应变为 `perf-hardened-20261213b`；**等 5 分钟**再测任务接口（DO 延迟切换）。
2. `?limit=1` 应 <300ms，`?limit=200` 应 <1s；响应带 `total/has_more/dispatch_health`，默认无 `body`。
3. `dispatch_health` 的 `claimed_no_prompt` 应接近 0（真正没推送过的才会留下）；`not_started` 应能列出“领了但心跳没开工”的单。
4. 已被 muse-ext-001 囤住的 19 条历史 claimed 不会自动释放；需要租约到期（12h）或管理侧 `tasks/reclaim` 批量取回。0149 只阻止继续新增。

## 8. r2 追加：反馈单里的派单错配（wb-kong / muse-ext-001）

- 现场：wb-kong 正在跑公共池任务 `T-FIX-2017670` 时，服务端仍把 `T-FIX-2019232`、`T-FIX-2018302`、`T-AUDIT-20261213-141` 连续推给它；10 分钟内没 claim，判 `notified_expired_unclaimed` 并改派 `muse-ext-001`；节点随后再 claim 得到 `403 not_your_task`。同期 muse 名下 claimed 已滚到 22 件。
- 根因一：`directedInFlight` 只数 `to=该节点` 的 open 通知，不数节点已经 claim 到的公共池任务 → 忙节点被当成空闲，定向单照推。
- 根因二：`agentMaxParallel` 忽略心跳里的 `client_max_parallel_tasks`（客户端真实并行槽位），服务端按默认/配置派，客户端只能并行 1 时并不住。
- 根因三：`failoverStuckNotifications` 选健康目标时同样只看 open 队列，不看 claimed 存量 → 任务持续倒进已经 22 件的 muse。
- 根因四：`claim` 先判 `to` 归属再判终态，已 done 的旧单返回 `403 not_your_task`，而不是 `409 already_done`。
- 修复：`agentMaxParallel` 与 `activeTaskLimit` 都取 `min(服务端配置, client_max_parallel_tasks, 上限)`；`directedInFlight` 改为“已 claim 且租约有效 + to=我的 notified/active”去重计数；改派目标按同一口径排除饱和节点；claim 把 `already_done` 提前到归属判断之前。
- `expireUnclaimedNotifications` 增加：`work.task_id` 与 `surface.active_task_id` 指向不同任务时跳过，避免把客户端串台算成“收到不 claim”。
