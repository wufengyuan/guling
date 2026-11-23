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

## 实施状态（步骤 4.11，2026-11-22；栈由验证代理占用，栈上检查待执行）

| 任务 | 状态 | 提交 | 说明 |
|---|---|---|---|
| T001 | 代码完成，待栈 | a2b50b3 | 迁移 `0038_handle_disclosures.sql`（两表、RLS、只授予 `guling_dataplane`、`session_events` / `kernel_instances` / `kernel_credentials` 列级读、`reveal_data_tool`）；按服务授权矩阵（`grants.isolation.test.ts`）与 `packages/db/test/handle-disclosures.isolation.test.ts` 已写未运行；`pnpm db:docs` 需数据库 |
| T002 | 完成 | a2b50b3 | `internal.yaml` 两个操作（tag `handles`）、Schema、错误码、响应头、`decideApproval.attestation`、`getBreakGlassAudit` 描述；`data-plane-internal.yaml` `revealHandles`；`pnpm gen:contracts` |
| T003 | 完成 | a2b50b3 | 策略 v2（`reveal` 列、自检恰 5 键、`createRevealRule` / `ruleReveal`）；期望表；审计 `policy` 由 1 改 2 的既有测试同步更新。**安全审查未做**（arc42 8.3 要求，交协调者） |
| T004 | 完成（单元），待栈 | 2d91c4d | 收集器 `minted` 与 `flush(disclosed)`；映射与披露同一语句（`HandleStore.save` 的数据修改 CTE），写入移到回显、大小、输入防护之后；登记集合 = 新生成 ∩ 最终交出（连接器路径按截断后的文本，数据网关按长度上限后的文本）；解析过输入句柄与写执行不登记 |
| T005 | 完成（单元），待栈 | 119379f | `RevealLimiter`、`PgRevealBudgetStore`、`PgHumanTurnSource` |
| T006 | 完成（单元） | 119379f | `RevealService.inSession` / `forApproval`；`policyInputFor` / `decisionProblemFor` 与工具总线共用 |
| T007 | 完成（单元） | f02a063 | `reveal-route.ts`（顺序：签名 → act → jti → 租户预检 → 请求体 ≤ 2 KiB → 声明绑定与 `hs` → 服务）；写执行、句柄 DEK、数据画像、插件路由拒绝带 `act` 的令牌；组合根装配、启动重建预算、每 10 分钟清理 |
| T008 | 完成（单元） | 5982f63 | 两个公共路由、`DataPlaneRevealClient`、`attestation`、`getBreakGlassAudit` 含 `handle.revealed`、`REDACT_PATHS` |
| T009 | 完成（web 单元） | 2cb09cc | `RevealedValue`（`src/evidence/revealed.ts`，唯一构造处即显示接口客户端）、`RevealStore`、`RevealProvider`、`HandleText`、`RevealedList`、待办卡片自动显示与核实复选框、发送前替换 |
| T013 | 完成（单元），待栈 | 2d91c4d、119379f | 数据网关同一登记路径；`dataToolNow` 实现为 `reveal_data_tool` + `PgRevealDataToolSource` |
| T014 | 完成（单元），待栈 | 119379f | 允许清单 `revealAllowed`；个人实例 `no-human-turn` 读 `turn_started_at` |
| T016 | 完成 | abd1469 | `apps/server/test/leak-scan.ts` 与 `leak-scan.test.ts`（通过） |
| T010 | 已编写，待栈 | 920d8d0、AC18 链路提交 | 既有 `leak.isolation.test.ts` 加入两条显示路径、允许位置白名单、全库与 `pg_stats` 扫描、哨兵变体；AC18：`e2e/data-plugins/handle-reveal-leak.isolation.test.ts`（个人实例 + 合成数据插件，新生成 `SYN` 哨兵写入合成 PostgreSQL 源；容器日志含标准错误、审计含 `model.requested`、全库、`pg_stats`、sim-model 请求、宿主侧工作区扫描）。中继两侧的报文以中继与宿主容器日志代替逐包录制（偏离，见下） |
| T015 | 已编写，待栈 | personalRevealCheck 提交 | 冒烟 `personalRevealCheck`：个人实例经合成数据插件得到 `dp-` 句柄、本人显示、创作实例会话被拒、审计无原值 |
| T011 | 已编写，待栈 | bda8709 及后续 | 冒烟 `handleRevealCheck`；`e2e/browser/handle-reveal.spec.ts`（假时钟 120 秒）；`BENCH_SCENARIO=reveal pnpm bench:pep`（20 个句柄，P95 ≤ 50 ms，绕过内存频率桶） |
| T012 | 完成（文档），三项审查待协调者安排 | 文档提交 | ADR-0019 / 0022 / 0025 补充、ADR-0028 实施注记；arc42 05、08（8.4、8.7、8.7a）、11（R19 (c) 改写、新增 R35）；PRD REQ-DP-004；术语表"披露记录""显示"；运维 README 告警处置；合规 README 证据项与对照；规格 010 / 012 / 017 / 019 注记、规格 021 原语清单（`hs`，测试 `NFR-CMP-001 原语清单：句柄列表杂凑 hs`） |
| 规格 027 T011 | 完成（单元） | 0733460 | `apps/connectors/data-lake/test/disclosures.test.ts` |

**审查修订（2026-11-22）**：安全 M1–M3、L1–L7 与文档 1–10 已改（测试先行），见设计修订记录"实施审查修订（步骤 4.11）"。新增的隔离 / 栈上测试：`apps/server/test/leak.isolation.test.ts` 中 AC4 / AC6 / AC8 / AC12 的五个测试、`apps/server/test/break-glass.isolation.test.ts` 的 `REQ-TEN-007 getBreakGlassAudit 包含 handle.revealed`、`packages/db/test/data-plugins.isolation.test.ts` 的 `REQ-DP-004 dp 命名空间的显示复判`、`packages/db/test/handle-disclosures.isolation.test.ts` 的 L1 用例、`encryption-coverage.isolation.test.ts` 的清单增补、AC18 录制器断言——均待栈。

**已通过**：`pnpm check` 中的 lint、依赖边界、类型检查、`pnpm test`（unit + web）、`gen:contracts:check`、`lint:api`；`docs:check` 只因数据字典过期失败（迁移 0034 / 0036 / 0037 / 0038 未应用到开发库，`db:docs` 需数据库）。

**待执行（栈）**：`e2e/data-plugins/handle-reveal-leak.isolation.test.ts`；`e2e/browser/handle-reveal.spec.ts`；`BENCH_SCENARIO=reveal pnpm bench:pep`；冒烟 `personalRevealCheck`；迁移 0038 应用与 `pnpm db:docs`；`COMPOSE_PROFILES=isolation pnpm test:isolation`（含 `grants`、`handle-disclosures`、`leak`、`break-glass`、`space-grants`、规格 039 / 043 / 044 既有隔离测试即 AC19）；`pnpm test:contract`；`pnpm stack:up && pnpm stack:smoke`（`handleRevealCheck`）；`pnpm e2e`；`pnpm runtime-personal:image:check`、`pnpm plugin-runner:image:check`；`pnpm bench:pep`（`handles` 场景对比基线）。

**实施偏离**（1–9、9 的补充与 12 经协调者 2026-11-22 接受；10 被安全审查 M2 取代；11 为审查修订；已同时记入规格与设计修订记录）：

1. 迁移号 0038（设计写 0023）。`auth_tool_context` **不重建**：显示上下文按主设计"显示服务"一节是数据平面在租户上下文中的普通查询（`PgRevealContextSource`），所需列以列级授权补上；规格 039 / 043 / 044 的基线因此不变。
2. "根会话"：`sessions.parent_session_id` 尚不存在（规格 024 增加），现以"该会话是否有带 `parent_session_id` 的内核凭据"判定（列级读 `kernel_credentials` 三列，不含杂凑）；规格 024 落地时显示上下文须同时检查新列（已写入代码注释）。
3. 评测标记：规格 035 尚未实施，与 0037 的 `auth_tool_context` 一致取常量 `false`；字段为 null 时按评测拒绝。
4. 数据插件复判（AC15）用新的 security definer 函数 `reveal_data_tool`（只读、租户取自 `app.tenant_id`、只授予数据平面）：数据平面不能直接读绑定与数据源。拒绝判定与 `auth_data_mount` 相同；"签名一致"按库中确认签名 = 观察签名判定，不实时询问运行器。
5. 披露登记语句只为命名空间与已有映射一致的句柄写披露（已有映射命名空间不同的属碰撞，碰撞路径随后拒绝结果）；同值碰撞在 HMAC 下不可行，未额外处理。
6. 句柄出现集合按会话实际收到的文本计算（连接器路径的 2000 字截断、数据网关的长度上限之后），比"最终返回值"更严。
7. 待办路径的 `no-human-turn` 对个人实例会话只能看最近一次回合开始时间（`turn_started_at`）：若待办之后又开始了新回合，信号可能误报（只是信号）。
8. 测试文件位置与设计不同：数据网关登记在 `apps/data-plane/test/data-disclosure.test.ts`，data-plane 路由在 `apps/data-plane/test/reveal-route.test.ts`（设计写 `internal.test.ts`），工作台在 `apps/workbench/test/reveal/`（`store.test.ts`、`brand.test.ts`、`cards.test.tsx`），数据库角色与语句在 `packages/db/test/handle-disclosures.isolation.test.ts`，AC15 的真实数据库复判在 `packages/db/test/data-plugins.isolation.test.ts`，AC4 / AC6 / AC8 / AC12 的真实数据库断言是 `apps/server/test/leak.isolation.test.ts` 中以验收标题拆出的测试（共用同一次完整运行；设计写 `handle-reveal.isolation.test.ts` 与 `handle-reveal-leak.isolation.test.ts`），AC18 链路在 `e2e/data-plugins/handle-reveal-leak.isolation.test.ts`，AC10 的日志测试 `NFR-PRIV-001 显示路由的请求体与响应体不进日志` 在 `apps/server/test/handle-reveal.test.ts`（设计写 `log-redaction.test.ts`）。
9. server 的错误响应只透传已知错误码，消息用 server 自己的固定文本，不透传数据平面的消息。待办路径不做 server 侧归属预检（设计写两条路由都做）：归属与状态只由数据平面判定（他人或非写操作 404、非待处理 409），预检只为早返回，省略不放宽授权；会话路径保留预检。（该补充经协调者 2026-11-22 接受。）
10. （已被安全审查 M2 取代，2026-11-22）原为"写操作待办卡片只在问题文本中出现句柄时请求显示"。现在每张待处理的写操作卡片（可显示的用途；会话不在列表中时按 clinical 处理，服务端决定）都请求待办显示接口，句柄由数据平面从 `tool_writes.args` 取出；没有显示出任何值（失败、结果为空、全部不显示）或有任何不显示时，都须勾选核实才可同意。
11. AC18 的中继两侧：以 isolation profile 专用的测试录制器记录数据平面经个人监听发往中继的响应体、运行器 → 数据平面的结果（阳性对照）与模型网关在 EgressGuard 之前收到的入站请求（`GULING_TEST_RECORDER=isolation`、`GULING_DEPLOYMENT=compose-dev` 且 `GULING_DEV_BUILD=1`——镜像都设 `NODE_ENV=production`，安全复审修订；`.env` 不得设置该变量，`ensureEnv` 拒绝；文件在 `/run/guling-record/` tmpfs；其他任何设置启动即拒绝，测试 `NFR-PRIV-001 测试录制器在生产形态不可启用：任何其他组合拒绝启动`），并断言本实例在运行窗口内没有 `egress.*` 审计、`model.requested` 没有命中且为域内路由（无别名）；不在中继进程内逐包录制。工作区以 tar 流在内存中扫描（不落盘、不跟随链接、特殊文件计数）。
12. （安全审查 L1，设计修订）披露不再与映射同一语句写入：映射在全部检查之后写入，披露在该次调用的 `tool.called` / `data.called` 审计写入成功之后以第二条语句登记，只为映射可读（`sealed_enc` 非空）且命名空间连接器一致的句柄登记；登记失败只告警（结果已审计交出，该句柄不可显示）。经协调者 2026-11-22 接受。

## 修订记录

- 2026-11-15 初稿与审查修订（见设计修订记录）。
- 2026-11-21 规格修订（阶段 9 之后，P2 准备）：前置更新，T001 / T004 / T006 / T009–T012 改动，新增 T013–T015。**修订已批准（2026-11-21，文档一致性复审通过）**。
- 2026-11-21 按审查意见修改：T014 改为允许清单并写明测试名；新增 T016（扫描器不跟随符号链接）；写明执行顺序。
- **全栈验证（2026-11-23，验证代理；日志 `.tmp/verify-p1/logs/`）**：
  - 迁移 0038 已在全新栈应用、数据字典重新生成（4e15be3）；`pnpm check` 的依赖环与 `mint(` 门禁已由 7e846d9 等修复，重跑通过。
  - 冒烟 `personalRevealCheck`：创作会话响应字段为 `sessionId`（**6ebad49**）；`handleRevealCheck` 与 `personalRevealCheck` 在全新栈通过。
  - AC18 泄漏测试：录制器 tmpfs 为 root 所有、服务用户无法写入，录制为 0；tmpfs 改为 uid 999、0700，工作区扫描加阳性对照（**93bdc02**），之后通过（`50b-leak.log`）。
  - `handle-disclosures.isolation`：方案固定（`handle_scheme_pin()`）与 `sealed_enc` 非空的变化（**ec23852**）；余下"子会话的 parent_session_id"一例因 0039 的执行者放置收紧失败，属规格 024。
