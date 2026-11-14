---
spec: 014-input-guard
---

# 任务

- [x] T001 基准集夹具（`packages/core/test/fixtures/injection/`：攻击 ≥ 60、正常 ≥ 100 含困难负例、留出 ≥ 20，合成）与 `packages/core/test/injection-guard.test.ts` 先行（NFR-SEC-004；验证：`pnpm test`）
- [x] T002 `packages/core/src/injection-guard.ts`（规则、检测视图、整串替换、跨字段、元数据）（REQ-DP-005；验证：`pnpm test`）
- [x] T003 `packages/core/src/tool-bus.ts` 接入（签名、大小上限、审计 `injection`、读 / 写失败路径、默认规则检测）与 `packages/core/test/tool-bus.test.ts`（验证：`pnpm test`）
- [x] T004 `apps/data-plane/src/catalog.ts` 元数据检测与大小上限、`apps/data-plane/test/catalog.test.ts`（验证：`pnpm test`）
- [x] T005 红队夹具 `apps/connectors/synthetic-clinical/test/bus.test.ts`（存储型注入、跨字段拆分）（验证：`pnpm test`）
- [x] T006 文档同步；`pnpm check`、`pnpm test:isolation`、冒烟；安全审查；路线图与进展日志；提交
