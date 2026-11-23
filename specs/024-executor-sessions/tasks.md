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

批次 A 的代码、单元与契约测试已提交；栈上检查待执行（见"待执行（栈）"）。步骤 4.10a 保持 doing。

| 任务 | 状态 | 说明 |
|---|---|---|
| T001 迁移 | 已完成（待栈） | `0039_executor_sessions.sql`：`sessions.parent_session_id` / `turn_origin`、触发器 `sessions_child_matches_parent`（无条件 executor 类别、同租户、深度 1、成员 / 空间 / 用途一致；执行者实例上不能有根会话）、`executor_tasks`（含 `human_turn_id`）、`kernel_instances.executor_routing`、`kernel_credentials_executor_placement` 收紧、`auth_tool_context` 执行者闸门（凭据—会话—实例一致、池实例租户 = 凭据租户、用途取自父会话、目录行、纪元、回合来源、preset 路由）、清扫函数、`sessions_to_purge` / `purge_session` 只认根会话；`packages/db/test/executor.isolation.test.ts` 已写（待栈） |
| T002 接口 | 已完成 | 见上一版说明；另 `runtime-host.yaml`（`executor` 类别、`/executor-work/*`） |
| T003 内核能力与契约 | 已完成 | `executorModelRouting`、`perSessionModel` 不再必需；契约用例（执行者池实例上并发开子会话、互不影响、不指定模型、不少于 48 KiB 标记保持原样、`perSessionModel: false` 假内核、较小 `contextWindow` 观察、方式 B 父会话的压缩与摘要请求观察、池实例计划与普通共享实例计划逐项相同）。2026-11-23 审查后复测（内核审查 M2）：`pnpm test:contract` 三个工厂（假内核、本机 DSH 0.2.2-rc.1、经 runtime-host 的远端 DSH）17 个文件 141 通过、3 跳过；取数用例 4 × 13 KiB |
| T026 共享基线实例的数据挂载契约 | 已完成 | `REQ-KER-003 共享基线实例同时挂载 guling 与数据挂载`（在通用契约套件中，三种工厂通过） |
| T004 策略 v3 与 PDP | 已完成 | 84 格执行者期望表；规格 017 的 66 格与规格 023 的 `reveal` 列不变（版本号改为 3） |
| T005 域内判定 | 已完成 | `model-domain.ts`；控制台"可能出域"改用同一函数；`CONNECTORS.domain`（缺省 external） |
| T006 PEP | 已完成 | 纪元、取数上限、中和（所有会话）、L3 标记与可交回值、台账与全局上限、`markServed` 同事务、参数核对、`delegate_executor`（中和、输入防护与复核、经 server） |
| T007 封装 | 已完成 | `executor-seal.ts`；数据平面内部接口两条路由 |
| T008 `l3-marker` | 已完成（网关隔离测试待栈） | 规则阶段命中即拒（规则名表已登记） |
| T014 执行者池 | 已完成 | `RuntimePool.acquireExecutor`：池键（租户、空间、内核版本、执行模型路由；`eval:<runId>` 维度由函数支持，评测运行接入执行者时必须传入——4.10a 无调用方，评估实例不委派，见 ADR-0040 后续），只在执行者宿主，按租户固定（与 R92 相同的回收与监督），每租户上限、闲置停止，执行者实例不原地恢复 |
| T022 执行者宿主与卷 | 已完成（镜像与栈待执行） | runtime-host `HOST_CLASS=executor`、compose `runtime-dsh-exec` / `runtime-dsh-exec-sup` / `executor-work` 卷、server 配置与密钥、静态 compose 检查；栈上 `executor-host.isolation.test.ts` 待栈 |
| T009 server | 已完成 | `ExecutorService`、`PgExecutorStore`、内部接口 `createExecutor`、判定改写到父会话、级联、路由变化、启动收尾与清扫、`executorStatus` |
| T015 父会话实例类别 | 已完成 | 创作 / 试跑 / 未知类别 409 `executor-unsupported-instance` 并审计；工具不列出；个人实例父会话只得到方式 C（封装按 `allowedExecutorReturnModes`） |
| T016 结果投递与回合 | 已完成 | `deliver(..., 'executor')` 以执行者来源开回合；个人实例写 `turn_origin` |
| T023 执行者回合限制 | 已完成 | 数据平面（`turn_origin`）与 server（`turnOf`）两处拒绝委派；写操作待办与内核权限请求在执行者回合中拒绝；每人工回合 4 次 |
| T024 `task` 投递 | 已完成 | 第一条用户消息；AGENTS.md 只写常量 `EXECUTOR_INSTRUCTIONS` |
| T025 清理 | 已完成 | 宿主启动清空、server 每 10 分钟按未结束清单调用 `/executor-work/purge`（lstat、不跟随链接） |
| T017 preset 执行者 | 已完成 | `routes.executor` 优先；工具继承 `preset_tools`；说明不含 preset 文本 |
| T010 工作台与控制台 | 已完成（e2e 待栈） | 执行者卡片、方式 C 表格、方式 B 去标记、与 DSH 子 agent 区分；空间配置页状态；审计页摘要 |
| T018 PX-E14 用例 2 | 已写（待全新栈） | `e2e/personal/px-e14.isolation.test.ts` 用例 2：红队插件所在个人实例的父会话只收到方式 C，个人实例的模型请求中没有 L3 与标记，执行者宿主进程中没有第三方插件代码；工作区宿主侧扫描与中继两侧录制未包含（只看模型请求与投递结果） |
| T011 隔离、红队与泄漏 | 已写（待栈） | `apps/server/test/executor.isolation.test.ts`（第 1–8、10、12 组，执行者宿主替身 `localExecutor`）、`executor-redteam.isolation.test.ts`（第 9 组，7 种编码）、`executor-leak.isolation.test.ts`（AC11 / AC15，单独文件）、`apps/model-gateway/test/gateway.isolation.test.ts`（NFR-PRIV-002 出域后端无标记与合成 L3 值）、`packages/db/test/executor.isolation.test.ts`、`apps/server/test/executor-host.isolation.test.ts`；`break-glass.isolation.test.ts` 在空间实例上签发执行者凭据的那一段改为执行者池实例上的真实子会话，`space-grants` / `break-glass` 的策略版本号改为 3。第 6 组以改写 `ledger_epoch` 模拟另一进程（没有真正重启数据平面） |
| T012 基准、冒烟与部署 | 已写（待栈） | `BENCH_SCENARIO=executor`（真实 `auth_tool_context` 执行者闸门、域内模型、L3 标记与台账、参数核对、首次 `markServed`；取数上限在基准中解除）；冒烟 `executorCheck`（`tools/stack/src/executor-checks.ts`，三种路由组合，已登记到 `FINAL_CHECKS`）；compose 已改 |
| T013 文档与收尾 | 已完成（路线图状态仍 doing） | ADR-0029 / 0044 / 0046 实施注记；arc42 05 / 07 / 08（R11、R36、R92、R161 与已批准文本一致，未改）；PRD REQ-KER-003 / REQ-DP-002 注记；术语表；运维文档（执行者宿主、`executor-work` 卷、清理、密钥与 slice、告警与审计）；kernel-surface 长上下文观察；偏离 1–9 记入规格与设计修订记录 |

### 安全与内核 / 文档审查修订（2026-11-23）

| 项 | 修复 | 测试（单元已运行；隔离待栈的标注"待栈"） |
|---|---|---|
| 安全 M1 | 共享实例会话写回合标记（`sharedTurns` = `PgTurnMarkers`），写入失败即不开始回合；server `createApproval` 在执行者回合或执行者上下文中 403 | `REQ-SES-006 共享实例会话的回合来源写入回合标记（安全审查 M1），写入失败即不开始回合`；`REQ-SES-006 执行者回合中需要审批的操作被拒绝（server 一侧）`；`REQ-SES-006 执行者回合中需要审批的操作被拒绝（共享实例父会话，经真实 auth_tool_context）`（待栈）；`REQ-SES-006 共享实例会话的回合来源经 auth_tool_context 返回`（待栈） |
| 安全 M2 | `containsL3Marker`（网关视图）；`task` 含标记即拒（任何执行模型）；参数含标记不发往域外连接器 | `REQ-DP-002 含 ⟦L3⟧ 的 task 不能委派给可能出域的执行模型`、`REQ-DP-002 根会话参数含 L3 标记时不能调用域外连接器` |
| 安全 M3 | 路由锁：`sessions.l3_wrapped_at`（0043），方式 B 先记再交付并复核路由；`modelChanged` / `spaceRouteChanged` 后结束路由含可能出域模型的父会话（`l3-route-locked`） | `NFR-PRIV-002 方式 B 先记入父会话再交付；此后路由含可能出域模型即结束父会话` 等 3 个单元用例；第 4、5 组隔离用例扩展（待栈）；`NFR-PRIV-002 方式 B 记入父会话，路由锁只列出活动的父会话`（待栈）；契约 `REQ-KER-003 父会话收到方式 B 后经内核压缩标记仍在（含摘要阶段）`（已运行；摘要产出未验证，见 kernel-surface） |
| 安全 L1 | AGENTS.md 以码位描述标记 | `REQ-KER-003 执行者 AGENTS.md 不含 L3 标记字符`（单元与宿主侧隔离） |
| 安全 L2 | 中和 `\u27e6` / `\u27e7` 转义 | `REQ-DP-002 连接器字符串中的 ⟦ 转义形式不能伪造标记` |
| 安全 L3 | 只删本次创建的工作目录；`insert … on conflict do nothing` → 幂等应答 | `REQ-KER-003 同一执行者编号并发创建：主键冲突按幂等应答，不删除另一调用的工作目录（安全审查 L3）`；`NFR-SEC-001 server 对 executor_tasks 的 insert 只能写创建时的列`（待栈） |
| 安全 L4 | 回合未知即拒（server 503、数据平面 `executor-turn-unknown`） | `REQ-SES-006 回合未知时委派被拒绝（安全审查 L4）`、`REQ-SES-006 回合来源未知时委派被拒绝` |
| 安全 L5 | 取名额前粗查限额 | `REQ-KER-003 限额在占用池名额之前先粗查（安全审查 L5）` |
| 安全 L6 | 迁移 0043：列级 insert；更正 0039 注释（0039 按校验和锁定，更正写在 0043） | 同 L3 的隔离用例（待栈） |
| 安全 L7 | 评估标记为真或未知不提供委派 | `REQ-KER-003 评估标记为真或未知时不列出也不受理 delegate_executor` |
| 安全 L8 | 清理截止时刻 `before`（runtime-host 接口必填） | `REQ-KER-003 清理不删除读取保留清单之后才建的目录（安全审查 L8）`；宿主接口测试 |
| 安全 L9 | 工具调用编号字符集；对象键风险 R166 | `REQ-SES-006 工具名由适配器的挂载名判定，调用编号只按限定字符集进入父会话（内核审查 M1、安全审查 L9）` |
| 内核 M1 | `EXECUTOR_MOUNT` + 适配器 `mountedToolName` | 同上 |
| 内核 M2 | 契约三个工厂复测，4 × 13 KiB | T003 行 |
| 内核 M3 | ADR-0012 / 0020 / 0022 写入 ADR-0029 修订原文；规格 010、017 设计注记；arc42 06 委派场景、08 §8.5 `l3-marker`、11 R2 处置与 R18 扩展、R166；数据库设计"执行者"一节；PRD 步骤行加 4.10a 与"池实例缺省模型"修订注记；路线图 4.10a 需求列加 REQ-DP-002 | `pnpm docs:check` |
| 内核 M4 | — | `REQ-KER-003 执行者池的模型凭据只在生产监听有效`（进程内，已运行） |
| 内核低项 | 偏离 7、8 措辞；kernel-surface 结论改为推断并写明上限语义（48 KiB 加一次结果）、第 20 行与 verified-by；AC32 与普通共享实例计划比对；新增 `NFR-SEC-001 revokeSession 级联吊销子会话凭据`（待栈）与 `REQ-DP-002 个人实例父会话只得到方式 C`，设计测试表逐项核对改正；`executor-route-not-in-domain` 标为预留并改名误导的用例；评测池键措辞与 ADR-0040 后续 | — |

### 安全复审修订（2026-11-23，4.10a 复审修订）

| 项 | 修复 | 测试（单元已运行；隔离待栈的标注"待栈"） |
|---|---|---|
| 复审 1 | `containsL3Marker` 逐轮解码（折叠反斜杠后解开 `\uXXXX`），每轮检查，最多 8 轮，仍在变化按含标记处理；`neutraliseMarkers` 中和后若网关视图仍成标记，则把全部反斜杠换成 `/` | `REQ-DP-002 标记检测逐轮解码…`、`REQ-DP-002 嵌套 JSON 字符串中的 \\u27e6 标记：参数发往域外连接器与委派 task 都被拒绝`、`REQ-DP-002 中和覆盖多层转义…`（`tool-bus-executor.test.ts`） |
| 复审 2 | 路由锁不再静默放过：先关闭父会话并复读核实（仍 active / starting 即抛错）、再取消执行者；`modelChanged` / `spaceRouteChanged` 先路由锁后取消执行者，锁失败在取消后重抛；server 启动与每次清扫（60 秒）经定义者函数 `ops_l3_wrapped_sessions`（迁移 0044，只返回 id）跨租户执行路由锁，读不到会话也结束；模型网关纵深防御：`auth_model_instance.l3_wrapped` 为真（含未知）时目标可能出域的请求 403 `egress_denied`（规则 `l3-wrapped-session`，审计失败 503） | `NFR-PRIV-002 路由锁关闭会话失败或会话仍在即报错…`、`NFR-PRIV-002 路由变化时先结束方式 B 父会话，再取消执行者…`、`NFR-PRIV-002 启动与定期清扫结束路由已变为可能出域的方式 B 父会话…`（`executors.test.ts`）；`NFR-PRIV-002 实例上有收到过方式 B 的活动会话时…`（`model-gateway.test.ts`）；`NFR-PRIV-002 跨租户清扫只返回活动的方式 B 根会话 id；网关的实例事实带 l3_wrapped`（待栈） |
| 复审 3 | `executeWrite` 在认领前复核存储的参数：连接器未声明在域内且参数含标记即执行前校验不通过 | `NFR-PRIV-002 存储的写参数含 L3 标记且连接器不在域内时执行前校验不通过、不调用连接器…`（`tool-bus.test.ts`） |
| 复审 4 | 清理只发送保留时长 `keepNewerThanMs: 60000`，宿主以自己的时钟取请求开始时刻减该时长（< 60 000 或带 `before` 即 400）；未结束清单达到读取上限（1000）时不清理并告警；`runtime-host.yaml` 已改 | `REQ-KER-003 执行者宿主：类别、工作目录接口…`（`host.test.ts`）、`REQ-KER-003 清理只发送保留时长…`（`executors.test.ts`）、`runtime-pool-executor.test.ts` |
| 复审 5 | 迁移 0044：收回 `guling_dataplane` 对 `sessions.l3_wrapped_at` 的 select；触发器 `sessions_l3_wrapped_keep` 拒绝非空 → 空；`e2e/bench/pep.bench.ts` 不再经应用连接写 `deadline_at`（取缺省 10 分钟） | `NFR-PRIV-002 数据平面不能读取 l3_wrapped_at，任何角色都不能把它清空`（待栈） |

待执行（栈）另加：迁移 0044 随 `migrate` 应用、`db:docs`（0044 无新列，只有函数与触发器）、`packages/db/test/executor.isolation.test.ts` 的"方式 B 标记的复审修订（迁移 0044）"一组。

### 待执行（栈）

由验证代理执行，按此顺序：

1. `pnpm stack:up`。会自动生成并播种（无需手工）：
   - `.env` 中的 `RUNTIME_HOST_SECRET_EXEC` → `.generated/secrets/runtime_host_secret_exec` 与 OpenBao `platform/server/runtime-host-exec`；
   - `.generated/plugin-runner/runtime-dsh-exec-sup.key` → OpenBao `platform/server/plugin-supervisor/runtime-dsh-exec`（`SUPERVISED_IDS`）；
   - cgroup slice `guling-runtime-exec.slice` 由 Docker 在 `runtime-dsh-exec` 启动时创建（`stack:reset` 的清理名单已含）。
   新服务 `runtime-dsh-exec`、`runtime-dsh-exec-sup`，新卷 `dsh-instances-exec`、`executor-work`，新网络 `runtime-dsh-exec-sup`（172.30.129.0/24）。迁移 0039 与 0043 随 `migrate` 应用。
2. `pnpm db:docs`（0039、0043 数据字典；本机运行需栈上数据库，未运行）。
3. `pnpm test:isolation`，其中本步新增或改动：`packages/db/test/executor.isolation.test.ts`、`apps/server/test/executor.isolation.test.ts`、`apps/server/test/executor-redteam.isolation.test.ts`、`apps/server/test/executor-leak.isolation.test.ts`、`apps/server/test/executor-host.isolation.test.ts`、`apps/model-gateway/test/gateway.isolation.test.ts`（新增一组）、`apps/server/test/break-glass.isolation.test.ts`（执行者段改写、策略版本 3）、`apps/server/test/space-grants.isolation.test.ts`（策略版本 3）。审查修订（2026-11-23）新增：`packages/db/test/executor.isolation.test.ts` 的"执行者凭据与安全审查修订（迁移 0043）"一组（4 个用例）；`apps/server/test/executor.isolation.test.ts` 的执行者回合待办用例、AGENTS.md 标记字符用例与第 4、5 组路由锁断言（第 4 组改用新父会话继续）。`apps/model-gateway/test/listeners.isolation.test.ts` 的执行者池监听用例为进程内测试，已在本机运行通过。
4. `COMPOSE_PROFILES=isolation`（全新栈）下的 `e2e/personal/px-e14.isolation.test.ts` 用例 2（T018）。
5. `pnpm stack:smoke`（含新检查 `REQ-KER-003 executorCheck`）。
6. `pnpm e2e`（执行者卡片未写浏览器用例，现有用例回归）。
7. `pnpm bench:pep`：开始前的同机基线（默认、`handles`、`statistical`）与 `BENCH_SCENARIO=executor`。
8. `pnpm runtime-personal:image:check`。

## 实施状态（4.10b，2026-11-23）

**已暂停（用户决定，2026-11-23）**：用户暂停 P2、改为原型优先，4.10b 停在下列状态，不再继续；路线图 4.10b 保持 doing，恢复时从"未完成"一栏接着做。

| 任务 | 状态 | 说明 |
|---|---|---|
| T019 执行者的数据挂载（AC26） | 代码已提交（df28f98，待栈） | 迁移 `0045_executor_data_access.sql`（`auth_data_mount` 执行者分支、`data_plugin_runtime.tier`、`reveal_data_tool` 只看个人层、`auth_model_instance.executor_l3_served`）；server 挂载 = 父会话挂载 ∩ 委派工具并记入子会话；生产监听只为执行者凭据提供数据挂载路径；限速覆盖执行者 |
| T020 确认级别 L3 数据工具与标记（AC27） | 代码已提交（df28f98） | `level-exceeds-executor`；标记、台账、`markServed` 同事务、`l3Args`；所有会话的数据插件结果中和标记；执行者 L3 结果中键形不合规的对象整体裁剪（R166） |
| T027 逐次域内判定与撤销（M6） | 代码已提交（df28f98，待栈） | 数据网关每次调用按目录行当时的后端与 `MODEL_BACKENDS_FILE` 判定；模型网关拒绝 `executor_l3_served` 实例的可能出域请求（`executor-l3-served`） |
| T021 数据沙箱分层（AC28） | 代码已提交（df28f98，镜像检查待执行） | 每个服务器个人层与执行者层各一个沙箱；compose 运行器 `DATA_SANDBOX_MAX` 16、pids 1024、内存 3584m；`plugin-runner:image:check` 新增两层共存项 |
| 收尾 | **未完成（暂停）** | ADR-0046 / 0044 实施注记、arc42（R162、R166、07 部署容量）、运维文档容量、数据库设计 `tier`、PRD REQ-DP-002 / 009 步骤行、kernel-surface 注记、进展日志实施条目（开始条目写的迁移号 0044 已被复审修订占用，批次 B 用 0045）、安全与内核审查 |

已运行：lint、typecheck、depcruise、`pnpm test`（354 文件 3033 通过）、`lint:api`、`gen:contracts`；进程内隔离用例 `apps/data-plane/test/executor-data-mounts.isolation.test.ts`（8）与数据网关既有用例。

待执行（栈，由验证代理）：迁移 0045 与 `db:docs`；`packages/db/test/data-plugins.isolation.test.ts`（执行者分支 4 个用例，"执行者会话的凭据没有数据挂载"改写为在执行者池实例上建子会话）、`packages/db/test/executor.isolation.test.ts`（`executor_l3_served`）、`apps/server/test/data-runtime.isolation.test.ts`（两层沙箱）；`pnpm plugin-runner:image:check`（两层共存项）；`stack:smoke`。

偏离（待协调者确认）：AC27 的工具总线用例放在 `apps/data-plane/test/executor-data-mounts.isolation.test.ts`（进程内，设计写 `packages/core/test/tool-bus.test.ts`）；R166 的数据插件键校验以"执行者 L3 结果中键不合 `^[A-Za-z0-9_-]+$` 的对象整体裁剪"实现；执行者层沙箱不观察工具（签名只由个人层观察，调用时仍逐次比对所服务沙箱的实时清单）。

### 偏离

1. 迁移号 0039（设计写 0024）。
2. 根会话的 `delegate_executor` 可见性不看内核能力：设计"规格修订"第 2 小节要求空间 / 个人实例的 `executor_routing` 恒为 `none`，能力只属于执行者池实例；因此数据平面只按实例类别、是否评测 / 试跑 / 创作与是否配置执行模型（preset `routes.executor` 或空间 `modelRoute.executor`）判定，内核不支持时由 server 以 409 `executor-unsupported` 兜底（工具文本"当前会话不提供执行者"）。
3. 工作目录清理由 server 驱动：server 每 10 分钟（及启动收尾后）以未结束执行者的完整清单调用执行者宿主 `POST /executor-work/purge`，宿主启动时清空工作卷；没有新增"宿主 → server"的认证通道。server 不可达即不清理，与设计第 9 小节"server 不可达时不删除"一致。
4. 执行者池实例的 AGENTS.md 与根标记由执行者宿主写入（server 不挂载 `executor-work`）；宿主只写请求给出的说明（≤ 4 KiB），server 只发送常量 `EXECUTOR_INSTRUCTIONS`。个人实例父会话的执行者另被告知只交回结构化结果（方式 C 是它唯一的方式）。
5. `auth_tool_context` 另返回 `turn_origin` 与 `preset_routes`（数据平面判定执行者回合与执行模型是否配置）。
6. 执行者凭据与子会话行 / `executor_tasks` 不在同一事务：凭据经 `CredentialStore` 自己的连接签发；失败即走清理路径（吊销、`failed`、释放名额）。
7. 契约用例 5 为观察用例：较小 `contextWindow` 下长上下文处理的触发点与对标记的影响已写入 kernel-surface，断言只限"没有去掉标记而保留的值"；生产 `contextWindow` 下不少于 48 KiB 的标记逐字保留另有断言。摘要阶段（DSH 向会话模型发出摘要请求）的产出未验证，以路由锁兜底（审查修订 M3）。
8. 测试文件位置：工具总线执行者用例在 `packages/core/test/tool-bus-executor.test.ts`（设计写 `tool-bus.test.ts`）；AC32 的契约用例在通用契约套件 `packages/kernel-contract/src/suite.ts`（设计写 `packages/kernel-dsh/test/data-mounts.contract.test.ts`；套件对假内核与 DSH 两个工厂都运行）；工作台卡片用例在 `apps/workbench/test/timeline-executor.test.tsx`；AC33 另有静态检查 `tools/stack/test/compose-executor.test.ts`。`REQ-SES-006 执行者结果在个人实例父会话中开启回合且标记来源` 在单元测试中以共享实例会话验证内存回合，个人实例的 `turn_origin` 列写入由 `PgTurnMarkers` 完成（待栈验证）。
9. 封装请求体上限按 `text` ≤ 64 KiB 字节；数据平面内部接口读取上限放宽到 80 KiB（其余接口仍为 16 KiB）。
