---
status: approved (autonomous, 2026-11-15)
spec: 024-executor-sessions
---

# 任务

## 前置与顺序

详见规格"顺序与前置"。

- 本规格、设计与 ADR-0029 须先批准。
- **只在 4.3a、4.4、4.11 都合入后开始实现**（4.3b 经 4.11 传递）。开始前确认：
  - 4.3a：按服务的数据库角色与授权矩阵测试、服务令牌已就位；
  - 4.4：`MODEL_BACKENDS_FILE` / `parseModelBackends`、出域判定流水线、`/internal/review` 已就位；
  - 4.11：访问策略为 v2（`reveal`），`handle_disclosures` 与 `auth_tool_context` 的 0023 定义已就位。
- **与 4.3c 无先后约束**：若 4.3c 已合入，T012 另以 `GULING_CRYPTO=sm` 运行。
- **迁移编号**：`0024`；若已被占用，取下一个空闲编号。
- **基线**：开始前在同一台机器上记录 `pnpm bench:pep` 默认场景与 `BENCH_SCENARIO=handles` 场景的基线，写入进展日志（AC20 以此比较）。

## 做法

- 每项任务先写失败的测试，再实现。
- 测试名以需求编号开头，见设计"验收标准 → 测试"。
- 草稿与原型只放在 `.tmp/`，测试数据只用合成数据。

## 任务清单

- [ ] T001 迁移与数据字典。
  - 迁移文件 `packages/db/migrations/0024_executor_sessions.sql`，内容：
    - `sessions.parent_session_id`：外键、检查、索引、触发器 `sessions_child_matches_parent`；
    - `executor_tasks`：含 `ledger_epoch`、`unverifiable_at`；RLS force、索引、列级授权；
    - `kernel_instances.executor_routing`；
    - `guling_dataplane` 的列级 select：`sessions.parent_session_id`、`model_catalog`、`kernel_instances.executor_routing`；
    - `auth_tool_context` 重建：执行者闸门、用途取自父会话、目录行、纪元、实例形态；
    - `ops_executors_to_expire`、`ops_executors_unfinished`；
    - `sessions_to_purge`（只返回根会话）与 `purge_session` 重建；
    - 逐列标注级别与加密。
  - 运行 `pnpm db:docs`；`docs/05-database/design.md` 增加"执行者"一节。
  - 需求：REQ-DP-002、REQ-KER-003、REQ-SES-006。
  - 验证：
    - `packages/db/test/executor.isolation.test.ts`：
      - 闸门：父会话关闭 / 过期 / 成员停用、执行者结束、过截止时间、不可核验时，即查不到上下文；
      - 用途取自父会话；
      - 触发器拒绝深度 2，以及成员 / 空间 / 实例 / 用途不一致；
      - 保留期函数只认根会话、级联删除子会话；
    - `packages/db/test/rls.isolation.test.ts`：RLS；`guling_dataplane` 只能更新三列；授权矩阵；
    - `pnpm test:isolation`。
- [ ] T002 接口与工具文档。
  - YAML 与接口文档：
    - `docs/04-api/openapi/server-internal.yaml`：`createExecutor`、`postSessionEvent` 描述；
    - `docs/04-api/openapi/data-plane-internal.yaml`：`sealExecutorResult`、`dropExecutorLedger`、令牌 claim；
    - `docs/04-api/openapi/internal.yaml`：`executorStatus`、错误码、子会话不可寻址；
    - `docs/04-api/asyncapi/session-events.yaml`：三个事件、`executorId`、`origin: executor`、`mode`；
    - `docs/04-api/openapi/model-gateway.yaml`：`l3-marker`。
  - 工具文档：
    - `docs/04-api/mcp/guling-tools.md`：`delegate_executor` 一节；连接器工具一节补执行者规则、中和与标记；
    - `docs/04-api/README.md`：`server-internal.yaml`、`data-plane-internal.yaml` 两行。
  - 运行 `pnpm gen:contracts`。
  - 需求：REQ-KER-003、REQ-DP-002、REQ-SES-006。
  - 验证：`pnpm lint:api`、`pnpm gen:contracts:check`。
- [ ] T003 内核能力与契约。
  - `packages/kernel-port/src/capabilities.ts`：`executorModelRouting`；`REQUIRED_CAPABILITIES` 删除 `perSessionModel`；注释。
  - `packages/kernel-contract/src/suite.ts`：契约用例 1–5（设计"内核能力"）；假内核工厂增加 `perSessionModel: false` 变体。
  - 需求：REQ-KER-003。
  - 验证：
    - `packages/kernel-port/test/kernel-port.test.ts`；
    - `pnpm test:contract`：假内核、本机 DSH、经 runtime-host；
    - 结果（含长上下文触发点）写入 `kernel-surface.md`；
    - `kernel-boundary-reviewer`。
- [ ] T004 访问策略 v3 与 PDP。
  - `packages/core/src/access-policy.ts`：`executorMaxLevel`、`domainMaxLevel`、`l3FreeTextToEgressParent`、自检、版本 3。
  - `packages/core/src/tool-policy.ts`：`executor` 输入结构与执行者规则（工具子集、交出 L3 后的域外连接器、授权成员封顶）。
  - 规格 023 `RevealService` 的调用方改传 `executor: null`。
  - 需求：REQ-DP-002、REQ-TEN-005、REQ-TEN-006。
  - 验证：
    - `packages/core/test/access-policy.test.ts`：v3 期望表，规格 017 / 023 的格子不变；
    - `packages/core/test/tool-policy.test.ts`；
    - 安全审查。
- [ ] T005 域内判定与连接器声明。
  - `packages/core/src/model-domain.ts`：`classifyModelDomain`、`routeInDomain`；server 的"可能出域"改用前者。
  - data-plane 组合根读取 `MODEL_BACKENDS_FILE`（compose 挂载）。
  - `CONNECTORS` 的 `domain`：缺省 `external`，非法值拒绝启动。
  - 需求：REQ-DP-002、REQ-MOD-002。
  - 验证：
    - `packages/core/test/model-domain.test.ts`；
    - `apps/server/test/console-models.test.ts`：行为不变；
    - `apps/data-plane/test/catalog.test.ts`：`domain` 的解析与缺省。
- [ ] T006 PEP：执行者上下文、校验、中和、L3 标记、台账、纪元与参数核对。
  - `packages/core/src/tool-bus.ts`：
    - `ToolContext.executor`；纪元检查与 `markUnverifiable`；
    - `decisionProblem`；
    - 所有会话的 `⟦` `⟧` 中和；
    - `shape` 的标记与可交回值；
    - 取数上限；参数核对；
    - `visibleTools` 隐藏 `delegate_executor`；
    - `delegate`：中和、输入防护与复核、经 server。
  - `packages/core/src/executor-ledger.ts`：每执行者与全局上限。
  - `ExecutorLedgerStore.markServed`：与 `tool.called` 同事务，复核 `running` 与纪元。
  - data-plane 目录增加 `delegate_executor` 内置条目。
  - 需求：REQ-DP-002、REQ-DP-004、NFR-SEC-003、NFR-SEC-004。
  - 验证：`packages/core/test/tool-bus.test.ts`，覆盖：
    - 执行者规则与故障注入 PDP；
    - 中和、标记、台账与全局上限；
    - `l3_served_at` 失败即拒绝；纪元不一致即拒绝并不可核验；
    - 参数核对；
    - 委派经 server 的成功、拒绝与幂等；`task` 的注入拒绝。
- [ ] T007 结果封装。
  - `packages/core/src/executor-seal.ts`：方式 A / B / B' / C；压紧视图；整体异常 → `unavailable`。
  - data-plane 内部接口两条路由：令牌 claim、一次性 `jti`。
  - 需求：REQ-DP-002、REQ-DP-005、REQ-AUD-001。
  - 验证：
    - `packages/core/test/executor-seal.test.ts`：方式选择、各步、结构化结果核对、拒绝原因、审计失败即拒绝、审计不含文本；
    - `apps/data-plane/test/internal.test.ts`。
- [ ] T008 网关规则 `l3-marker`。
  - `packages/core/src/egress-guard.ts`：共享常量与规则；网关规则阶段接入。
  - 需求：REQ-EGR-001、NFR-PRIV-002。
  - 验证：
    - `packages/core/test/egress-guard.test.ts`；
    - `apps/model-gateway/test/gateway.isolation.test.ts`：出域后端收到的请求中没有标记与合成 L3 值。
- [ ] T009 server：执行者服务与会话代理。
  - `packages/core/src/executors.ts`：
    - `start`：读库判定根会话；能力与路由；成员级咨询锁下的限额；
    - `run`、`finish`、清扫、启动收尾；
    - 执行者说明；路由变化即结束。
  - `RuntimePool.reserve`；实例登记写 `executor_routing`。
  - `SessionService`：
    - 执行者事件分支；
    - 级联关闭 / 取消 / 中断；
    - 根会话过滤；
    - `deliver` 的 `executor` 来源。
  - `CredentialStore`：到期时间；`revokeSession` 级联。
  - 接口：
    - server 内部接口 `createExecutor`；
    - `postSessionEvent` 改写到父会话；
    - `getSpaceConfig` 的 `executorStatus`；
    - `ConsoleService.putModel` / `deleteModel` / `putSpaceConfig` 触发路由变化处理。
  - 需求：REQ-KER-003、REQ-SES-006、REQ-AUD-001。
  - 验证：
    - `packages/core/test/executors.test.ts`；
    - `packages/core/test/sessions-executor-events.test.ts`；
    - `packages/core/test/sessions-credentials.test.ts`：级联吊销；
    - `apps/server/test/executors.test.ts`。
- [ ] T010 工作台与控制台。
  - 工作台：`apps/workbench/src/events/types.ts`、`timeline/model.ts`、`components/Timeline.tsx`（执行者卡片、方式 C 表格、方式 B 去标记）。
  - 控制台：空间配置页与审计页。
  - 需求：REQ-SES-006、REQ-KER-003、REQ-AUD-001。
  - 验证：
    - `apps/workbench/test/timeline-executor.test.ts`；
    - `apps/workbench/test/console/space-config.test.tsx`；
    - `apps/workbench/test/console/audit.test.tsx`；
    - `pnpm e2e`。
- [ ] T011 隔离、红队与泄漏测试。
  - `apps/server/test/executor.isolation.test.ts`：规格 AC17 第 1–8、10、12 组，基于 `tool-bus-stack.ts`。
  - `apps/server/test/executor-redteam.isolation.test.ts`：第 9 组。夹具只用合成姓名：
    - 编码：base64、十六进制、倒序、拼音、组合符号、大小写、逐字间隔；
    - 脚本化执行模型照指令执行。
  - `apps/server/test/leak.isolation.test.ts` 执行者用例。
  - AC16：父会话中执行者结果的句柄为 `not-disclosed`。
  - 需求：REQ-DP-002、REQ-DP-004、NFR-SEC-001、NFR-SEC-004、NFR-PRIV-002。
  - 验证：`pnpm test:isolation`；`security-reviewer`。
- [ ] T012 基准、冒烟与部署。
  - 基准：`e2e/bench/pep.bench.ts` 增加 `BENCH_SCENARIO=executor`。
  - compose：
    - data-plane 挂载 `model-backends.json`；
    - `CONNECTORS` 的 `synth` 加 `domain: in-domain`。
  - 冒烟：`tools/stack` 增加 `executorCheck`，覆盖规格 AC19 的三种路由组合。
  - 需求：NFR-PERF-002、REQ-KER-003、REQ-DP-002。
  - 验证：
    - `pnpm bench:pep`：默认场景、`BENCH_SCENARIO=handles`、`BENCH_SCENARIO=executor`，与基线比较；
    - `pnpm stack:up && pnpm stack:smoke`。
- [ ] T013 文档与收尾。
  - ADR-0029 定稿，并修订 ADR-0012 / 0020 / 0022。
  - 规格 010 / 017 / 023 的修订记录；改写规格 023 "后续"中的策略版本。
  - arc42 05 / 06 / 07 / 08 / 11：R36、R18 扩充、R2 处置。
  - `kernel-surface.md`。
  - PRD：REQ-KER-003 注 4.10 交付；REQ-DP-002 步骤行与注记。
  - 术语表；运维文档。
  - 运行完成的定义中的全部检查：
    - `pnpm check`；
    - `pnpm test:contract`；
    - `pnpm test:isolation`；
    - `pnpm bench:pep`：三个场景；
    - `pnpm stack:up && pnpm stack:smoke`；
    - `pnpm e2e`。
  - 更新路线图 4.10 的状态与进展日志。

## 规格修订（2026-11-21，阶段 9 之后）

前置更新：4.3a、4.3b、4.3c 第一部分、4.4、4.8、4.11 都已合入；P1 已完成（9.6a 合入后才改数据插件代码）。删除"若 4.3c 已合入，T012 另以 `GULING_CRYPTO=sm` 运行"（随 8.2）。迁移取下一个空号（P2 中最后一个）。`bench:pep` 基线使用 4.8 T018 修复后的场景，开始前记录默认、`handles`、`statistical` 三个场景的同机基线。

实施分两个批次：**A**（路线图 4.10a）= 原 T001–T013（按下列改动）+ T014–T018 + 审查修订的 T022–T026；**B**（路线图 4.10b）= T019–T021 + T027，在 A 合入后开始（协调者决定 1）。

**执行顺序**：
- 4.10a：T001 → T002 → T003 → T026（契约）→ T004–T008 → T014 → T022（执行者宿主与卷）→ T009 → T015 → T016 → T023（执行者回合）→ T024（`task` 投递）→ T025（清理）→ T017 → T010 → T018 → T011 → T012 → T013（新增的 T014–T018、T022–T026 都在原来的收尾任务 T011–T013 之前完成）；
- 4.10b：T019 → T020 → T027（逐次域内判定与撤销）→ T021 → 4.10b 的收尾（按 T011–T013 的做法对批次 B 再跑一遍隔离、冒烟与文档）。

改动的既有任务（批次 A）：

- T001：`sessions_child_matches_parent` 删去"实例一致"、改为**无条件**"子会话实例为 `executor` 类别且同租户"（没有共享 / 评测父会话的例外，协调者决定 5）；`turn_origin` 列与 `executor_tasks.human_turn_id`；`auth_tool_context` 以 4.11 重建后的定义为基线，删去 `p.instance_id = c.instance_id`、无条件增加执行者实例类别条件与池实例租户 = 凭据租户、凭据会话 = 所查会话；`sessions_to_purge` / `purge_session` 以当时最新定义为基线；授权矩阵断言阶段 9 服务角色对 `executor_tasks` 无权限。
- T002：OpenAPI 与工具文档登记 `executor-unsupported-instance`、`level-exceeds-executor`、`executor-unavailable`、`executor-turn-restricted`、`executor-delegation-limit`（AC30）。
- T003：契约测试中"同一实例开第二个会话"改为"在执行者池实例上开会话"；"全域内"退化改为池实例缺省模型（设计"规格修订"第 1 小节）；`perSessionModel` 仍从 `REQUIRED_CAPABILITIES` 移除。
- T009：`executors.ts` 改为经执行者池取得实例（不在父会话实例上开会话，任何父会话类别都一样；评测运行的池键加 `eval:<runId>`）；一次性工作目录；结果投递在个人实例父会话中开回合；父会话实例类别判定。
- T010：工作台按规格 042 的 `Timeline.tsx` 实现执行者卡片，与 DSH 子 agent 卡片区分。
- T011：红队与泄漏测试增加个人实例父会话（见 T018）；"全域内"退化组改写为池实例。
- T012：compose 增加执行者池的配置（`EXECUTOR_POOL_MAX_INSTANCES`、`EXECUTOR_POOL_IDLE_MINUTES`），`CONNECTORS` 的 `lake` 也加 `domain: in-domain`（规格 027 T012）；冒烟 `executorCheck` 的父会话改为个人实例。
- T013：另加 ADR-0044 / 0046 注记、`docs/07-operations` 的执行者池运维；完成的定义另加 `pnpm runtime-personal:image:check`。

新增任务（批次 A）：

- [ ] T014 执行者池（AC21）——测试先行：`runtime-pool-executor.test.ts`、`executor.isolation.test.ts`、网关监听测试；池实例启动组合为 ADR-0014 基线（契约测试断言没有第三方插件与本地工具）。

  需求：REQ-KER-003、NFR-SEC-001。验证：`pnpm test`；`pnpm test:contract`；`pnpm test:isolation`。
- [ ] T015 父会话实例类别与封装方式（AC22）——测试先行；`delegate_executor` 不出现在创作与试跑实例的 `tools/list` 中。

  需求：REQ-KER-003、REQ-DP-002。验证：`pnpm test`；`pnpm test:isolation`。
- [ ] T016 结果投递与回合（AC23）——测试先行。

  需求：REQ-SES-006。验证：`pnpm test`。
- [ ] T017 preset 执行者（规格 036 AC12）：执行模型取 `routes.executor`，工具继承 `preset_tools`；执行者说明不含 preset 文本。

  需求：REQ-FAC-002、REQ-KER-003。验证：`pnpm test`。
- [ ] T022 执行者宿主与工作卷（AC21、AC33，审查修订 M3 / M4）——测试先行：`REQ-KER-003 执行者宿主按租户固定且只有它挂载执行者工作卷`、`REQ-KER-003 同一池实例上执行者 X 的凭据不能为执行者 Y 调用工具或数据挂载`、`REQ-KER-003 共享/评测父会话的执行者也必须在执行者池`；compose 增加 `runtime-dsh-exec` 与 `executor-work` 卷；池键含空间。

  需求：REQ-KER-003、NFR-SEC-001。验证：`pnpm test`；`pnpm test:isolation`；`pnpm stack:up && pnpm stack:smoke`。
- [ ] T023 执行者回合的限制（AC23，审查修订 H1）——测试先行：`REQ-SES-006 执行者回合中不能再次委派`、`REQ-SES-006 执行者回合中需要审批的操作被拒绝`、`REQ-SES-006 每个人工回合最多委派 4 次`。

  需求：REQ-SES-006。验证：`pnpm test`；`pnpm test:isolation`。
- [ ] T024 `task` 作为第一条用户消息投递（AC29，审查修订 M5）——测试先行：`NFR-SEC-004 执行者 task 作为第一条用户消息投递（AC2 的检查不变）`、`REQ-KER-003 执行者 AGENTS.md 只含固定文本`；`task` 的检查沿用 T006 / AC2（中和、`InputGuard.inspect`、4.4 复核、`injection` 审计），不新增。

  需求：NFR-SEC-004、REQ-KER-003。验证：`pnpm test`。
- [ ] T025 执行者工作目录清理（AC31，审查修订 L6）——测试先行：`REQ-KER-003 执行者工作目录的崩溃残留由清理任务删除`。

  需求：REQ-KER-003。验证：`pnpm test`。
- [ ] T026 共享基线实例的数据挂载契约（AC32，kernel-surface 第 20 行）：`REQ-KER-003 共享基线实例同时挂载 guling 与数据挂载`（假内核与真实 DSH）；创作实例的 `tools/list` 不含 `delegate_executor`。

  需求：REQ-KER-003。验证：`pnpm test:contract`；`kernel-boundary-reviewer`。
- [ ] T018 PX-E14 用例 2 端到端（AC25）：`redteam-bundle` 装在父会话的个人实例中；录制中继两侧、模型请求与工作区（宿主侧只读扫描）；断言只有方式 C、L3 与标记出现次数为 0。

  需求：NFR-SEC-008。验证：`COMPOSE_PROFILES=isolation pnpm test:isolation`（全新栈）；`security-reviewer`。

新增任务（批次 B：执行者的 L3 数据访问）：

- [ ] T019 执行者的数据挂载（AC26）——测试先行：`executor-data-mounts.isolation.test.ts`；数据网关在生产监听上接受执行者凭据的数据挂载，个人 / 创作 / 试跑规则不变；按会话限速覆盖执行者。

  需求：REQ-DP-009。验证：`pnpm test`；`pnpm test:isolation`。
- [ ] T020 确认级别 L3 的数据工具与标记（AC27）——测试先行：L3 数据工具只对满足条件的执行者可见；标记、台账与参数核对沿用 T006；所有会话的数据插件结果中和标记字符。

  需求：REQ-DP-002、NFR-SEC-003。验证：`pnpm test`；`pnpm test:isolation`。
- [ ] T021 数据沙箱分层（AC28）：沙箱键增加层级；运行器上限按 E8 重算；`plugin-runner:image:check` 增加两层沙箱共存项；ADR-0046 / 0044 注记（安全审查）。

  需求：NFR-SEC-009。验证：`pnpm plugin-runner:image:check`；`pnpm test:isolation`；`security-reviewer`。ADR-0046 注记写明分层只是纵深防御（审查修订 L5）。
- [ ] T027 执行模型的逐次域内判定与撤销（AC27，审查修订 M6）——测试先行：`REQ-DP-002 执行者会话中途路由改为出域后端即拒绝 L3 数据工具与网关请求`、`REQ-DP-009 执行者启动后绑定或挂载被撤销即拒绝`、`REQ-DP-002 后端 egress 标志缺失按出域处理`。

  需求：REQ-DP-002、REQ-DP-009、NFR-SEC-003。验证：`pnpm test`；`pnpm test:isolation`。

## 修订记录

- 2026-11-15 初稿与审查修订（见设计修订记录）。
- 2026-11-21 规格修订（阶段 9 之后，P2 准备）：前置更新，T001 / T003 / T009–T013 改动，新增批次 A 的 T014–T018 与批次 B 的 T019–T021。**修订已批准（2026-11-21，文档一致性复审通过）**。
- 2026-11-21 按审查意见修改：批次对应 4.10a / 4.10b；T001 / T002 / T009 改动（无条件执行者池、错误码）；新增 T022–T026（4.10a）与 T027（4.10b）；写明执行顺序。

## 实施状态（4.10a，2026-11-23 起）

- T001 迁移：`0039_executor_sessions.sql` 已写（数据级别逐列标注）；`db:docs` 与数据库测试待栈。
- T002 接口：`server-internal.yaml`（`createExecutor`、`postSessionEvent` 说明、`PepDecision.executorId`）、`data-plane-internal.yaml`（`sealExecutorResult`、`dropExecutorLedger`、令牌 claim）、`internal.yaml`（`executorStatus`、执行者错误码含 AC30 五个、子会话不可寻址）、`runtime-host.yaml`（`executor` 宿主类别与 `/executor-work/*`）、`session-events.yaml`、`model-gateway.yaml`（`l3-marker`）、`guling-tools.md`、`README.md`；`gen:contracts` 与 `lint:api` 通过。
- 其余任务：进行中，逐项见下文更新。

### 待执行（栈）

- `pnpm db:docs`（0039）、`pnpm test:isolation`（含 `packages/db/test/executor.isolation.test.ts` 等新隔离测试）、`pnpm stack:up && pnpm stack:smoke`、`pnpm e2e`、`pnpm bench:pep`（开始前的同机基线：默认、`handles`、`statistical`，及 `executor` 场景）、`pnpm runtime-personal:image:check`、`runtime-dsh-exec` 镜像构建。

### 偏离

（随实施记录）
