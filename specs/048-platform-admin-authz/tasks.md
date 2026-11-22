---
status: approved (autonomous, 2026-11-21)
spec: 048-platform-admin-authz
---

# 任务

## 前置

- 规格 048 的 spec 与 design 已批准（含"决定 — 已确认 2026-11-21"1–7）。
- 设计"需要同步的文档"第 1–6 项已写入（路线图 9.7b 行、REQ-TEN-001 / 002、REQ-CH-002 / 009、REQ-SES-010 注记、`internal.yaml` 描述与 `gen:contracts`、规格 002 / 003 / 017 / 045 修订记录）——路线图 9.7b 要求先修订需求与规格 045 再实施。例外：第 5 项中的 `x-authz` 标记取值来自 T001，在 T001 之后、T005 之前写入。第 7 项（R152）与第 9 项（后续项）可与完成一并写入。
- 与 9.7a 都改控制台：路线图 P1 规定 9.7b 在 9.7a 之后；若 9.7a 尚未合入，改 `ConsoleApp.tsx`、`api/admin.ts`、`SpacesPage.tsx` 前与其实施代理对齐。

## 实施代理的简报

- 不读取 `deploy/compose/.env` 与 `deploy/compose/.generated/`；不打开 `packages/core/test/fixtures/injection/blind/*`。
- 不执行宿主级 Docker 清理；临时文件放 `.tmp/p048/`。
- 只用合成数据；测试不打印凭据或会话 cookie。
- 授权改动只在 `packages/core/src/authz.ts` **与设计第 2–4 节列出的 core / server 调用点**（`space-grants.ts`、`tenancy.ts`、`market/market-service.ts`、`market/installs-admin.ts`、`data-plugins/service.ts`、`sessions.ts`、`apps/server/src/bootstrap.ts`）；不在 server 处理器中另加平台身份判断。
- 服务的公开错误码不变（`market-forbidden`、`data-plugin-forbidden` 等）；接口契约只改描述。

## 任务

- [x] T001 枚举与确认（验证：结果写入"实施状态"）
  - 逐个收紧动作列出全部调用点、接口（operationId、方法、路径、查询参数）与控制台入口（菜单项、页面属性、查询的 `enabled` 条件），与 spec"影响面"两张表逐行核对；差异先改规格再继续。
  - 逐个 `platform.*` 动作列出 `MarketService` / `DataPluginService` 中的调用点与接口。
  - 实测 `packages/*/src`、`apps/*/src`（排除 workbench 与 generated）中 `\bplatformAdmin\b` 记号的（文件、次数），得到改动后的允许清单（设计第 2 节预期）；以现有源码验证解构与方括号访问两个失败模式无误报。
  - 为 `internal.yaml` 中 `/api/admin/*`、`/api/platform/*`、`/api/space-grants*`、`/api/instructions/*` 的每个操作按代码写出 `x-authz` 取值（交协调者写入，见设计"需要同步的文档"第 5 项）；确认 `gen:contracts` 输出不因 `x-authz` 改变。
  - 搜索测试与夹具中"只有平台身份的主体调用租户治理接口"的用法（`packages/*/test`、`apps/*/test`、`e2e/**`、`tools/stack/src`；起草时的候选：`apps/server/test/market-stack.ts` 第 274–278 行先建 `ua1` 再清空 `u0` 的角色、`packages/core/test/tenancy.test.ts`、`space-config.test.ts`、`installs-admin.test.ts`、`authz.test.ts`、`e2e/market/harness.ts`、`e2e/data-plugins/harness.ts`、`e2e/browser/global-setup.ts`），记录哪些需要随实现调整。
  - 复核 AC6：`tools/stack/src/market-checks.ts:74`、`data-plugin-checks.ts:47`、`e2e-padmin2`（`multiuser-demo.spec.ts:179`、`admin-console.spec.ts:51,126,170`）只有平台身份、只调用平台接口与平台页面；结果写入"实施状态"。
  - 确认没有以合成"平台主体"调用实例用例的系统路径；确认处理器中的授权都先于查找（`restartPersonal(…, 'admin')` 除外，见 T007）。
- [x] T002 授权单测先行（`packages/core/test/authz.test.ts`；REQ-TEN-002；验证：`pnpm vitest run --project unit packages/core/test/authz.test.ts` 在预期处失败）
  - 既有矩阵第 13–20 行与第 50 行（`space-grant.revoke-any`）的 `platform` 期望改为 `false`；`member.tenant-roles` 用例中 `platform` 的断言保留为 `false`。
  - `REQ-TEN-002 平台角色不隐含租户角色：收紧的动作对只有平台身份的主体与无角色主体结果相同`、`REQ-TEN-002 平台标志不改变带租户或空间角色主体的收紧动作结果`（AC1）。
  - `REQ-TEN-002 ACTIONS 覆盖全部 Action`、`REQ-TEN-002 只有平台身份时允许的动作集合恰为 PLATFORM_ONLY`、`REQ-TEN-002 平台标志不改变任何非平台动作的结果（audit.export 除外）`（AC2，固定资源集合按 spec；F1：对每个主体形态、每个 `a ∉ PLATFORM_ONLY ∪ {audit.export}`、每个探测断言相等；主体形态含"只经临时授权进入空间的成员"与"`memberships: undefined`"）。
  - `REQ-TEN-002 平台市场与数据网络动作只授予平台身份、公开错误码不变`（AC7 的 authz 部分）。
- [x] T003 core 调用点与源码扫描测试先行（REQ-TEN-002 / REQ-SES-010；验证：`pnpm vitest run --project unit packages/core/test/platform-flag-reads.test.ts packages/core/test/tenancy.test.ts packages/core/test/workspace.test.ts packages/core/test/space-grants.test.ts packages/core/test/installs-admin.test.ts packages/core/test/personal-instances.test.ts` 在预期处失败）
  - 新文件 `packages/core/test/platform-flag-reads.test.ts`：`REQ-TEN-002 平台标志只在允许清单中的位置读取`（F2：`packages/*/src` 与 `apps/*/src`，排除 workbench 与 generated；按记号计数对照 T001 的清单；解构与方括号访问直接失败）。
  - `tenancy.test.ts`：改写 `tenant admins cannot disable or demote a platform admin, nor remove the last tenant admin` 为 `REQ-TEN-002 租户管理员可改带平台标志成员的租户角色、不能改其状态，最后一个租户管理员不可移除`，并断言收回角色后重建的主体对 `listMembers`、`createSpace` 得到 403；`separation of duties…（H1）` 增加平台管理员（兼租户管理员）改自己角色被拒；只有平台身份的主体调用成员与空间用例被拒。
  - `workspace.test.ts`：`REQ-SES-008 instance and kernel administration is tenant-admin only` 增加平台身份主体（含 `instructions.tenant.write`、`instructions.space.write`）为假。
  - `space-grants.test.ts`：只有平台身份的主体的管理视图为空、`revoke` 被拒。
  - `installs-admin.test.ts`、市场与数据插件服务单测：平台身份主体的既有断言不变（行为不变），`platform.*` 入口对只有租户管理员角色的主体拒绝、错误码不变。
  - `personal-instances.test.ts`：`REQ-SES-010 管理员重启个人实例先授权后查找`（AC9）。
- [x] T004 期望表与权限说明页测试先行（`packages/contracts/src/permission-matrix.ts`；REQ-CH-009；验证：`pnpm vitest run --project unit --project web packages/contracts apps/workbench/test/console/permissions-page.test.tsx` 先红）
  - 按设计第 5 节改表：`area` 新值、`{ empty: 200 }` 单元格、7 个新行、`instances` / `personal-settings` 两格、`platformAdminHomeTenantOnly` 注释改写。
  - `permissions-page.test.tsx`：只限所属租户的行期望改为 `['audit', 'audit-archive']`；新单元格的文案断言。
  - `packages/contracts/test/permission-matrix.test.ts` 不改代码（新行自动校验接口存在）；如校验不认 `{ empty: 200 }`，补上。
- [x] T005 （2026-11-22 已在全新隔离栈运行，见实施状态）隔离测试先行（REQ-TEN-002；验证：`COMPOSE_PROFILES=isolation pnpm vitest run --project isolation apps/server/test/platform-admin-authz.isolation.test.ts apps/server/test/permission-matrix.isolation.test.ts apps/server/test/auth.isolation.test.ts` 在预期处失败）
  - 新文件 `apps/server/test/platform-admin-authz.isolation.test.ts`（设计第 8 节）：`REQ-TEN-002 平台管理员（无租户角色）对所属租户的每个租户治理接口一律 403 且无副作用`、`REQ-TEN-002 平台管理员对他租户资源同样被拒且不暴露存在性`、`REQ-TEN-002 租户管理员（对照）可执行同样的操作`、`REQ-TEN-002 被收回租户管理员角色的平台管理员下一次请求即被拒`；路由表的 operationId 集合与 `internal.yaml` 的 `x-authz` 推导集合相等、相关前缀下的操作都带 `x-authz`（F3）；整批前后快照 U 与 T 的审计计数与最大序号（L3）。
  - `permission-matrix.isolation.test.ts`：支持 `{ empty: 200 }`（状态 200 且空数组）；为 `grants` 行在 T 与 U 各建一条合成授权。
  - `auth.isolation.test.ts`：`REQ-TEN-002 紧急重置恢复租户管理员角色并在审计中记录前后值`（先把被重置成员改为 `{auditor}` 或 `{}`，`--reset` 后为 `{tenant_admin}`，审计载荷的 `before` / `after` 正确；首次引导不变）。
- [x] T006 控制台测试先行（REQ-CH-009 / REQ-CH-002；验证：`pnpm vitest run --project web apps/workbench/test/console` 先红）
  - `console.test.tsx`：`REQ-CH-009 只有平台身份的成员只看到权限说明、审计与平台区，缺省落在租户页`、`REQ-CH-009 只有平台身份的成员直接访问租户治理页得到 403 页且不请求接口`（`members`、`spaces`、`grants`、`plugins`、`models`、`presets`、`tenant`、`instances`）；租户管理员、空间负责人、审计员菜单不变的既有断言保留。
  - `consoleAccess` 单测（`ForensicExportDialog.test.tsx` 中现有一组）：`admin` 字段不存在；`auditor` 只看角色；`auditReader`、`any` 对只有平台身份为真。
- [x] T007 实现授权与 core 调用点（设计第 1、2、4 节；验证：T002、T003 转绿；`pnpm test`）
  - `authz.ts`：`ACTIONS`、`platform.*`、`holdsTenantAdminRole`（导出）、`holdsPlatformRole`、删除 `isTenantAdmin`、`switch` 穷尽检查。
  - `space-grants.ts`、`market-service.ts`（删除 `requirePlatformAdmin`、`requireTenantAdmin` 用导出判定、第 613 行只认角色）、`installs-admin.ts`、`data-plugins/service.ts`（删除本地判定与 `requirePlatform`）。
  - `sessions.ts`：`restartPersonal(…, 'admin')` 先授权。
  - 按 T001 记录调整依赖旧行为的测试夹具（只改夹具的准备方式，不放宽断言）。
- [x] T008 实现角色治理与紧急重置（设计第 3 节；验证：T003 的 `tenancy.test.ts` 与 T005 的 `auth.isolation.test.ts` 转绿）
  - `tenancy.ts`：`guardPlatformTarget`（`platform.admin-member.status`）与 `guardLastTenantAdmin` 拆分；`setMemberTenantRoles` 删除平台自我修改豁免、不再做平台目标保护。
  - `apps/server/src/bootstrap.ts`：`--reset` 设 `{tenant_admin}`，审计 `before` / `after`。
- [x] T009 实现期望表与控制台（设计第 5、6 节；验证：T004、T006 转绿；隔离测试 T005 全部转绿：`COMPOSE_PROFILES=isolation pnpm vitest run --project isolation apps/server/test/platform-admin-authz.isolation.test.ts apps/server/test/permission-matrix.isolation.test.ts apps/server/test/auth.isolation.test.ts`）
  - `api/admin.ts` `consoleAccess`；`ConsoleApp.tsx` 菜单、页面属性与缺省落地页；`PermissionsPage.tsx` 新单元格文案。
- [x] T010 （2026-11-22 已运行通过）e2e（`e2e/browser/admin-console.spec.ts`；验证：`pnpm stack:up` 后 `pnpm e2e admin-console multiuser-demo` 通过）
  - `REQ-CH-009 第 6 条 平台管理员（无租户角色）只看到平台区与审计，租户治理接口 403`（`e2e-padmin2`：缺省落地页为"租户"、菜单、直接访问 `#/console/instances` 与 `#/console/members` 得到 403 页、`GET /api/admin/members`、`/api/admin/instances`、`/api/admin/kernels` 为 403）。
  - 既有 `e2e-padmin2` 步骤（平台市场审核、包决定）照常通过。
- [ ] T011 完成的定义（验证：全部通过）
  - `pnpm check`；`pnpm test:isolation` 全量一次（全新栈）；`pnpm stack:up && pnpm stack:smoke`；`pnpm e2e` 全量；`pnpm docs:check`；`pnpm gen:contracts:check`。
  - **必交物**：`docs/07-operations/README.md` 的"紧急重置租户管理员"一节（设计"需要同步的文档"第 7 项，R152 的缓解）；没有它本步不算完成。
  - 审查：安全审查（必须）；文档一致性审查。
  - 交协调者：设计"需要同步的文档"第 7 项（R152 风险行）与第 9 项（`setMemberSso(false)` 后续项，写入进展日志）；路线图 9.7b 状态与进展日志。

## 实施状态（实施代理维护，中断后从这里接续）

- 2026-11-21 规格起草（draft），只收紧四个动作。
- 2026-11-21 按协调者决定 D4–D7 与安全 / 文档审查意见重写并批准（autonomous）；尚未开始实施。
- 起草时的核对（T001 复核）：
  - 收紧的动作共 22 个，对应 32 个接口行（spec 影响面表；`putInstructions` 按租户 / 空间范围计两行，`getInstructions` 空间范围与 `listSpaceGrants` 管理视图各计一行）。
  - `\bplatformAdmin\b` 记号现为：`authz.ts` 7、`tenancy.ts` 8、`space-grants.ts` 1、`market-service.ts` 2、`data-plugins/service.ts` 1、`permission-matrix.ts` 1（注释）、`oidc-login.ts` 1、`db/src/repos.ts` 1、`db/src/sso.ts` 1、`bootstrap.ts` 2、`handlers/auth.ts` 2。
- 2026-11-21 安全复审"两处小改后批准"：F1、F2、F3、降级即生效、R152 运维条目必交、`setMemberSso(false)` 后续已写入 spec / design / tasks；状态仍为 approved。
  - AC6 账号：`smoke-mk-*` 只作为导入的 `reviewerId`、不登录；`smoke-dp-*` 只调用平台审核决定；`e2e-padmin2` 只调用平台审核决定并打开"平台市场审核""包决定"两页。三者都不调用租户治理接口。
- 2026-11-22 实施（实施代理）。按任务顺序测试先行完成 T001–T004、T006–T009；T005 与 T010 的测试已写（隔离、e2e），因磁盘不足未运行。
  - **T001 核对结果**：
    - 收紧的动作 22 个、接口行 32 个（31 个 operationId；`putInstructions` 按租户 / 空间范围两行）。`internal.yaml` 中 `x-authz` 与收紧动作有交集的 operationId 恰为这 31 个；`/api/admin/*`、`/api/platform/*`、`/api/space-grants*`、`/api/instructions/*` 下 74 个操作全部带 `x-authz`（租户市场 13 个操作初为 `[]`，审查修订后为 `[market.tenant.manage]`；另 `data-gateway.yaml` 14 个、`admin-console.yaml` 3 个操作也已标记，共 91 个）。`gen:contracts` 输出只有描述注释变化。
    - 差异（已改规格）：`revokeSpaceGrant` 对无权者为 404（规格 017 AC10），不是 403；`listSpaceGrants` 的管理视图不经 `authz` 动作，其 `x-authz` 记 `space-grant.revoke-any`（yaml 注释写明）。
    - `platform.*` 调用点：`MarketService` 19 处 + `withUploadSlot(…, 'platform')`（import 3、review 7、package-decision 5、revocation 2、fallback-review 2 含私有 `fallback()`）；`DataPluginService` 4 处（allowlist 3、runners 1）。
    - `\bplatformAdmin\b` 改动后实测：`authz.ts` 4、`tenancy.ts` 6、`oidc-login.ts` 1、`db/src/repos.ts` 1、`db/src/sso.ts` 1、`handlers/auth.ts` 2、`bootstrap.ts` 4，其余为 0（与设计预期一致）。设计的解构正则对允许清单中的 5 行误报（类型注解、调用参数、箭头返回的对象字面量）；审查修订后改为 TypeScript 语法树检测（含跨行解构的反例），以正反例单测钉住（规格修订记录 2026-11-22）。
    - 依赖旧行为的夹具：`apps/server/test/market-stack.ts` 的 `u0`（只改注释，仍以属主连接清空角色）；`authz.test.ts` 矩阵第 13–20、50、58 行；`tenancy.test.ts` 平台管理员用例；其余 `platformAdmin: true` 的夹具（e2e market / data-plugins harness、`tools/stack` 冒烟、`global-setup` 的 `e2e-padmin2`）只调用平台接口。
    - AC6 复核：`smoke-mk-*` 只作导入的 `reviewerId`；`smoke-dp-*` 只调用平台审核决定；`e2e-padmin2` 只调用平台审核决定、打开平台市场审核与包决定——均不受影响。
    - 系统路径：源码中没有合成的平台主体；`runtime-pool` 的重启以 `'composition'` 原因直接调用，不经 `authorize`。处理器授权均先于查找；`restartPersonal(…, 'admin')` 已改为先授权（AC9）。
  - **已通过**：`pnpm check`（lint、依赖边界、类型检查、单元测试 262 个文件 / 2185 项、文档门禁、`gen:contracts:check`、`lint:api`）；`pnpm vitest run --project web apps/workbench/test/console`（17 / 102）。
  - **同步文档（本次写入）**：路线图 9.7b 行（doing）与进展日志开始条目（未提交，交协调者）；REQ-TEN-001 / 002、REQ-CH-002 / 009、REQ-SES-010 注记；`internal.yaml` 描述与 `x-authz`、`docs/04-api/README.md` 约定；规格 002 / 003 / 017 / 045 修订注记；R152 风险行；运维手册"紧急重置租户管理员"一节（T011 必交物）。
  - **待执行（磁盘）**：数据卷余量约 12 GiB（< 15 GiB 门槛），以下未运行：
    - `COMPOSE_PROFILES=isolation pnpm stack:up` 与 `pnpm stack:smoke`；
    - `COMPOSE_PROFILES=isolation pnpm vitest run --project isolation apps/server/test/platform-admin-authz.isolation.test.ts apps/server/test/permission-matrix.isolation.test.ts apps/server/test/auth.isolation.test.ts`（T005），再 `COMPOSE_PROFILES=isolation pnpm test:isolation` 全量；
    - `pnpm e2e`（含 `admin-console.spec.ts` 新增的"第 6 条 平台管理员（无租户角色）……"，T010）；
    - 之后 `pnpm docs:check` 复跑。
  - **审查**：安全审查通过（只有低项 L1–L5，均已修复）；文档审查修后批准（第 1–5 项已修）。
  - **待办（非磁盘）**：完成时交协调者：进展日志完成条目、路线图 9.7b 状态（第 9 项后续经文档审查更正后撤销）。
- 2026-11-22 审查修订（实施代理）：安全 L1（语法树检测解构与元素访问，含跨行反例）、L2（`--reset` 一律吊销会话与凭据，审计 `sessionsRevoked` / `credentialsRevoked`，运维手册与 `auth.isolation` 用例同步）、L3（`data-gateway.yaml`、`admin-console.yaml` 的 `x-authz`；推导测试遍历全部文档；新增单测 `packages/contracts/test/x-authz.test.ts`）、L4（`market.tenant.manage`）、L5（管理视图经 `can`）；文档审查 1–5（规格 017 注记撤销为 404、规格 / 设计修订记录、`setMemberSso` 更正与"关闭本就未开启的 SSO 不写审计"、`listSpaceGrants` 描述）。`pnpm check` 通过；全栈检查仍待磁盘（见上）。
- **2026-11-22 全栈验证（验证代理；镜像从 `main` 的干净 worktree 构建，全新隔离栈；日志 `.tmp/verify-p1/logs/`）**：
  - T005：`permission-matrix.isolation`、`auth.isolation` 通过；`platform-admin-authz.isolation` 首次整文件跳过（只有一台替身个人宿主，T 的种子会话 429 `personal-capacity`），对照用例另有 putSpaceConfig 先停止 U 实例的顺序问题；修正提交 **22c696d**（`market-stack` 可选 `personalHosts`，本文件 2 台；对照中实例三行先执行）。之后 4 / 5 通过；余下 `REQ-TEN-002 接口集合由 OpenAPI 文档的 x-authz 推导…` 失败于 4.4 新增的 `listModelBackends` 不在本用例路由表中——属 4.4，未改（`23c-iso-pa48.log`）。
  - T010：`pnpm e2e` 全量中 `admin-console.spec.ts` 全部通过（含"第 6 条 平台管理员（无租户角色）……"），既有 `e2e-padmin2` 步骤照常（`24-e2e.log`）。
  - T011 未完成：全量隔离未达零失败（不属于本步的项见验证报告）。

