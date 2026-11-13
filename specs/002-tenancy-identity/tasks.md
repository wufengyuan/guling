---
spec: 002-tenancy-identity
---

# 任务

- [ ] T001 迁移 0001_tenancy.sql（6 表、RLS、列权限、3 个 security definer 函数、每列注释）与迁移工具（packages/db；REQ-TEN-001；验证：pnpm test:isolation）
- [ ] T002 docs-gate：迁移列注释检查、数据字典哈希检查；`pnpm db:docs`（tbls）；Spectral 接入（AC3、AC10；验证：pnpm docs:check）
- [ ] T003 RLS 与函数、列权限隔离测试先行（packages/db/test/rls.isolation.test.ts；AC1、AC2、AC4）
- [ ] T004 packages/crypto：随机令牌、哈希、scrypt、EdDSA 服务令牌，单测先行（AC8）
- [ ] T005 packages/core：authz、identity、web-sessions、credentials、admin，单测先行（AC4、AC5、AC7、AC9）
- [ ] T006 OpenAPI internal.yaml + `pnpm gen:contracts`（openapi-typescript）（AC10）
- [ ] T007 apps/server：按 operationId 注册路由、错误结构、日志脱敏、Cookie、限流、bootstrap 命令；单测与隔离测试先行（AC5b、AC6、AC7b、AC10）
- [ ] T008 compose 加入 server，edge 代理 /api；冒烟增加登录（验证：pnpm stack:up && pnpm stack:smoke）
- [ ] T009 审查子 agent（安全、文档一致性）；路线图与进展日志；pnpm check
