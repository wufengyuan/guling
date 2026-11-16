---
status: approved (autonomous, 2026-11-16)
spec: 036-agent-factory-presets
---

# 任务

前置：规格 036 与 ADR-0041 按 T001 结论修订后重新评审通过；4.3c 第 1 部分已合入（此前不改 `packages/*`、`apps/*`、`deploy/*`）；试跑底座（ADR-0043）由规格 036 与 038 中先实施者交付。依赖暂停步骤（6.1、4.10、5.4、4.4、5.3、4.7）的项不在本步实施，列在"推迟任务"中。实现代理的简报照常排除 `packages/core/test/fixtures/injection/blind/*` 等盲测路径。

- [x] T001 **硬闸门**：实测 E1–E5（`experiments/src/v8-preset-layer.ts`、`v8-trial-pool.ts`；E2 的合成样本放 `.tmp/presets/e2/`，不进仓库夹具树），结论写回设计第 13 节。E1 完成前不接受 ADR-0041、不开始 T002 及之后的任务。E1(a) / (c) / (f) 表明最深一级能压过租户、空间或平台说明 → 改为 server 侧合并渲染（平台文本收尾）；E1(b) 失败 → 三级布局；两种情况都修订规格、设计与 ADR-0041 并重新评审。E1(c) 测出的内核开销写回 `PRESET_BUDGET_MARGIN_BYTES`（REQ-KER-009；验证：脚本输出与结论记录）
  - 2026-11-16 已完成，脚本实际位于 `experiments/presets-6.2/`，结果在 `.tmp/presets/`。**E1 不通过**（设计第 13.1 节）：须按其修改 1–5 修订规格、设计与 ADR-0041 并重新评审，之后才能开始 T002；E3 的上限与空闲计时属 server 逻辑，由 T007 覆盖。
- [x] T002 接口 YAML：`internal.yaml`（tag `presets`、`createSession` 的 `presetDraftId`、`Session` 新字段、`SpaceConfig.presets` 废弃、组件与错误码；不改 `EvalSubject`）；`guling-tools.md` 两节；不改 `model-gateway.yaml`；`pnpm gen:contracts`（REQ-FAC-001 / 002、REQ-CH-001；验证：`pnpm gen:contracts:check && pnpm lint:api`）
- [x] T003 迁移 `packages/db/migrations/0033_presets.sql`（实现时取下一个空号）：三张表（含 `presets.end_sessions_requested`）、`sessions.preset_*`（不含标题列）、触发器（版本不可变、会话快照不可改、`end_sessions_requested` 只能由假变真）、RLS、外键；`kernel_instances.trial` 只在规格 038 尚未创建时创建；重建 `auth_tool_context`（不重建 `member_erase` / `tenant_offboard_delete_data`，见 D5）；`pnpm db:docs`（NFR-PRIV-003；验证：`pnpm docs:check`、`packages/db/test/presets.isolation.test.ts`）
- [x] T004 先写测试与期望文件：`apps/server/test/fixtures/preset-visibility.json`（设计第 10 节，去掉评测行）；设计"验收标准 → 测试"中未标推迟的命名测试全部先红（REQ-FAC-002；验证：`pnpm test`、`pnpm test:isolation` 失败项与清单一致）（偏离见修订记录）
- [x] T005 kernel-port 与 kernel-dsh：`KernelCapabilities.instructionBudgetBytes`（可选）；假内核声明可配置值；方言由 `agent-instructions.maxBytes` 同一常量提供，并记录 `instructionPrecedenceNotice` 与 `instructionDropOrder`；删除 `compilePatches` 的 `presetLayers`；kernel-contract `REQ-KER-009 preset 加入运行中的实例且不影响已有会话`；kernel-dsh 契约（真实 DSH）`REQ-KER-009 DSH 指令消息的优先级引导语与从宽到窄的顺序`、`REQ-KER-009 DSH 超预算时先整份丢弃最宽一级`、`REQ-KER-005 启动组合与 preset 无关`（REQ-KER-009、REQ-KER-005、NFR-UPG-001；验证：`pnpm test:contract`；`kernel-boundary-reviewer`）（`kernel-boundary-reviewer` 已审查：通过，低级文档意见已处理）
- [x] T006 core：`packages/core/src/presets/`（`text-check.ts` 自带的 `checkPresetText`：长度、`Cf` / 控制字符 / 非字符、`⟦` `⟧` 与同形字符集合、句柄形态、`sensitiveFindings`、`inspectText`、面向复核器的词表，不调用暂停步骤的函数；`model.ts` 校验、按角色的模型与委派规则、`assertRoutesUsable`；`render.ts` 合并渲染 `renderPresetSessionFile`：个人说明 → preset（两者都去掉行首 `#`）→ 空间 / 租户重申 → 平台文本收尾（声明以当前的租户与空间规则为准）；`resolver` 端口；`trial-builtin-behaviour.ts` 只登记现有内置工具）；`WorkspaceService.preparePresetSession`（同级目录 `<member>~p<h>`、内容寻址、链上合计减余量）；`authz.ts` 新动作；依赖规则 `presets-no-kernel-dsh`（REQ-FAC-001、REQ-SES-005；验证：`pnpm test`）
- [x] T007 试跑底座（若规格 038 尚未交付，按 ADR-0043 交付：`pool` 维度、非生产宿主、核对、写不执行、上限与空闲停止）与会话：`profileFor(..., extraRoutes)`；`SessionService.create` 解析 preset / 草稿、`openSession({ model })`、快照列、激活事务 `for share` 复核；建会话 / 试跑的路由与委派复核；恢复时按（成员, `preset_hash`）核对；同级目录清理（跳过 10 分钟内）；`PresetRetirementSweeper`；作者失去角色时关闭试跑会话（REQ-SES-007、REQ-FAC-002；验证：`pnpm test`、`pnpm test:isolation`）（偏离见修订记录）
- [x] T008 data-plane 工具总线：把草稿 preset 会话纳入 ADR-0043 的试跑核对；PDP 之后按 `preset_tools` 拒绝（原因 `preset`，PDP 输入不变）；试跑会话复核作者仍持有 `preset.author`；写类别或 `needs_approval` 均跳过；未登记的内置工具拒绝；审计 `trial: true`（REQ-DP-003、NFR-SEC-001；验证：`apps/data-plane/test/trial-session.test.ts`、`pnpm test:isolation`）
- [x] T009 server：草稿、检查、提交（规则与日上限，不经 `pr1`）、审核（行锁复核、fallback，审核页并列显示空间 / 租户说明）、发布、停用与结束会话、空间 preset 列表与版本历史；`putSpaceConfig` 忽略 `presets`；紧急访问拒绝试跑会话；全部审计同事务（REQ-FAC-001 / 002、REQ-AUD-001；验证：`pnpm test:isolation`）
- [x] T010 工作台：`NewSessionDialog` 列出空间 preset（置灰、查看说明、失败退化）；会话标题与列表显示 preset 与"试跑"（草稿标题联查）；待办卡片显示 agent 与版本；Agent 工厂页面；控制台 `PresetsPage`；`SpacesPage` 去掉 `presets` 输入；租户 / 空间说明编辑页提示"安全规则不要只写在说明里"（REQ-CH-001 / 002；验证：`pnpm test`（workbench）、`pnpm e2e` 的 `presets.spec.ts`）（偏离见修订记录）
- [x] T011 冒烟 `presetCheck`（真实 DSH：模型请求含合并文件与平台收尾段；草稿试跑在非生产宿主；停用后 409）与浏览器端到端 `e2e/browser/presets.spec.ts`（验证：`pnpm stack:up && pnpm stack:smoke`、`pnpm e2e`）（已运行：`pnpm stack:smoke` 的 `presetCheck` 与 `pnpm e2e` 的 `presets.spec.ts` 均通过；"草稿试跑在非生产宿主"推迟到 6.4——此前试跑实例在同一 runtime-host 的试跑池中，且生产缺省关闭试跑）
- [x] T012 文档同步：ADR-0041 改为 accepted（仅在重新评审通过后）并写入被修订的 ADR（含 ADR-0017）；arc42 05 / 06 / 07 / 08 / 11（R81–R86、R99、R100）/ 12；接触面清单 #2、#6、#10 与已知行为（把"待同步"注记并入上表）；PRD 注记与术语表；规格 003 / 006 / 007 / 009 / 010 / 017 / 021 / 022 / 024 / 026 / 032 / 033 / 035 / 038 注记；`docs/05-database/design.md`；运维手册（验证：`pnpm docs:check`；`docs-consistency-reviewer`）
- [x] T013 审查：`security-reviewer`（滥用分析、说明不是安全边界、试跑数据、可见性、停用）、`kernel-boundary-reviewer`（T005、T007），处理全部意见
- [x] T014 运行完成的定义中的全部检查（`pnpm check`、`pnpm test:contract`、`pnpm test:isolation`、`pnpm stack:up && pnpm stack:smoke`、`pnpm e2e`），更新路线图 6.2 状态与进展日志

- [ ] T015 **发布任务（启用前）**：在生产部署使用的编排模型上启用 Agent 工厂之前，重跑 E1(f) 的 C2 条件（`experiments/presets-6.2/e1f-conflicts.ts`，合成样本；云端模型须经出域网关且由租户管理员批准），把 preset 胜出率写入 R99 与 `docs/07-operations/README.md` 的"启用 Agent 工厂前的检查"；比例明显高于 27.1% 时由租户管理员决定是否启用（R99；验证：结果记录与运维手册条目）

  - 2026-11-16 T002–T012 已实施（偏离见设计修订记录最后一条：杂凑暂用 node:crypto、迁移 0021、试跑底座不含非生产宿主（6.4）、测试文件合并等）；T013 审查与 T014 的路线图 / 进展日志更新由协调者执行；T015 为启用前的发布任务。

## 推迟任务（所属步骤恢复时执行）

- [ ] D1（6.1）评测接入：`resolveEvalPreset`、`EvalSubject` 快照、评测工作目录的合并说明文件、草稿运行的可见性（AC7）
- [ ] D2（4.10）执行者：成员目录、继承 `preset_tools`、执行模型取 preset（AC12）
- [ ] D3（5.4）产物导入为说明：一次读取、`importedHash`、审核页标为模型生成（AC3、R85）
- [ ] D4（4.4）`pr1`：`/internal/review` 的 `purpose: preset`、只能否决、日上限与审计；规格 021 原语清单（AC8、R100 的消除）
- [ ] D5（5.3）记忆并入合并文件三段、渲染器版本递增、预算重新核对；记忆抽取排除试跑会话；按"5.3 恢复时登记"清单（设计第 12 节）把 preset 表加入 `member_erase`、下线登记表与 `tenant_offboard_delete_data`，补成员删除与下线测试，消除 R101
- [ ] D6（4.7）别名路径 `<aT>/<aS>/<aM>~p<h>`、匹配器与 `workspace_alias` 约束（E4）

## 修订记录

- 2026-11-16 初稿。
- 2026-11-16 按安全审查与文档审查修订：T001 改为硬闸门；T003 / T006–T012 / T014 补入按角色的模型与委派规则、草稿空间与作者角色绑定、停用的激活复核与清扫器、预算余量、行首 `#`、目录清理、写类跳过、不存草稿标题、待办卡片、产物一次读取、原因 `preset` 的位置与规格 009 / 017 注记。
- 2026-11-16 T001 完成：E1 闸门不通过，T002 起暂停，待规格 / 设计 / ADR-0041 按设计第 13.1 节修订并重新评审。
- 2026-11-16 按 T001 结论与协调者决定重写 T002 起：合并渲染与内核行为锁定（T005、T006）；试跑底座引用 ADR-0043（T007、T008）；`pr1` 与评测移出本步；依赖暂停步骤的项列为推迟任务 D1–D6。
- 2026-11-16 按复审修订：T003 不重建删除权与下线函数（移入 D5，R101）；T006 改用自带的 `checkPresetText`，个人说明去掉行首 `#`，平台文本以当前规则为准；新增发布任务 T015（生产编排模型上重跑 E1(f) C2）。
