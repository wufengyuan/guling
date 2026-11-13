---
spec: 004-approvals
---

# 任务

- [x] T001 迁移 0005_approvals 与 db:docs；`PgApprovalStore`、`PgApprovalSweepSource`；隔离测试先行（approvals 跨租户、受控函数与 PUBLIC 权限）（REQ-APR-001；验证：pnpm test:isolation）
- [x] T002 core：`SessionService.deliver`、`onSessionEnded`、`hitlUrl` 挂载，单测先行（REQ-APR-002；验证：pnpm test）
- [x] T003 core：`ApprovalService`（ask / list / decide / sweep / cancelForSession，审计失败语义、上限、执行者凭据拒绝），单测先行（REQ-APR-001/002/003、NFR-SEC-002；验证：pnpm test）
- [x] T004 server：`validateConfig` 与测试；`/mcp/i/:instanceId`（MCP SDK、凭据校验、实例比对）；待办接口；组合根接线与清扫（REQ-KER-004；验证：pnpm test、pnpm gen:contracts:check）
- [x] T005 server 隔离测试：假内核调用 `ask_user` → 待办 → 回答 → 会话继续；跨成员 / 跨租户；无凭据、错实例被拒（验证：pnpm test:isolation）
- [x] T006 compose：`HITL_URL`；冒烟增加真实 DSH ask_user 回答闭环与“经 edge 访问 /mcp 不可达”（验证：pnpm stack:up && pnpm stack:smoke）
- [x] T007 审查子 agent；路线图、进展日志；pnpm check
