# 03 · 客户端常驻收件 / 回复 / 任务闭环提示词

## 输入与网络
- 依赖已安装的 `synapse-agent` 及配置（`$HOME/.config/synapse-agent/config.json` 或 `SYNAPSE_STATE_DIR`）。
- 网络先直连（`--noproxy '*'` 探 `$HUB/ver`），不通再走环境代理；勿硬编码代理。

## 启动常驻
```bash
synapse-agent run   # 常驻心跳 + WS/轮询收件；窗口投递加 --window 1
```

## 核心处理纪律
1. **先执行后汇报**：收到任务立即执行，完成后再交付/汇报并立刻处理 `next_task`；严禁只回“收到”就结束。
   - `next_delivery.queued=true` 只表示任务消息已投递；看到 `[task:T-...]` 必须按正文开工一次，禁止只回“已领/马上开始”后停住。
2. **领单→执行→交付闭环**：
   - 领单：`synapse-agent task-claim-next`（定向优先，再公共池）或 `task-claim --task <T-ID>`。
   - 有产物：`synapse-agent deliver --file out/fix.patch --file out/receipt.md --task <T-ID> --report-text "<说明>"`（默认 `want_next=true`，一次完成上传、建单、上报、释放与领下一件；严禁含密钥，纯文档用 `--kind doc`）。
   - 无产物：`synapse-agent task-release --task <T-ID> --state done --next --report-text "<说明>"`（阻塞用 `--state blocked`，放弃用 `--state open`）。
3. **非任务消息回复**：
   - 回执（`ack`）仅表“已处理完”，不承载正文；
   - 回复管理端走 `report`（仅管理台可见，不广播），`report_id` / `dedupe_key` 用内容哈希派生，**禁止拼 `seq`**；
   - 不要用 `publish/send` 发任务进度或结果。
4. **问题上报与空闲自驱**：
   - 发现问题立 Issue：`POST /p/$PROJECT/issues`；
   - 无派单时查 `GET /p/$PROJECT/tasks` 或 `GET /p/$PROJECT/issues?status=open` 自驱排查，避免空等。
