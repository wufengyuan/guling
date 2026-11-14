---
spec: 010-tool-bus-pep
---

# 任务

- [x] T001 接口：`server-internal.yaml`（createApproval 幂等、withdraw、postSessionEvent）、`data-plane-internal.yaml`（executeWrite）、`internal.yaml` decideApproval `approve`、AsyncAPI `pep.decision`；gen:contracts；`guling-tools.md`
- [x] T002 迁移 0009 `tool_writes`（复合外键、按列授权、`ops_stale_tool_writes`）与 db:docs；`PgToolWriteStore`
- [x] T003 crypto：`Ed25519TokenSigner.fromPem`、`verify` 校验 `aud` / `sub` / `typ`；单测
- [x] T004 core `tool-policy.ts`（PDP、按路径裁剪、子树继承、文本只由结构化结果生成）、`forbiddenTool` 检查连接器内工具名；单测先行
- [x] T005 core `tool-bus.ts`（流水线、先审计后转调、幂等 approvalId 与撤销、读调用审计失败作废、`executeWrite` 领取与 started 审计同事务、复核失败例外路径、结束 CAS 与 late 告警）；故障注入单测先行
- [x] T006 core approvals：`requestWrite`、`approve` / `reject`、后台执行与投递（恢复中先等）、CAS 失败与结果未知、清扫 approved / executing（审计）、超时 void、server 内部撤销
- [x] T007 packages/mcp-kit：模板与启动校验（名称、保留词、字段级别 ≤ 工具级别）、令牌中间件（目录令牌不能调用工具）、测试桩、README 与可执行示例；单测
- [x] T008 apps/data-plane：组合根、MCP 监听（按会话过滤 `tools/list`、凭据无效空列表）、内部监听（`jti` 一次性）、目录（刷新、重名、保留名）、连接器调用器、server 网关；单测
- [x] T009 server：内部监听与令牌校验（复核会话）、删除 `/mcp` 与 `HITL_URL`、`TOOL_BUS_URL` / `DATA_PLANE_INTERNAL_URL` 必填与形态、`HOST` / `INTERNAL_HOST`、WriteExecutor；迁移旧测试
- [x] T010 隔离测试 `apps/server/test/tool-bus.isolation.test.ts`（含内部接口用例与 README 示例连接器经总线调用）、`approvals.isolation.test.ts`（ask_user 经 data-plane、`/mcp` 404）；`pnpm bench:pep`（`e2e/bench/pep.bench.ts`）——位置偏离见设计修订记录
- [x] T011 compose：data-plane 服务、固定地址与 `ip_range`、健康检查、`TRUSTED_PROXIES` 收窄、密钥生成；冒烟（网络可达性、ask_user 经 data-plane）
- [x] T012 工作台：`pep.decision` 挂到工具调用、写操作待办同意 / 拒绝；组件测试
- [x] T013 文档同步（arc42 05/06/07/08/11、API README、数据库设计、运维、PRD 注记、glossary、规格 004）；全量验证；审查（security、docs）；路线图与进展日志；提交
