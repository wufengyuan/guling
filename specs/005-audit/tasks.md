---
spec: 005-audit
---

# 任务

- [x] T001 迁移 0006_audit（表、链触发器、只追加触发器、tenants id 授权）与 db:docs；隔离测试：序号与哈希由数据库分配、只追加、跨租户、并发、篡改定位（REQ-AUD-001、NFR-SEC-005；验证：pnpm test:isolation）
- [x] T002 core `audit.ts`：哈希输入 v1、已知答案向量、`verifyAuditChain`、`auditOrAlert`、`Transactor`（验证：pnpm test）
- [x] T003 db 环境事务（`Database.inTenant`、保存点加入、跨租户拒绝、嵌套报错、提交前清空队列）与隔离测试；`PgAuditSink`、`PgAuditReader`、`pnpm audit:verify`
- [x] T004 服务改造：Tenancy、Instruction、Approval、Session（创建、关闭、中断、权限拒绝、实例重启移入 core）；单测
- [x] T005 server 组合根（数据库审计 + 环境事务）、OpenAPI 503；隔离测试：各 AC4 路径审计失败回滚、AC5 路径生效并告警、链完整
- [x] T006 冒烟：容器内 `audit:verify`（验证：pnpm stack:up && pnpm stack:smoke）
- [x] T007 审查；路线图、进展日志；pnpm check
