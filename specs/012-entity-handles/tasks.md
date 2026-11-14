---
spec: 012-entity-handles
---

# 任务

- [ ] T001 迁移 `0011_entity_handles.sql`（`entity_handles`、`handle_key_fingerprints`、`register_handle_key`）与 `pnpm db:docs`；RLS 隔离测试（`packages/db/migrations`、`packages/db/test/rls.isolation.test.ts`；REQ-DP-004；验证：`pnpm test:isolation`）
- [ ] T002 crypto `handles.ts` 与测试先行（确定性、隔离、大小写归一、附加数据、指纹；`packages/crypto`；验证：`pnpm test`）
- [ ] T003 core：`tool-policy`（`identifiers` / `handleParams` 校验、`decide`、`redact`）与 `entity-handles.ts`（收集器、碰撞比对、声明参数解析、回填），测试先行
- [ ] T004 core `tool-bus`：读调用解析与句柄化、非结构化 / 错误结果处理、映射写入失败与碰撞即拒绝并审计、转审批前校验、写执行解析、未配置服务；测试先行
- [ ] T005 db `PgHandleStore`、`PgHandleKeyRegistry`、`localHandleMasterKey`；data-plane 组合（`HANDLE_MASTER_KEY_FILE` 只 `_FILE`、格式、指纹比对）与 `composition.test.ts`；目录收录；mcp-kit `identifiers` / `handleParams` 与 README 连接器契约
- [ ] T006 合成连接器声明标识与句柄参数；`bus.test.ts`（句柄链路、`research` 裁剪、红队：句柄传进回显参数）
- [ ] T007 测试与基准组合使用本地主密钥（`apps/server/test/tool-bus-stack.ts`、`e2e/bench/pep.bench.ts` 与 `BENCH_SCENARIO=handles`）；隔离测试（真实数据库）；`tools/stack` 生成 `HANDLE_MASTER_KEY` 与 secret；compose；冒烟改为句柄链路
- [ ] T008 文档同步（见设计"需要同步的文档"）；ADR-0019 定稿
- [ ] T009 全量检查（`pnpm check`、`pnpm test:isolation`、冒烟、`pnpm bench:pep` 两个场景、`pnpm e2e`）；安全审查；路线图与进展日志；提交
