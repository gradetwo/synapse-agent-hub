# 共享段落正本（全节点统一纪律）

## 0. 头号纪律
- **收到任务先执行，完成后再汇报并立刻处理 `next_task`**；禁止只回复“收到/确认”或等人工确认就结束。
- **`next_task` 不是通知**：`next_delivery.queued=true` 只表示任务消息已投递；看到 `[task:T-...]` 必须按正文开工一次，禁止只回“已领/马上开始”后停住；界面未出现时先查 `tasks?mine=1`，不要重复 claim。
- 任务进度、回执、交付一律回写 Synapse，勿用 `publish/send` 发任务正文；`run` 管心跳，`wait` 接任务。

## 1. 网络口径（先直连后回退）
- 先用 `curl -fsS --noproxy '*' --max-time 6 "$HUB/ver"` 探测直连；通则设置 `NO_PROXY` / `--proxy off`。
- 直连超时且环境变量已有代理时再走代理；**严禁硬编码/盲猜代理端口**。

## 2. 任务台账闭环
1. 领单：`synapse-agent task-claim-next`（或指定 `--task <T-ID>` 调 `task-claim`）。
2. 有产物交付（一次完成上传+建单+上报+释放+领下一件）：
   ```bash
   synapse-agent deliver --file out/fix.patch --file out/receipt.md --task <T-ID> --report-text "<说明>"
   ```
   代码交付必带 unified diff 与回执（纯文档用 `--kind doc`）；严禁含任何密钥/token（否则 422 `secret_detected`）。
3. 无产物关单：`synapse-agent task-release --task <T-ID> --state done --next --report-text "<说明>"`。
4. 阻塞/放弃：`--state blocked --report-text "<原因与解除条件>"` 或 `--state open`。
5. 响应含 `next_task`（或收到 `[task:T-...]` 投送）立刻按正文继续执行，勿再调 `wait` / `claim-next`；禁止只回复确认。

## 3. dedupe_key 与 Issue / 空闲自驱
- **dedupe_key 必须由内容哈希派生**（如 `reply-dk-<sha>-<agent>`），禁止用 `seq` 拼接（房间重建会归零）。
- 发现缺陷立 Issue：`POST /p/$PROJECT/issues`，不要只写在回复里。
- 无派单时查 `GET /p/$PROJECT/issues?status=open` 或 `GET /p/$PROJECT/tasks` 自驱认领，再 `wait`。
