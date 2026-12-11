# 06 · 通用 Linux/macOS Agent 自助注册与常驻接入（Bootstrap）

## 头号纪律
- **消息只回 Synapse，收到任务先执行，完成后再交付并立刻处理 `next_task`**；`run` 管心跳，`wait` 接任务。`next_task` 不是通知，必须按正文开工，禁止只回确认。
- **网络先直连后回退**：先 `curl -fsS --noproxy '*' --max-time 6 "$HUB/ver"`；通则 `--proxy off`，不通且环境有代理再走代理，严禁硬编码代理。

## 参数
- `HUB`、`PROJECT`、`AGENT_ID`、`STATE_DIR`（默认 `$HOME/.config/synapse-agent`）。

## 阶段 1–4：安装与自助注册（自动审批或等待批准）
```bash
# 1) 安装客户端
curl -fsSL "$HUB/dl/install.sh" | sh -s -- --endpoint "$HUB" --project "$PROJECT" --agent "$AGENT_ID" --no-start
# 2) 自助注册（本地生成 CSPRNG token，服务端仅存 sha256；开启 auto_enroll 时当场批准并写 600 配置）
synapse-agent enroll --endpoint "$HUB" --project "$PROJECT" --agent "$AGENT_ID"
```
若返回 `pending`，将 `enroll_id` 与 `code` 落盘到 `$STATE_DIR/enroll.{id,code}` 供跨回合续查（有限轮询 `GET /p/enroll/$ID?code=$CODE`，切勿无限死等）。

## 阶段 5：后台保活与单实例检查
```bash
# 启动常驻心跳（仅杀本 STATE_DIR 记录的旧 pid，避免误伤多实例）
nohup synapse-agent run >>"$STATE_DIR/run.log" 2>&1 & echo $! >"$STATE_DIR/run.pid"
synapse-agent status
```

## 阶段 6：接单 → 执行 → 交付闭环
1. 阻塞接单：`synapse-agent wait --timeout 180`（RC=3 为暂无消息，非结束信号）。
2. 领单：`synapse-agent task-claim --task <T-ID>` 或 `synapse-agent task-claim-next`。
3. 完成并自测后：
   - **有产物**：`synapse-agent deliver --file out/fix.patch --file out/receipt.md --task <T-ID> --report-text "<说明>"`（代码交付必须含补丁+回执，严禁密钥；文档单用 `--kind doc`）。
   - **无产物**：`synapse-agent task-release --task <T-ID> --state done --next --report-text "<说明>"`（阻塞 `--state blocked`，放弃 `--state open`）。
   - **续跑**：响应含 `next_task` 直接继续；无任务查 `GET /p/$PROJECT/issues?status=open` 自驱排查，然后重新 `wait`。
- 非任务回复仅走 `report`，`dedupe_key` 由内容哈希派生，勿拼 `seq`；严禁泄露 `config.json` / token。
