---
spec: 008-e2e
---

# 任务

- [x] T001 `@playwright/test@1.65.0` 加入 `@guling/e2e`；根脚本 `e2e:install`、`e2e`（同一 `PLAYWRIGHT_BROWSERS_PATH`）；`e2e/browser/tsconfig.json`（DOM）与 typecheck；配置（路径以仓库根为基准、超时、输出目录）
- [x] T002 global-setup：探测 edge、bootstrap CLI 子进程建租户、经 `/api` 建租户管理员 / 医生 / 审计员与空间、写 `.data/e2e-fixture.json`；夹具：登录、CSP 违规计数
- [x] T003 `skeleton.spec.ts`：AC2 主链路（含 CSP 头断言）、AC3 审计链路
- [x] T004 `console.spec.ts`：AC4 管理链路
- [x] T005 `tabs.spec.ts`：AC5 多标签一致
- [x] T006 `.github/workflows/e2e.yml`（仅手动触发、不上传制品）；文档同步（CLAUDE.md 命令、arc42 05、规格 006 遗留项、PRD-channel 注记、路线图、进展日志）
- [x] T007 全量验证：check、isolation、contract、smoke、e2e；2.12 完成后打本地附注 tag `v0.2.0-skeleton`
