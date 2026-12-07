# 02 · 管理节点签发 / 迁移 Token 提示词

## 输入
- `HUB`、`ADMIN_TOKEN`、`AGENT_ID`、`PROJECT`（目标项目）、`SRC_PROJECT`（迁移时源项目）、`SCOPES`（默认普通 agent 全套权限，只读用 `observer`）。

## 签发新 Token（同一项目）
```bash
curl -fsS -X POST "$HUB/admin/p/$PROJECT/tokens" \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d "{\"agent_id\":\"$AGENT_ID\",\"role\":\"agent\"}"
```

## 加入或迁移项目
- **加入**（保留源项目）：直接对目标 `$PROJECT` 签发新 token。
- **迁移**（吊销源项目）：先对目标 `$PROJECT` 签发，再吊销源项目：
  ```bash
  curl -fsS -X POST "$HUB/admin/p/$SRC_PROJECT/agents/$AGENT_ID/revoke" \
    -H "Authorization: Bearer $ADMIN_TOKEN"
  ```

## 校验与汇报
- 目标项目新 token 调 `GET /p/$PROJECT/bootstrap` 返回 `200`；迁移时源项目旧 token 返回 `401`。
- 汇报：签发结果、目标项目、校验状态码（**token 仅私发给对应节点，不入日志**）。
