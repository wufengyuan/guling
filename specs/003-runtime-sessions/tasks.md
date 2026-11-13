---
spec: 003-runtime-sessions
---

# 任务

- [ ] T001 kernel-port：可选 `healthCheck` 与能力位；契约用例；假内核与 DSH 方言实现（REQ-SES-002；验证：pnpm test:contract）
- [ ] T002 迁移 0003_sessions 与 db:docs；仓储（实例、会话、事件、指令文本）；隔离测试先行（REQ-SES-004；验证：pnpm test:isolation）
- [ ] T003 core：authz 新动作、InstructionService、WorkspaceService（单测先行）
- [ ] T004 core：RuntimePool（路由键、上限、健康检查、退避重启、draining、启动对账），单测先行（REQ-SES-001/002/003/008、NFR-AVL-002）
- [ ] T005 core：SessionService 与 EventLog（归属、队列、回滚、吊销、到期），单测先行（REQ-SES-004/006/007）
- [ ] T006 internal.yaml 新操作、AsyncAPI、gen:contracts；server 路由与 SSE（REQ-SES-006/007）
- [ ] T007 compose：workspaces 卷、sim-model、server 组合根（DshAdapter、runtime-host 端口）；冒烟增加建会话 → 发消息 → SSE → 关闭（验证：pnpm stack:up && pnpm stack:smoke）
- [ ] T008 审查子 agent；路线图与进展日志；pnpm check
