---
spec: 013-model-gateway
---

# 任务

- [x] T001 迁移 `0012_model_gateway.sql`（`tenants.egress_allowed`、`auth_model_instance`、`model_usage`）与 `pnpm db:docs`；RLS 隔离测试
- [x] T002 接口：`internal.yaml` 出域开关、新 `model-gateway.yaml`；`pnpm gen:contracts`
- [x] T003 crypto `model-token.ts`；core `egress-guard.ts`（含 128 KiB 耗时）；测试先行
- [x] T004 kernel-port `instanceSecrets`、runtime-launcher 注入、runtime-host 不回显、`RuntimePool` 合并；测试先行；`pnpm test:contract`
- [x] T005 core `model-gateway.ts`（授权、路由、出域判定与审计、计量）；db 仓储；测试先行
- [x] T006 `apps/model-gateway`（HTTP、流式转发、用量）与依赖规则；测试
- [x] T007 server：`MODEL_TOKEN_KEY_FILE`、实例凭据、`profileFor` 用 `modelRoute`、出域开关接口；控制台开关
- [x] T008 compose（网关、网络调整、密钥生成）；冒烟（经网关对话、出域判定、改投、网络）
- [x] T009 文档同步；全量检查；安全审查与内核边界审查；路线图与进展日志；提交
