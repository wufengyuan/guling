---
spec: 011-synthetic-clinical-connector
---

# 任务

- [x] T001 mcp-kit `ToolFailure` 与测试（`packages/mcp-kit/src/connector.ts`、`test/connector.test.ts`、README；REQ-DP-008；验证：`pnpm test`）
- [x] T002 工具总线按工具级别放行 / 屏蔽连接器错误文本（读调用的 `shape` 与 `executeWrite` 两条路径）：先写测试再改（`packages/core/test/tool-bus.test.ts`、`src/tool-bus.ts`；REQ-DP-002；验证：`pnpm test`）
- [x] T003 包骨架与依赖规则 `connectors-boundaries`；data-plane 子路径导出 `./catalog`、`./connectors`（`apps/connectors/synthetic-clinical/package.json`、`.dependency-cruiser.cjs`、`apps/data-plane/package.json`；验证：探针导入被拒、`pnpm lint`）
- [x] T004 测试先行（见设计"验收标准 → 测试"）：`test/data.test.ts`、`test/tools.test.ts`、`test/bus.test.ts`（`ToolBusService` + 真实目录与调用器：判定、可见字段、结果 ≤ 2000 字）（REQ-DP-001/008、REQ-TEN-006；验证：先失败）
- [x] T005 实现 `src/data.ts`、`src/tools.ts`、`src/main.ts`、`README.md`（验证：T004 通过）
- [x] T006 compose：内部网络 `connectors`、`connector-synthetic` 服务（172.30.30.40）、data-plane 接入与 `CONNECTORS`；冒烟新增经总线调用、连接器加固与网络隔离、kernel 网络检查（验证：`pnpm stack:up && pnpm stack:smoke`）
- [x] T007 文档（见设计"需要同步的文档"）：`guling-tools.md`、规格 010 spec AC3 注记与设计修订记录、mcp-kit README、arc42 05 / 07 / 11、ADR-0018 后果加注、compose `TRUSTED_PROXIES` 注释、运维文档、PRD REQ-DP-008 注记
- [x] T008 全量检查（`pnpm check`、`pnpm test:isolation`、冒烟、`pnpm e2e`）；安全审查；路线图与进展日志；提交
