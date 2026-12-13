# 0148：台账分页、巡检分页与 CI 去噪（2026-12-13）

基线：`47ab7d8`（0.7.1 / build `perf-hardened-20261211`）。只改 Worker、管理台、CI 与文档，不重新打整包，不推 GitHub。

## 1. 管理端任务列表不可用（37.5MB）

- 现场：`GET /x/admin/p/yeban/tasks` 返回 200，但响应体 37,499,637 字节，30s/60s 都读不完；`?limit=5`、`?limit=1` 被完全忽略。
- 根因：DO `listTasks()` 全量取任务（每条带最长 64KB 的 `body`）、全量 enrich 后整包 `Response.json`，Worker 再全量补 `pending_review/collected/online`，最后整包返回；`listTasksCache` 缓存的是整包字符串。
- 修复：
  - 新增 `worker/src/task-list.ts`（纯逻辑，可脱离 DO 测试）：`parseTaskLimit/parseTaskOffset/parseTaskFull`、`dispatchPhaseOf`、`buildDispatchHealth`、`trimTaskForList`、`pageTaskList`。
  - DO `tasks/list` 接收 `state/agent/q/limit/offset/full`；默认 `limit=200`（上限 2000，`0`/`all` 显式全量），排序后切片；缓存 key 纳入全部参数。
  - 默认裁剪 `body`（保留 `body_preview` 前 200 字与 `body_len`），`blocked_history` 只留最近 3 条并给总数；`full=1` 才回完整正文。
  - 响应新增 `total`、`counts`（按状态，含 total）、`has_more`、`next_offset`、`generated_at`、`dispatch_health`。
  - 每个任务新增 `started`：只有 `claimed` 且心跳 `surface.active_task_id` 指向该任务才为 true。
  - `dispatch_health` 按整个项目统计（`agent` 过滤时只看该节点）：`claimed/claimed_no_prompt/not_started/working/oldest_claim_age_ms/oldest_prompt_age_ms`。`not_started` 就是“提示词发出去了、节点也报了一声，但心跳没有在跑”的假忙。
  - `dispatch_phase` 由 `claimed_no_prompt / not_started / working` 三态组成，只认心跳证据，不认 ack（任务提示词本身不带 `ack_required`）。
  - Worker 不再重复计算 `dispatch_phase/claim_age_ms/prompt_age_ms` 与 `dispatch_health`，只补 D1 的 `pending_review/collected` 与在线态。
- 控制台 `admin/index.html`：
  - `fetchTaskPages()` 按 200/页最多 10 页拉取（去重、保留 `total/dispatch_health`），单项目不再一次请求整库；默认项目页 `?limit=200`。
  - 任务状态栏新增派单健康度：`派单 N（未投 x / 未开工 y / 在跑 z，最久 Nm）`；分页未拉全时显示 `已载 a/b`。
  - `dispatch_phase` 仍来自任务对象，`claim_age_ms/prompt_age_ms` 由服务端下发。

## 2. ops-watch 巡检

- `watch.sh` 新增 `api_tasks_paged()`：按 `limit=500&offset=` 翻页合并 `.tasks`，保留最后一页的 `total/counts/dispatch_health`；旧服务端（忽略 limit、无 `has_more`）第一轮即结束，向后兼容。
- 成功判据从 `has("tasks")` 改为 `has("tasks") and has("limit")`，避免接口失败时把空数组当成功。
- 新增告警：
  - `claimed_no_prompt > 0` → crit（领了单却从未投递提示词，节点空占租约）；
  - `not_started > 0` → warn（提示词已投、但心跳没显示开工，即“报一声就停”）；
  - `claimed > 1h` → warn（附最久 claim 时长，用于识别假忙/租约僵尸）。
- 报告新增「在跑的 claimed 明细」（task/owner/claimed 分钟/phase/lease），队列段显示派单健康度。

## 3. deploy-worker CI 长期红灯

- 现场：每次 push 都在 `Require deployment secrets` 失败（`缺少 secrets.CLOUDFLARE_API_TOKEN`），失败 run `47117294027`、`47116450941`；真正的版本一致性校验从未执行；线上部署一直靠手动 `scripts/deploy.sh`。
- 修复（`.github/workflows/deploy-worker.yml`）：
  - 凭据检查改为不失败，输出 `ready`，并写 `::warning::` 注释；
  - `Version consistency` 始终执行；
  - `Deploy and verify` 仅在 `ready=true` 时执行；
  - 末尾 `Deployment summary` 写 job summary，标明凭据与版本校验结果。
- 效果：无凭据时工作流为绿色 + warning，不再用红灯掩盖版本一致性等真实问题；补齐 secrets 后无需改工作流即自动部署。

## 4. 版本

- `VERSION.build` 与 `worker/src/worker.ts` 的 `BUILD_TAG` 同步 bump 到 `perf-hardened-20261213`（`sdk_version` 保持 0.7.1，客户端无改动）。`scripts/ci/check-version.sh` 通过。

## 5. 验证

- `scripts/ci/check-version.sh`：通过。
- `wrangler@4 deploy --dry-run`：成功，Total Upload 961.59 KiB / gzip 231.94 KiB（0147 为 955.45 / 229.90）。
- `task-list.ts` 逻辑测试（Node 22 直跑 TS）：703 条任务下分页 200/页、`has_more/next_offset` 正确；默认无 `body`、`body_preview` 200 字；`full=1` 保留正文；`dispatch_health` 的未投/未开工/在跑三态与最久时长正确；`started` 只由心跳 `surface.active_task_id` 命中时为 true。
- 控制台 `fetchTaskPages` 单测：3 条任务按 2/页分 2 次拉完，`partial=false`；旧服务端一次返回也能兼容。
- `admin/index.html` 内联脚本 `node --check` 通过；`watch.sh` `bash -n` 通过；workflow YAML 解析通过。

## 6. 未做 / 后续

- 未自动回收「claimed 但未投递提示词」的任务（涉及派单语义，建议 0149 单独做：超时 `CLAIM_PROMPT_TIMEOUT` 自动 release 回队列并记 `prompt_never_delivered`）。
- 未给控制台接服务端 `q` 搜索（当前仍在前端过滤已加载行；2000 条内够用）。
