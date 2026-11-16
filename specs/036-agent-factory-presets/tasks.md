---
spec: 036-agent-factory-presets
---

# 任务

前置：规格 036 与 ADR-0041 已批准；6.1（规格 035）、5.3（规格 032）、5.4（规格 033）、4.10（规格 024）、4.4（规格 022）已合入；4.3c 已合入（此前不改 `packages/*`、`apps/*`、`deploy/*`）。实现代理的简报照常排除 `packages/core/test/fixtures/injection/blind/*` 等盲测路径。

- [ ] T001 **硬闸门**：实测 E1–E5（`experiments/src/v8-preset-layer.ts`、`v8-trial-pool.ts`；E2 的合成样本放 `.tmp/presets/e2/`，不进仓库夹具树），结论写回设计第 13 节。E1 完成前不接受 ADR-0041、不开始 T002 及之后的任务。E1(a) / (c) / (f) 表明最深一级能压过租户、空间或平台说明 → 改为 server 侧合并渲染（平台文本收尾）；E1(b) 失败 → 三级布局；两种情况都修订规格、设计与 ADR-0041 并重新评审。E1(c) 测出的内核开销写回 `PRESET_BUDGET_MARGIN_BYTES`（REQ-KER-009；验证：脚本输出与结论记录）
- [ ] T002 接口 YAML：`internal.yaml`（tag `presets`、`createSession` 的 `presetDraftId`、`Session` 新字段、`SpaceConfig.presets` 废弃、`EvalSubject.preset`、组件与错误码）、`model-gateway.yaml`（`/internal/review` 的 `purpose: preset`）；`guling-tools.md` 两节；`pnpm gen:contracts`（REQ-FAC-001 / 002、REQ-CH-001；验证：`pnpm gen:contracts:check && pnpm lint:api`）
- [ ] T003 迁移 `packages/db/migrations/0033_presets.sql`（实现时取下一个空号）：三张表（含 `presets.end_sessions_requested`）、`sessions.preset_*`（不含标题列）、`kernel_instances.trial`、触发器（版本不可变、会话快照不可改、`end_sessions_requested` 只能由假变真）、RLS、外键；规格 026 已实施时重建 `workspace_alias` 的格式约束；重建 `auth_tool_context`、`create_executor_session`、`member_erase`、`tenant_offboard_delete_data`；下线登记表；`pnpm db:docs`（NFR-PRIV-003；验证：`pnpm docs:check`、`packages/db/test/presets.isolation.test.ts`）
- [ ] T004 先写测试与期望文件：`apps/server/test/fixtures/preset-visibility.json`（设计第 10 节）；AC1–AC14 的命名测试（设计"验收标准 → 测试"）全部先红（REQ-FAC-002；验证：`pnpm test`、`pnpm test:isolation` 失败项与清单一致）
- [ ] T005 kernel-port：`KernelCapabilities.instructionBudgetBytes`（可选）；假内核声明可配置值；kernel-dsh 方言由 `agent-instructions.maxBytes` 同一常量提供；删除 `compilePatches` 的 `presetLayers`；kernel-contract 用例 `REQ-KER-009 preset 加入运行中的实例且不影响已有会话`；kernel-dsh `REQ-KER-005 启动组合与 preset 无关`（REQ-KER-009、REQ-KER-005、NFR-UPG-001；验证：`pnpm test:contract`；`kernel-boundary-reviewer`）
- [ ] T006 core：`packages/core/src/presets/`（`model.ts` 校验与可选模型、`render.ts` 说明层、`resolver` 端口、`trial-builtin-behaviour.ts`）；`model.ts` 中按角色的模型规则与委派规则（`assertRoutesUsable`）；`WorkspaceService.preparePresetLayer`（去掉行首 `#`、内容寻址、按成员与 `preset_hash` 定位）与四级预算检查（减安全余量）；别名密钥 K 的播种（规格 026 未实施时，同一路径）；`authz.ts` 新动作；依赖规则 `presets-no-kernel-dsh`（REQ-FAC-001、REQ-MEM-001；验证：`pnpm test`）
- [ ] T007 运行时池与会话：`profileFor(..., extraRoutes)`（含活动 preset 路由、排序去重）；`pool = 'trial'`、上限与空闲停止；`SessionService.create` 解析 preset / 草稿、`openSession({ model })`、快照列、试跑有效期；激活事务对 preset 状态 `for share` 复核；建会话 / 试跑的路由与委派复核；恢复时核对杂凑；preset 目录清理任务（跳过 10 分钟内的目录）；`PresetRetirementSweeper`；作者失去角色时关闭试跑会话（`TenancyService` + 清扫器）；执行者工作目录与执行模型（REQ-SES-007、REQ-KER-003；验证：`pnpm test`、`pnpm test:isolation`）
- [ ] T008 data-plane 工具总线：实例 `trial` 与会话种类核对；PDP 之后按 `preset_tools` 拒绝（原因 `preset`，PDP 输入不变）；试跑会话复核作者仍持有 `preset.author`；试跑执行层（写类工具或 `needs_approval` 均跳过、`artifact_submit` 拒绝、未登记即拒绝）与审计 `trial: true`（REQ-DP-003、NFR-SEC-001；验证：`apps/data-plane/test/trial-session.test.ts`、`pnpm test:isolation`）
- [ ] T009 网关：`/internal/review` 的 `purpose: preset`、提示词 `pr1`、严格输出校验、审计 `review.preset`；规格 021 原语清单登记（NFR-SEC-004；验证：`apps/model-gateway/test/review-preset.test.ts`）
- [ ] T010 server：草稿、模板导入（一次读取、记录 `importedHash`）、检查、提交（含 `pr1` 与日上限）、审核（行锁复核、fallback）、发布、停用与结束会话、空间 preset 列表与版本历史；`putSpaceConfig` 忽略 `presets`；记忆抽取与反馈排除试跑会话；紧急访问拒绝试跑会话；全部审计同事务（REQ-FAC-001 / 002、REQ-AUD-001；验证：`pnpm test:isolation`）
- [ ] T011 评测接入：`resolveEvalPreset`（经 `resolveDraftForUse` 绑定空间与作者角色，不符 404；路由与委派复核）、`EvalSubject` 快照、评测工作目录的 preset 层、评测会话的 preset 列、草稿运行的可见性前置判断（REQ-EVL-001、REQ-FAC-002；验证：`apps/server/test/eval-run.isolation.test.ts`）
- [ ] T012 工作台：`NewSessionDialog` 列出空间 preset（置灰、查看说明、失败退化）；会话标题与列表显示 preset 与"试跑"（草稿标题联查，不存于会话行）；待办卡片显示"本会话使用 agent <标题> 第 N 版"；审核页把导入文本标为模型生成；Agent 工厂页面（`apps/workbench/src/factory/`）；控制台 `PresetsPage`（审核、版本、停用）；`SpacesPage` 去掉 `presets` 输入（REQ-CH-001 / 002；验证：`pnpm test`（workbench）、`pnpm e2e` 的 `presets.spec.ts`）
- [ ] T013 冒烟 `presetCheck`（`tools/stack`）与浏览器端到端 `e2e/browser/presets.spec.ts`（验证：`pnpm stack:up && pnpm stack:smoke`、`pnpm e2e`）
- [ ] T014 文档同步：ADR-0041 改为 accepted（仅在 T001 闸门通过后）并写入被修订的 ADR（含 ADR-0017）；arc42 05 / 06 / 07 / 08 / 11（R81–R86）/ 12；接触面清单 #2、#6、#10 与已知行为（把已加的"待同步"注记并入上表后删除）；PRD 注记与术语表；规格 003 / 006 / 007 / 009 / 010 / 017 / 021 / 022 / 024 / 026 / 032 / 033 / 035 注记；`docs/05-database/design.md`；运维手册（验证：`pnpm docs:check`；`docs-consistency-reviewer`）
- [ ] T015 审查：`security-reviewer`（滥用分析、`pr1`、试跑数据、可见性、停用）、`kernel-boundary-reviewer`（T005、T007），处理全部意见
- [ ] T016 运行完成的定义中的全部检查（`pnpm check`、`pnpm test:contract`、`pnpm test:isolation`、`pnpm stack:up && pnpm stack:smoke`、`pnpm e2e`），更新路线图 6.2 状态与进展日志

## 修订记录

- 2026-11-16 初稿。
- 2026-11-16 按安全审查与文档审查修订：T001 改为硬闸门；T003 / T006–T012 / T014 补入按角色的模型与委派规则、草稿空间与作者角色绑定、停用的激活复核与清扫器、预算余量、行首 `#`、目录清理、写类跳过、不存草稿标题、待办卡片、产物一次读取、原因 `preset` 的位置与规格 009 / 017 注记。
