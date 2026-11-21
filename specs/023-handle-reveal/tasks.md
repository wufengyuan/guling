---
status: approved (autonomous, 2026-11-15)
spec: 023-handle-reveal
---

# 任务

前置与顺序（规格"顺序与前置"）：

- 本规格、设计与 ADR-0028 须先批准。
- **只在 4.3b（规格 020）合入后开始实现**（4.3a 是它的前置）：
  - 实现前确认 `pnpm stack:smoke` 的 `envelopeCheck` 通过；
  - 确认 `HandleService` 已使用句柄 DEK 并做 HMAC 核对；
  - 确认 data-plane 能解密 `tool_writes.args`。
- **与 4.3c 无先后约束**：若 4.3c 已合入，T010 另以 `GULING_CRYPTO=sm` 运行。
- **迁移编号**：预计 `0023`（规格 022 为 `0022`）；若已被占用，取下一个空闲编号。

每项任务先写失败的测试，再实现；测试名以需求编号开头（见设计"验收标准 → 测试"）。草稿与原型只放在 `.tmp/`，测试数据只用合成数据。

- [ ] T001 迁移与数据字典。
  - `packages/db/migrations/0023_handle_disclosures.sql`（预计 `0023`，在规格 022 的 `0022` 之后）：
    - `handle_disclosures` 与 `handle_reveal_budget`：表、约束、外键级联、RLS；
    - 只授予 `guling_dataplane`（披露：select、insert、update `last_at`；预算：select、insert、update `counted_at`、delete）；`session_events` 对 data-plane 的列级 select（不含 `payload`）；
    - 逐列标注级别与加密。
  - 运行 `pnpm db:docs`；`docs/05-database/design.md` 记主键例外。
  - REQ-DP-004、NFR-SEC-001。
  - 验证：`packages/db/test/rls.isolation.test.ts`（RLS、`guling_app` 无权限、披露无 delete、data-plane 读不到 `session_events.payload`、外键级联）；`pnpm test:isolation`。
- [ ] T002 接口。
  - 修改 `docs/04-api/openapi/internal.yaml`：两个显示操作、Schema、错误码、响应头、`getBreakGlassAudit` 描述、`decideApproval` 的 `attestation`。
  - 修改 `docs/04-api/openapi/data-plane-internal.yaml`：`POST /internal/v1/handles/reveal` 与令牌说明（含 `hs`）。
  - 运行 `pnpm gen:contracts`，不手改 `packages/contracts/src/generated`。
  - REQ-DP-004、REQ-APR-001。
  - 验证：`pnpm lint:api`、`pnpm gen:contracts:check`。
- [ ] T003 策略版本 2。
  - `packages/core/src/access-policy.ts`：`reveal` 规则、自检、`createRevealRule` / `ruleReveal`；
  - 期望表加列（clinical `identifiers`；qc_audit 与 research `none`），版本号 2。
  - 安全审查（arc42 8.3 要求）。
  - REQ-TEN-005、REQ-DP-002。
  - 验证：`packages/core/test/access-policy.test.ts`。
- [ ] T004 披露登记。
  - `HandleService.collector` 带披露参数（含 `identifyingArgs`）；映射 `flush` 移到回显检测、输入防护与大小检查之后；登记集合 = 新生成 ∩ 最终返回，且解析过任何输入句柄的调用与写执行结果为空；`HandleStore.save` 同一语句写披露，`last_at` 每次更新；`ToolBusService.shape` 传入会话、工具、范围与依据（读调用；写执行传空集合）。
  - REQ-DP-004。
  - 验证：`entity-handles.test.ts`、`tool-bus.test.ts`（含句柄输入查询的关联标识、写结果、被拒结果不登记）、`apps/server/test/tool-bus.isolation.test.ts`；`pnpm bench:pep`（`handles` 场景，与实现前同机基线对比，P50 增加 ≤ 0.5 ms）。
- [ ] T005 限流。
  - `packages/core/src/handle-reveal-limits.ts`：`RevealLimiter`（租户预检桶；频率桶只以核实身份作键、每租户上界不淘汰；去重预算持久化与启动重建；整请求拒绝；`burst` / `probing` / `tenant-volume` / `no-human-turn` 告警）。
  - `packages/db`：`PgRevealBudgetStore`、`PgHumanTurnSource`。
  - REQ-DP-004。
  - 验证：`packages/core/test/handle-reveal-limits.test.ts`、`apps/data-plane/test/reveal-budget.isolation.test.ts`（重启重建、清理）。
- [ ] T006 显示服务。
  - `packages/core/src/handle-reveal.ts`：`RevealService.inSession` / `forApproval`；
  - 端口 `RevealContextSource`、`PendingWriteSource`、`HandleStore.disclosures`、`HandleService.reveal`（与 `resolveArgs` 共用解密与核对）、`RevealBudgetStore`、`HumanTurnSource`；待办路径先查披露再读映射；按原调用 `identifyingArgs` 重判；
  - 与 `ToolBusService` 共用 `PolicyInput` 组装与 PDP 输出校验；
  - 审计 `handle.revealed` / `handle.reveal-denied` / `handle.reveal-limit-hit` / `handle.reveal-anomaly`。
  - REQ-DP-004、REQ-AUD-001、REQ-TEN-006 / 007、NFR-SEC-003。
  - 验证：`packages/core/test/handle-reveal.test.ts`（含故障注入）。
- [ ] T007 data-plane。
  - `internal.ts` 路由、令牌校验（`act`、声明与 `hs` 绑定、一次性）、写执行路由拒绝带 `act` 的令牌；启动重建预算、维护任务清理；
  - `PgRevealContextSource`、`PgPendingWriteSource`；组合根装配。
  - REQ-DP-004、NFR-SEC-002。
  - 验证：`apps/data-plane/test/internal.test.ts`、`apps/data-plane/test/composition.test.ts`（不接受注入的 PDP）。
- [ ] T008 server。
  - 两个公共路由、归属预检、`DataPlaneRevealClient`（计算 `hs`）、`decide` 的 `attestation` 记入 `approval.decided`、状态码白名单、`no-store` / `pragma`、`REDACT_PATHS` 增补、`getBreakGlassAudit` 事件类型。
  - REQ-DP-004、REQ-APR-001、REQ-TEN-007。
  - 验证：`apps/server/test/handle-reveal.test.ts`、`packages/core/test/approvals.test.ts`（核实声明）、`openapi-routes.test.ts`、`log-redaction.test.ts`、`break-glass.isolation.test.ts`、`handle-reveal.isolation.test.ts`。
- [ ] T009 工作台。
  - `RevealStore`、`HandleText`、会话视图的显示按钮、待办卡片的自动显示与核实复选框（同意时带 `attestation`）、发送前替换、i18n 文案。
  - REQ-DP-004、REQ-APR-001。
  - 验证：`apps/workbench/test/RevealStore.test.ts`、`HandleText.test.tsx`、`ApprovalList.test.tsx`、`Conversation.test.tsx`。
- [ ] T010 泄漏测试。
  - 把 `leak.isolation.test.ts` 的录制代理提取为共享测试工具；
  - 新增 `apps/server/test/handle-reveal-leak.isolation.test.ts`（规格 AC12 的允许位置白名单与扫描范围）。
  - NFR-PRIV-001、NFR-SEC-002。
  - 验证：`pnpm test:isolation`。
- [ ] T011 冒烟、端到端与基准。
  - 冒烟 `handleRevealCheck`（`tools/stack`）；`e2e/browser/handle-reveal.spec.ts`；`e2e/bench/pep.bench.ts` 新场景 `reveal`。
  - REQ-DP-004、NFR-PERF-002。
  - 验证：`pnpm stack:up && pnpm stack:smoke`、`pnpm e2e`、`pnpm bench:pep`（结果记入进展日志）。
- [ ] T012 文档同步与完成。
  - 按设计"需要同步的文档"更新 ADR-0019 / 0022 / 0025 补充段（ADR-0025 含受预算限制的解密服务）、PRD REQ-DP-004、术语表、arc42（05、06、08、11 含 R19 (c) 声明与 R35）、规格 010 / 012 / 017 / 019 修订注记、运维与合规文档；
  - 规格 021 原语清单增补：句柄列表杂凑 `hs`，SHA-256 / SM3，经 `CryptoSuite.hash`（测试 `NFR-CMP-001 原语清单：句柄列表杂凑 hs`）。
  - ADR-0028 与本规格改为 accepted / approved；路线图 4.11 状态与进展日志。
  - 运行完成的定义中的全部检查：`pnpm check`、`pnpm test:isolation`、`pnpm stack:up && pnpm stack:smoke`、`pnpm e2e`。

## 规格修订（2026-11-21，阶段 9 之后）

前置更新：4.3a、4.3b 已完成；4.3c 第一部分已合入（`hs` 经 `CryptoSuite.hash`，`sm` 运行随 8.2，删除"T010 另以 `GULING_CRYPTO=sm` 运行"）；4.8 已合入（本步在其后，两者都改数据平面），T011（规格 027）在本步中完成；P1（含 9.6a）已完成。迁移取下一个空号，`auth_tool_context` 以 0028 为基线。`bench:pep` 使用 4.8 T018 修复后的基线。

**执行顺序**：T001–T009 → T013 → T014 → T016 → T010 → T015 → T011 → T012（新增的 T013–T016 在原来的泄漏测试、冒烟与收尾任务 T010–T012 之前完成；T016 先于 T010，因为泄漏测试使用其扫描器）。

改动的既有任务：

- T001：迁移号；`auth_tool_context` 基线为 0028；数据平面对回合列、数据挂载与数据工具相关列的读授权。
- T004：登记路径同时覆盖数据网关（设计"规格修订"第 1 小节）；在 4.3c 合入后的异步收集器上实现。
- T006：显示服务增加实例类别拒绝与 `dataToolNow` 复判（第 2、3 小节）。
- T009：按设计"规格修订"第 4 小节改到规格 042 的组件；`RevealedValue` 品牌类型。
- T010：泄漏测试链路扩展（第 5 小节）。
- T011：完成定义另加 `pnpm runtime-personal:image:check`、`pnpm plugin-runner:image:check`。
- T012：规格 027 T011（`lake:` 句柄的披露断言）在本步完成。

新增任务：

- [ ] T013 数据插件结果的披露与复判（AC15）——测试先行：`handle-reveal.test.ts` 两项、`handle-reveal.isolation.test.ts` 的 `dp` 命名空间项。

  验证：`pnpm test`；`pnpm test:isolation`。
- [ ] T014 实例类别与回合信号（AC16）——测试先行：允许清单（设计"规格修订"第 3 小节）；`NFR-SEC-001 未知实例类别与评测会话拒绝显示`、`NFR-SEC-001 只有个人与生产空间的根会话可以显示`；显示上下文查询增加 `parent_session_id`、`session_kind`、`preset_kind`、`trial` 与评测标记。

  验证：`pnpm test`；`pnpm test:isolation`。
- [ ] T016 宿主侧工作区扫描器（AC18，审查修订）——测试先行：`NFR-PRIV-001 工作区哨兵扫描不跟随符号链接`；扫描器以 `lstat` 遍历、`O_NOFOLLOW` 打开，T010 的泄漏测试使用该扫描器。

  验证：`pnpm test`；`pnpm test:isolation`（`leak`）。
- [ ] T015 冒烟 `handleRevealCheck` 增加个人实例经合成数据插件得到句柄、本人显示、创作实例会话 403。

  验证：`pnpm stack:up && pnpm stack:smoke`；`pnpm e2e`。

## 修订记录

- 2026-11-15 初稿与审查修订（见设计修订记录）。
- 2026-11-21 规格修订（阶段 9 之后，P2 准备）：前置更新，T001 / T004 / T006 / T009–T012 改动，新增 T013–T015。**修订已批准（2026-11-21，文档一致性复审通过）**。
- 2026-11-21 按审查意见修改：T014 改为允许清单并写明测试名；新增 T016（扫描器不跟随符号链接）；写明执行顺序。
