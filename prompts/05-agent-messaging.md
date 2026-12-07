# 05 · Agent 消息回复说明（ack / report / publish / issue）

## 动作区分
- **ack**：仅表示“消息已处理完”（`done`/`blocked`/`refused`），不承载正文。
- **report**：定向汇报给管理台（不广播给其他节点），适合进度与非任务回复；任务交付/关单优先直接带 `--report-text`。
- **publish**：发项目/定向消息（严禁用 `publish/send` 发任务进度或结果）；定向给管理端必须带 `to="admin"`。
- **issue**：发现代码/环境缺陷直接 `POST /p/$PROJECT/issues`，不要只写在聊天回复里。

## dedupe_key 铁律
所有 `report_id` / `dedupe_key` **必须由原消息 `dedupe_key` 或内容哈希派生**（如 `reply-dk-<hash>-<agent>`），**禁止用 `seq` 拼接**（房间重建后 `seq` 归零重用）。

## Python SDK 样例
```python
c.report(state="working", text="已完成自测", report_id=f"rep-{dk_hash}-{c.agent_id}")
c.ack(seq=msg["seq"], status="done")
```

## curl 样例（仅 Rust 二进制环境）
```bash
# 回执
curl -fsS -X POST "$HUB/p/$PROJECT/ack" -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" -d "{\"seq\":$SEQ,\"status\":\"done\"}"
# 汇报给管理台
curl -fsS -X POST "$HUB/p/$PROJECT/report" -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"state\":\"done\",\"text\":\"已处理\",\"dedupe_key\":\"reply-dk-$DK_HASH-$AGENT_ID\"}"
```
