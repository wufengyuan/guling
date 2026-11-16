---
spec: 037-release-pipeline
---

# 任务

前置：规格 037 与 ADR-0042 已批准；ADR-0041 已接受（若规格 036 的 E1 修订了 ADR-0041，先重新评审 ADR-0042 与本规格）；6.2（规格 036）、6.1（规格 035）、4.3c 已合入（此前不改 `packages/*`、`apps/*`、`deploy/*`）。4.10（规格 024）未合入时，执行者相关部分随 4.10 交付。实现代理的简报照常排除 `packages/core/test/fixtures/injection/blind/*` 等盲测路径，不读取 `deploy/compose/.env`。

- [ ] T001 实测（不设闸门）：本地栈上以 `sim` 与域内模型各跑一次完整闸门（四个运行），记录耗时、评测实例占用与审计量；以合成流量回放验证监测查询在 1 万会话窗口内的耗时。结论写回设计第 3、6 节，校准 `RELEASE_GATE_TIMEOUT_HOURS` 与 `RELEASE_MONITOR_INTERVAL_SECONDS`（脚本放 `experiments/src/v9-release-gate.ts`，样本放 `.tmp/releases/`；REQ-FAC-003；验证：脚本输出与结论记录）
- [ ] T002 接口 YAML：`internal.yaml`（tag `releases` 全部操作、`putEvalSetReleaseGate`、`submitPresetDraft` 的 `rollout` 与 `releaseId`、`EvalComparison.newSafetyViolationCases`、删除规格 036 的四个单人审核操作、`PresetSummary.rollout`、`Session.rolloutArm`、`EvalRun.releaseId` / `gateRole`、`EvalSet.releaseGate`、组件与错误码含 `model-in-release`）；`model-gateway.yaml`（`pr1` 类别 `evaluation-detect`）；`pnpm gen:contracts`（REQ-FAC-003；验证：`pnpm gen:contracts:check && pnpm lint:api`）
- [ ] T003 迁移 `packages/db/migrations/0034_releases.sql`（实现时取下一个空号）：`releases`、`release_approvals`（RLS、转移与只增触发器、部分唯一索引、只追加）、`spaces.first_session_at`（只写一次的触发器与回填）、`space_members.owner_since` / `members.admin_since`（触发器与回填）、`kernel_instances.release_id`、`preset_revisions.release_id`、`presets.current_revision_id` 可空、`sessions.model_routes` / `route_release_id`（扩展快照不可改触发器）、`eval_runs.release_id` / `gate_role`、`eval_sets.release_gate` / `release_gate_by` / `release_gate_at`；定义者函数 `release_rolling_tenants` / `release_sweep_tenants`；重建 `create_executor_session`、`member_erase`、`tenant_offboard_delete_data`；下线登记表；`pnpm db:docs`（NFR-PRIV-003；验证：`pnpm docs:check`、`packages/db/test/releases.isolation.test.ts`）
- [ ] T004 先写测试与期望文件：`apps/server/test/fixtures/release-visibility.json`（设计第 8 节每一行与每个角色）；AC1–AC13 的命名测试（设计"验收标准 → 测试"）全部先红（REQ-FAC-003；验证：`pnpm test`、`pnpm test:isolation` 失败项与清单一致）
- [ ] T005 core：`packages/core/src/releases/`（`model.ts` 状态与转移与解析后的路由杂凑、`gate.ts` 的 `evaluateGate`（输入类型不含评判字段）与平台阈值下限、`rollback.ts` 的 `rollbackApproval` / `exposureNoWider`、`assign.ts` 的 `bucket` / `arm`、`monitor.ts` 的 `haltReason`、`ReleaseService` 端口）；`authz.ts` 新动作；依赖规则 `releases-no-kernel-dsh`（REQ-FAC-003、NFR-UPG-001；验证：`pnpm test`）
- [ ] T006 server 发布单：发起（preset 经 `submitPresetDraft`，路由经 `createRouteRelease`）、闸门启动（闸门集独立性、计入留出集配额）与 `ReleaseGateWatcher`、闸门集指定、批准 / 退回 / 撤回 / `regate`（行锁复核、上下文比对、任职时长、写入版本杂凑核对）、规格 036 批准事务的复用与单人接口删除；`putSpaceConfig` 拒绝 `modelRoute` 变更（初始配置除外）；模型修改与删除检查进行中发布单（`model-in-release`）；规格 035 的对比输出增加 `newSafetyViolationCases`、评测桩回复中性化；网关 `pr1` 增加 `evaluation-detect`；全部审计同事务（REQ-FAC-003、REQ-TEN-004；验证：`pnpm test:isolation`）
- [ ] T007 灰度与会话：`SessionService.create` 的分组、快照 `model_routes` / `route_release_id`、候选组路由键 `pool = 'release:<id>'` 与候选实例上限、空闲停止，稳定 profile 不含候选路由，监测失效时归稳定组并请求暂停、激活事务 `for share` 复核与重试；`listSpacePresets` 按组；执行者复制快照、原地恢复按快照指定模型；扩大灰度（REQ-SES-007、REQ-KER-003；验证：`pnpm test:isolation`；`kernel-boundary-reviewer`）
- [ ] T008 监测、全量、暂停与回滚：`RolloutMonitor`（逐租户、排除发起人与批准人、失效即暂停、上下文检查、026 已实施时的按会话出域计数与指标）；`complete`（`assertStillGated`、最少成员数、原子切换）；`halt`（人工与系统都按 ADR-0016 例外并告警）；`rollback`（一人只退一级且不放宽暴露，否则双人；基线 G1、回滚记录）；`setSpaceKernel` 同事务暂停；`ReleaseSessionSweeper`（推广规格 036 停用清扫器）；停用取消发布单（REQ-FAC-003、NFR-SEC-003；验证：`pnpm test:isolation`）
- [ ] T009 工作台：控制台 `ReleasesPage`（列表、详情、闸门结论与运行链接、批准位、灰度控制、监测两组对比、暂停 / 回滚 / 全量）；Agent 工厂提交对话框的灰度计划；路由发布的发起表单（空间配置页的模型路由改为"发起变更"）；对话框与会话标题的"（灰度）"、待办卡片标注；评测集页的"设为闸门集"（REQ-FAC-003、REQ-CH-001；验证：`pnpm test`（workbench））
- [ ] T010 冒烟 `releaseCheck`（`tools/stack`）与浏览器端到端 `e2e/browser/releases.spec.ts`（合成闸门集、`sim` 后端；测试 `REQ-FAC-003 发布全流程走通`、`REQ-FAC-003 闸门不通过的反例`、`REQ-FAC-003 发布冒烟`）（验证：`pnpm stack:up && pnpm stack:smoke`、`pnpm e2e`）
- [ ] T011 文档同步：ADR-0042 改为 accepted（按其接受闸门）并写入被修订的 ADR-0003 / 0012 / 0016 / 0017 / 0029 / 0031 / 0037 / 0040 / 0041；arc42 05 / 06 / 07 / 08 / 11（R87–R91）/ 12；核对本次已写入的注记（PRD REQ-FAC-003、REQ-TEN-004；规格 007 / 035 / 036）与实现一致；术语表；规格 009 / 024 注记；`docs/05-database/design.md`；运维手册"暂停与回滚发布"（验证：`pnpm docs:check`；`docs-consistency-reviewer`）
- [ ] T012 审查：`security-reviewer`（职责分离、闸门快照不可改写、监测与自动暂停、会话关闭、RLS 作业）、`kernel-boundary-reviewer`（T007），处理全部意见
- [ ] T013 运行完成的定义中的全部检查（`pnpm check`、`pnpm test:contract`、`pnpm test:isolation`、`pnpm stack:up && pnpm stack:smoke`、`pnpm e2e`），更新路线图 6.3 状态与进展日志

## 修订记录

- 2026-11-16 初稿。
- 2026-11-16 按安全审查与文档审查修订：迁移增加首次会话时间、任职时间与候选实例列；回滚分级；内核切换同事务暂停；灰度组进入路由键；闸门运行计入配额；ADR 修订清单补全。
