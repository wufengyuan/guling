---
status: approved (autonomous, 2026-11-21)
spec: 048-platform-admin-authz
requirements: [REQ-TEN-001, REQ-TEN-002, REQ-CH-002, REQ-CH-009, REQ-SES-010]
roadmap-step: 9.7b
---

# 收紧平台管理员权限：平台角色不隐含任何租户角色

## 目标

`packages/core/src/authz.ts` 以 `isTenantAdmin(p)`（`p.platformAdmin || 租户管理员`）判定一批租户治理动作，使**没有租户管理员角色的平台管理员**在其所属租户内也能管理成员与角色、空间与空间成员、保留期、模型目录与出域开关、空间配置、实例与名额、空间内核版本、租户级与空间级指令，并撤销任何访问授权。`authz.ts` 之外还有三处直接读 `p.platformAdmin` 放行（`space-grants.ts` 的管理视图、`tenancy.ts` 对平台管理员"修改自己的租户角色"的豁免、`market-service.ts` 的审核人 id 可见性）。

这与原设计不一致——规格 003 设计写的是"authz 新增 `instance.list`、`instance.restart`、`space.kernel`，仅 tenant_admin"，`docs/04-api/openapi/internal.yaml` 的成员、空间、实例等接口描述也写"租户管理员"；偏差来自共用判定把平台管理员一并算入。规格 045 安全审查 L4（进展日志 2026-11-21）指出：平台管理员是平台运维身份，这些是租户治理接口，权限说明页只能以"允许（只限所属租户）"标注这一偏差。

本规格按协调者决定 D4（"决定"一节）：**平台角色从不隐含租户角色**。下列"收紧的动作"只授予它们原有的租户角色或空间角色；平台管理员需要时，由该租户的租户管理员为其授予租户管理员角色（写 `member.tenant-roles` 审计）。同时具有平台管理员与租户管理员两种角色的成员（如引导创建的 `root`）不受影响。只属于平台的动作（D5）保留，并在 `authz.ts` 中以命名的 `platform.*` 动作表达，不再散落在服务中；`audit.read` 是唯一一个仍对平台身份放行的租户接口，作为写明的例外（D6）。

完成标准（路线图 9.7b，按 D4 扩大，见"需要同步的文档"第 1 项）：授权单测与隔离测试证明不是该租户租户管理员的平台管理员对该租户的全部收紧动作被拒；只有平台身份时允许的动作集合恰为 `PLATFORM_ONLY`；权限说明页与期望表一致；`pnpm test:isolation`、`pnpm stack:smoke`、`pnpm e2e` 通过。

依据：REQ-TEN-001（租户与空间模型）、REQ-TEN-002（角色与 RBAC）、REQ-CH-002 / REQ-CH-009（管理控制台）、REQ-SES-010 第 8 条（个人实例由租户管理员停止）；[规格 045](../045-admin-console/spec.md)（权限期望表 `packages/contracts/src/permission-matrix.ts`，设计 2.7）；[规格 003](../003-runtime-sessions/design.md)"实例管理接口"一行；[规格 002](../002-tenancy-identity/spec.md) AC5b（租户开通）；[规格 018](../018-audit-archive-forensics/spec.md) 与 [ADR-0023](../../docs/02-architecture/adr/0023-signed-checkpoints-worm-archive.md)（审计职责分离）；[ADR-0047](../../docs/02-architecture/adr/0047-plugin-markets-review-install-scope-supply-chain.md)（平台市场、兜底审核）；宪章第 4 条"拿不准就拒绝"。

## 影响面

### 收紧的动作 → 用例 → 接口

改动后每个动作的判定 = 原判定去掉 `p.platformAdmin` 一项（租户管理员角色改由 `holdsTenantAdminRole(p)` 判定）；其余项（审计员、空间负责人等）不变。

| 动作 | 改动后授予 | 用例（core） | 接口（operationId，`internal.yaml`） | 控制台入口 |
|---|---|---|---|---|
| `member.list` | 租户管理员、审计员 | `TenancyService.listMembers` | `listMembers` | 成员页；空间成员抽屉的"全部成员"选择 |
| `member.create` | 租户管理员 | `createMember` | `createMember` | 成员页"新建成员" |
| `member.status` | 租户管理员 | `setMemberStatus` | `setMemberStatus` | 成员页"停用 / 启用" |
| `member.sso` | 租户管理员 | `setMemberSso` | `setMemberSso` | 成员页"单位账号登录" |
| `member.tenant-roles` | 租户管理员（只能授予 `TENANT_ROLES`） | `createMember`（带角色）、`setMemberTenantRoles` | `createMember`、`setMemberTenantRoles` | 成员页"租户角色" |
| `space.list-all` | 租户管理员 | `listSpaces` | `listSpaces` | 空间页、连接器插件页与 Agent 审核页的空间选择 |
| `space.create` | 租户管理员 | `createSpace` | `createSpace` | 空间页"新建空间" |
| `space.status` | 租户管理员 | `setSpaceStatus` | `setSpaceStatus` | 空间页"停用 / 启用" |
| `space.update` | 租户管理员、本空间负责人 | `ConsoleService.putSpaceConfig` | `putSpaceConfig` | 空间页"配置" |
| `space.members.read` | 租户管理员、本空间负责人、审计员 | `listSpaceMembers` | `listSpaceMembers` | 空间页"成员" |
| `space.members.manage` | 租户管理员、本空间负责人 | `putSpaceMember` | `putSpaceMember` | 空间页"成员" |
| `tenant.retention.read` | 租户管理员、审计员 | `ArchiveConsole.getRetention` | `getTenantRetention` | 租户设置页；审计页的保留期显示（审计员） |
| `tenant.retention.write` | 租户管理员 | `setRetention` | `setTenantRetention` | 租户设置页 |
| `model.list` | 租户管理员、任一空间的负责人 | `listModels`、`getEgress` | `listModels`、`getTenantEgress` | 模型目录页；租户设置页出域开关 |
| `model.manage` | 租户管理员 | `putModel`、`removeModel`、`setEgress`、`putSpaceConfig`（把模型路由改到可能出域的模型时） | `putModel`、`deleteModel`、`setTenantEgress`、`putSpaceConfig` | 模型目录页（`canManage`）；租户设置页 |
| `space.config.read` | 租户管理员、本空间负责人、审计员 | `getSpaceConfig` | `getSpaceConfig` | 空间页"配置" |
| `instance.list` | 租户管理员 | 处理器 `listInstances`、`listKernels` | `listInstances`、`listKernels` | 个人实例与名额页；空间页"内核版本"列的选项 |
| `instance.restart` | 租户管理员 | `SessionService.restartInstance`、`restartPersonal(…, 'admin')`、`stopPersonalInstance`；处理器 `resetInstanceWorkspace`、`get/setTenantPersonalSettings` | `restartInstance`、`stopInstance`、`resetInstanceWorkspace`、`getTenantPersonalSettings`、`setTenantPersonalSettings` | 个人实例与名额页（重启、停止、名额与设置）；工作区重置只有接口 |
| `space.kernel` | 租户管理员 | `SessionService.assertKernelVersion`、`TenancyService.setSpaceKernel` | `setSpaceKernel` | 空间页"内核版本"下拉 |
| `instructions.tenant.write` | 租户管理员 | `InstructionService.put`（`scope = 'tenant'`） | `putInstructions`（租户范围） | 无（只有接口） |
| `instructions.space.write` | 租户管理员、本空间负责人 | `InstructionService.put`（`scope = 'space'`）；`get` 读取自己不在其中的空间的指令时也经此动作 | `putInstructions`（空间范围）、`getInstructions`（空间范围、调用者不是该空间成员） | 无（只有接口） |
| `space-grant.revoke-any` | 租户管理员、本空间负责人 | `SpaceGrantService.revoke` | `revokeSpaceGrant` | 访问授权页"撤销" |
| （`authz.ts` 之外，M1）访问授权管理视图 | 租户管理员（全部）、空间负责人（所负责的空间） | `SpaceGrantService.list(…, 'managed')`（`space-grants.ts` 约第 256 行） | `listSpaceGrants`（`view=managed`）：平台身份由"全部"变为空列表（200，不是 403；既有行为） | 访问授权页 |

成员本人的接口（`listMyInstances`、`restartMyInstance`、`exportMyWorkspace`、`resetMyWorkspace`、`requestSpaceGrant`、自己发起的授权撤销与理由读取）不经这些动作，不受影响。租户级指令的读取（本租户成员可读）不受影响。

### 保留给平台身份的动作（`PLATFORM_ONLY`）

| 动作 | 用例 | 接口 | 控制台 |
|---|---|---|---|
| `tenant.list`、`tenant.create`（名称不变） | `TenancyService.listTenants`、`createTenant` | `listTenants`、`createTenant` | 平台 › 租户 |
| `platform.market.import` | `MarketService.importPlatformArchive`、`importRegistryRecords`、`registerVulndbImport`、`withUploadSlot(…, 'platform')` | `importPlatformArchive`、`importRegistryRecords`、`registerVulndbImport` | 无（命令行 `market:import` / `registry-import` / `market:vulndb`） |
| `platform.market.review` | `listPlatformVersions`、`getPlatformVersion`、`getPlatformVersionFile`、`assignPlatformReviewer`（改派）、`decidePlatformVersion`、`recheckPlatformVersion`、`withdrawPlatformVersion` | `listPlatformMarketVersions`、`getPlatformMarketVersion`、`getPlatformMarketVersionFile`、`assignPlatformMarketReviewer`、`decidePlatformMarketVersion`、`recheckPlatformMarketVersion`、`withdrawPlatformMarketVersion` | 平台 › 平台市场审核 |
| `platform.market.package-decision` | `listPackageRequests`、`listPackageDecisions`、`createPackageDecision`、`confirmPackageDecision`（第二人确认）、`revokePackageDecision` | 同名 5 个接口 | 平台 › 包决定 |
| `platform.market.revocation` | `listRevocationRequests`、`resolveRevocationRequest` | 同名 2 个接口 | 平台 › 撤回请求 |
| `platform.market.fallback-review` | `listFallbackReviews`、`getFallbackReview`、`getFallbackReviewFile`、`decideFallbackReview`（ADR-0047，两条审计链都记） | `listFallbackReviews`、`getFallbackReview`、`getFallbackReviewFile`、`decideFallbackReview` | 平台 › 兜底审核 |
| `platform.data.allowlist` | `DataPluginService.listAllowlist`、`createAllowlistEntry`、`deleteAllowlistEntry` | `listDataAllowlist`、`createDataAllowlistEntry`、`deleteDataAllowlistEntry`（`data-gateway.yaml`） | 平台 › 数据源允许清单 |
| `platform.data.runners` | `DataPluginService.listRunners` | `listDataRunners`（`data-gateway.yaml`） | 平台 › 数据插件运行器 |
| `platform.admin-member.status` | `TenancyService.setMemberStatus` 中对带平台标志的成员的保护（原 `guardAdminChange` 第一行） | `setMemberStatus`（同时要求 `member.status`，即实际需要两种角色） | 成员页 |
| `audit.read`（例外，D6） | `ConsoleService.searchAudit`、`verifyAudit`；`ArchiveConsole.verifyAudit`、`archiveStatus` | `searchAudit`、`verifyAudit`、`getAuditArchive` | 其他 › 审计 |

`platform.*` 动作的判定都只看平台标志（`holdsPlatformRole(p)`），与租户角色无关；服务保留各自的公开错误码（`market-forbidden`、`data-plugin-forbidden`），只是判定改经 `authz.can`。

### 控制台

- **`consoleAccess`**（`apps/workbench/src/api/admin.ts`）：删除 `admin`（平台或租户管理员）字段，原用处一律改用 `tenantAdmin`（只看角色）；`auditor` 改为只看审计员角色，新增 `auditReader`（审计员角色或平台身份，对应 `audit.read`）；`platform` 保持只看平台标志；`any = tenantAdmin || 负责任一空间 || auditor || platform`，不再经 `audit.read` 间接包含平台身份。
- **菜单**：成员、空间（全部空间）、访问授权、连接器插件、模型目录、Agent 审核、租户设置、个人实例与名额，原按 `access.admin` 的一律按 `access.tenantAdmin`（负责空间者的既有入口不变）；"审计"按 `auditReader`；"权限说明"按 `tenantAdmin || 负责空间 || auditor || platform`。
- **页面属性**：`SpacesPage`、`PluginsPage`、`PresetsPage` 的 `isAdmin` 与 `ModelsPage` 的 `canManage` 由 `ConsoleApp` 传 `access.tenantAdmin`；`SpacesPage` 的 `kernels` 查询与"内核版本"列随之只对租户管理员。
- **缺省落地页**：只有平台身份（无租户角色、不负责任何空间）的成员打开 `#/console` 落在"平台 › 租户"；其他成员仍落在第一组的第一项。
- **权限说明页**（期望表）：新增成员、空间、访问授权、模型目录、保留期、可选内核版本、审计归档 7 行，平台管理员格均为 403（访问授权为"200、空列表"，审计归档为允许）；`instances`、`personal-settings` 两行平台管理员格改为 403；"只限所属租户"只保留在审计检索与审计归档两行。

## 用户故事

- 作为租户（医院）的管理员，我希望只有本租户的租户管理员能管理成员与角色、空间、模型与出域、保留期、实例与内核版本、指令和访问授权，以便平台运维账号不能单凭平台身份改动我们的组织与运行环境。
- 作为平台管理员，我需要这些操作时，应由租户为我授予租户管理员角色（留下审计），而不是默认拥有；我也不能给自己授予该角色。
- 作为平台管理员，我照常开通租户、审核平台市场、处理包决定与撤回请求、做兜底审核、维护数据源允许清单与查看数据插件运行器，并在所属租户检索审计。

## 验收标准

- **AC1 授权判定（全部收紧动作）**：对影响面表中每个收紧动作 `a` 与固定资源集合中的每个 `r`，`can(只有平台身份, a, r) === can(无任何角色, a, r)`（均为假）；对每个主体形态 `X`（见 AC2），`can(X + 平台标志, a, r) === can(X, a, r)`。`isTenantAdmin` 从 `authz.ts` 删除，导出唯一的角色判定 `holdsTenantAdminRole`。
  - 测试（`packages/core/test/authz.test.ts`）：`REQ-TEN-002 平台角色不隐含租户角色：收紧的动作对只有平台身份的主体与无角色主体结果相同`；第二项由 AC2 的 `REQ-TEN-002 平台标志不改变任何非平台动作的结果（audit.export 除外）` 覆盖；既有矩阵第 13–20 行与第 50 行（`space-grant.revoke-any`）的 `platform` 期望改为 `false`。
  - `packages/core/test/workspace.test.ts` 的 `REQ-SES-008 instance and kernel administration is tenant-admin only` 增加平台身份主体（含 `instructions.tenant.write`、`instructions.space.write`）为假的断言。
- **AC2 失败即拒绝的固定清单**：`authz.ts` 导出运行时数组 `ACTIONS`（`Action` 由它导出，`can` 的 `switch` 以 `never` 检查穷尽）。以固定资源集合 `{}`、`{spaceId:'s1'}`、`{spaceId:'s2'}`、`{grantTenantRoles:[]}`、`{grantTenantRoles:['tenant_admin']}`、`{ownerMemberId:<本人>}`、`{ownerMemberId:'other'}` 探测：
  - 对每个 `a ∉ PLATFORM_ONLY`，`can(只有平台身份, a, r) === can(无任何角色, a, r)`；
  - `PLATFORM_ONLY` 恰为 `{tenant.list, tenant.create, audit.read}` ∪ 全部 `platform.*`（`platform.market.import`、`platform.market.review`、`platform.market.package-decision`、`platform.market.revocation`、`platform.market.fallback-review`、`platform.data.allowlist`、`platform.data.runners`、`platform.admin-member.status`），写为测试中的常量；对其中每个动作，只有平台身份为真、无角色为假；
  - **平台标志不改变任何非平台动作（安全复审 F1）**：对每个主体形态 `X`、每个 `a ∉ PLATFORM_ONLY ∪ {audit.export}` 与每个探测资源 `r`，`can(X + 平台标志, a, r) === can(X, a, r)`（相等，不只是"不收回"）。主体形态：无角色、租户管理员、审计员、空间负责人（正式成员）、空间成员、租户管理员 + 空间负责人、**只经临时授权进入空间的成员**（`spaceRoles` 含 `s1` 的授权角色，`memberships` 不含 `s1`，`spaceGrants` 含 `s1`）、**`memberships: undefined` 的主体**（`spaceRoles` 含 `s1` 的 `space_owner`）。
  - `audit.export`：加上平台标志只可能把真变为假、从不把假变为真（规格 018 AC8）。
  - 今后新增动作若默认放行平台身份，此测试失败，须显式改常量并在规格中说明。
  - 测试：`REQ-TEN-002 只有平台身份时允许的动作集合恰为 PLATFORM_ONLY`、`REQ-TEN-002 平台标志不改变任何非平台动作的结果（audit.export 除外）`、`REQ-TEN-002 ACTIONS 覆盖全部 Action`。
- **AC3 服务端拒绝（隔离）**：在真实数据库与服务端上，平台管理员 `u0`（租户 U，无租户角色）对影响面表"收紧的动作"中的**每个接口**逐一调用（表驱动，一个接口一行），全部得到 **403**（`getInstructions` / `putInstructions` 的租户范围对他租户 id 为 404，沿用"他租户不存在"；`listSpaceGrants?view=managed` 为 200 且空列表；`revokeSpaceGrant` 为 404——规格 017 AC10 对一切无权撤销者回答 404、不暴露存在性，T001 核对后写入），并且：
  - **无副作用**：在整批调用前后，以属主连接读取租户 U 与租户 T 的审计事件数与最大序号，两者都不变（同时捕获 `actor:'system'` 的伴随事件，如 `workspace.reset-notified`）；成员、空间、空间成员、空间配置修订号、模型目录与出域开关、保留期、名额设置、空间内核版本、租户与空间指令、实例状态、访问授权状态逐项回读不变；
  - **无成功审计**：上述审计计数不变即蕴含没有该操作的成功审计；
  - **不暴露存在性**：以租户 T 的真实资源 id（成员、空间、实例、授权、模型名）与随机 UUID 各调用一次，状态码与错误码相同；
  - **对照**：U 的租户管理员 `ua1` 对同样请求成功（2xx；破坏性操作对合成对象执行，名额设置写回原值）。
  - **路由集合由接口文档推导（安全复审 F3）**：`internal.yaml` 每个操作已有 `x-req`；本规格为每个操作增加 `x-authz: [<动作>…]`（列出处理器与用例经过的 `authz` 动作，无授权动作的写 `[]`）。测试从 `internal.yaml` 读取 `x-authz` 与收紧动作集合有交集的全部 operationId，断言它恰等于测试路由表的 operationId 集合；同一测试另断言 `internal.yaml` 中每个 `/api/admin/*`、`/api/platform/*`、`/api/space-grants*`、`/api/instructions/*` 操作都带 `x-authz`（缺标记即失败）。剩余风险（已接受）：`x-authz` 由人维护，可能与代码不一致——由 T001 的逐项核对与安全审查兜底，且 AC2 的单元测试不依赖它。
  - 测试（新文件 `apps/server/test/platform-admin-authz.isolation.test.ts`）：`REQ-TEN-002 平台管理员（无租户角色）对所属租户的每个租户治理接口一律 403 且无副作用`、`REQ-TEN-002 平台管理员对他租户资源同样被拒且不暴露存在性`、`REQ-TEN-002 租户管理员（对照）可执行同样的操作`。
- **AC4 权限说明页与期望表一致**：期望表按"控制台"一节修改；`permission-matrix.isolation.test.ts` 逐格断言确切状态码通过（含新的"200、空列表"格）；`permissions-page.test.tsx` 中"只限所属租户"的行恰为 `['audit', 'audit-archive']`。
  - 测试：`REQ-CH-009 权限说明表与服务端授权期望表一致`、`REQ-CH-009 平台管理员在租户接口上的允许格标明只限所属租户（规格 045 安全审查 L4）`（期望改为 `['audit', 'audit-archive']`）、`REQ-CH-009 权限说明表的每一格写明确切状态码且接口存在`。
- **AC5 控制台不提供无权操作**：只有平台身份的成员的菜单恰为"成员与权限 › 权限说明""其他 › 审计"与"平台"区全部项；缺省落地页为"平台 › 租户"；直接访问 `#/console/members`、`spaces`、`grants`、`plugins`、`models`、`presets`、`tenant`、`instances` 得到既有的 403 页，且不发出对应的 `/api/admin/*` 请求。租户管理员、空间负责人、审计员的菜单不变。
  - 测试（`apps/workbench/test/console/console.test.tsx`）：`REQ-CH-009 只有平台身份的成员只看到权限说明、审计与平台区，缺省落在租户页`、`REQ-CH-009 只有平台身份的成员直接访问租户治理页得到 403 页且不请求接口`；`consoleAccess` 单测（现与导出对话框测试同在 `apps/workbench/test/console/ForensicExportDialog.test.tsx`）：`admin` 字段不存在、`any` 对只有平台身份为真且不依赖 `auditReader`；`permissions-page.test.tsx` 按 AC4 修改。
  - e2e（`e2e/browser/admin-console.spec.ts`）：`REQ-CH-009 第 6 条 平台管理员（无租户角色）只看到平台区与审计，租户治理接口 403`（`e2e-padmin2`：落地页、菜单、直接访问 `#/console/instances` 与 `#/console/members` 得到 403 页、`GET /api/admin/members`、`/api/admin/instances`、`/api/admin/kernels` 为 403）。
- **AC6 既有流程不退化**：以下账号经核对（起草时逐行读过，T001 复核并记录）**只有平台身份、只调用平台接口与平台页面**，不受本规格影响：
  - `tools/stack/src/market-checks.ts:74` 的合成审核人 `smoke-mk-*`：只作为平台导入的 `reviewerId`，本身不登录调用任何接口；
  - `tools/stack/src/data-plugin-checks.ts:47` 的 `smoke-dp-*`：只调用 `POST /api/platform/market/versions/{id}/decision`；
  - `e2e-padmin2`：`multiuser-demo.spec.ts:179` 打开"平台市场审核"并批准；`admin-console.spec.ts:51` 调用平台审核决定，`:126`、`:170` 打开"包决定"并提交（`POST /api/platform/market/package-decisions`）。它们经 `openConsole` 进入控制台，依赖 `access.any`——本规格让 `any` 显式包含 `platform`。
  
  引导管理员（平台 + 租户管理员）与 e2e 的 `root`、`e2e-admin`、`admin2`，冒烟与基准使用的管理员账号都带租户管理员角色，照常使用成员、空间、实例、内核、名额、模型等接口。`pnpm stack:smoke` 与 `pnpm e2e`（全量）通过。
- **AC7 `authz.ts` 之外的平台判定（M1）**：
  - `space-grants.ts` 管理视图的"全部"只认 `holdsTenantAdminRole`；`tenancy.ts` 删除平台管理员修改自己租户角色的豁免；`market-service.ts` 中审核人 id 的可见性只认租户管理员角色；`MarketService.requirePlatformAdmin` 与 `DataPluginService.requirePlatform` 删除，改经 `can(p, 'platform.…')`；`data-plugins/service.ts`、`market-service.ts`（`requireTenantAdmin`）、`installs-admin.ts` 的本地租户管理员判定改用导出的 `holdsTenantAdminRole`。
  - 源码扫描测试（安全复审 F2）遍历 `packages/*/src` 与 `apps/*/src` 的 `.ts`（排除 `apps/workbench` 与任何 `generated` 目录），按文件统计 `\bplatformAdmin\b` **记号**的出现次数（含类型声明、对象字面量键、属性读取与注释），与（文件、次数）允许清单逐项相等（多一处、少一处、清单外的文件出现都失败）。另有不看清单、出现即失败的模式：解构（`{ … platformAdmin … } =`、函数参数解构）与方括号访问（`['platformAdmin']`、`["platformAdmin"]`）。改动后的预期清单（T001 实测为准，写入测试常量）：`packages/core/src/authz.ts` 4（接口字段；`isPrivileged` 的参数类型与读取；`holdsPlatformRole`）、`packages/core/src/tenancy.ts` 6（`Member` 字段；构造主体的键与读取；带平台标志成员的状态保护；改角色时 `isPrivileged` 参数的键与读取）、`packages/core/src/oidc-login.ts` 1（类型字段）、`packages/db/src/repos.ts` 1、`packages/db/src/sso.ts` 1（行映射的键）、`apps/server/src/handlers/auth.ts` 2（`memberDto` 的键与读取）、`apps/server/src/bootstrap.ts` 4（引导与紧急重置审计载荷的键）；`space-grants.ts`、`market-service.ts`、`data-plugins/service.ts`、`packages/contracts/src/permission-matrix.ts`（注释改写后）为 0。
  - 测试：`REQ-TEN-002 平台标志只在允许清单中的位置读取`（`packages/core/test/platform-flag-reads.test.ts`，新）；`REQ-TEN-002 平台市场与数据网络动作只授予平台身份、公开错误码不变`（`packages/core/test/authz.test.ts` 与既有 `market-service`、`data-plugins` 单测各一处断言）；`packages/core/test/space-grants.test.ts`、`installs-admin.test.ts` 增加平台身份主体的断言。
- **AC8 角色治理与紧急重置（D7）**：
  - 租户管理员可以修改带平台标志成员的**租户角色**（写 `member.tenant-roles` 审计；"不能移除最后一个租户管理员"仍生效）；不能修改其**状态**（403，`platform.admin-member.status`）；平台标志从不经接口修改（既有）。
  - 任何人不能修改自己的租户角色，平台管理员也不例外（只有平台身份的成员本就没有 `member.tenant-roles`；兼有租户管理员角色的平台管理员也不能改自己的）。
  - `pnpm guling:bootstrap --reset` 把被重置成员的 `tenant_roles` 设为 `{tenant_admin}`（去掉审计员，保持职责分离），`member.break-glass-reset` 审计载荷记录 `before`（`tenantRoles`、`platformAdmin`、`status`）与 `after`。首次引导（新租户首个管理员）不变。
  - 被收回租户管理员角色的平台管理员，下一次请求即被拒绝租户治理动作（主体按请求从数据库重建）。
  - 测试：`packages/core/test/tenancy.test.ts` 改写 `tenant admins cannot disable or demote a platform admin, nor remove the last tenant admin` 为 `REQ-TEN-002 租户管理员可改带平台标志成员的租户角色、不能改其状态，最后一个租户管理员不可移除`，并在其中断言：收回角色后以服务重建该成员的主体，`listMembers` 与 `createSpace` 得到 403；`platform-admin-authz.isolation.test.ts` 新增 `REQ-TEN-002 被收回租户管理员角色的平台管理员下一次请求即被拒`（HTTP：`ua1` 收回后，该成员同一会话的下一次 `GET /api/admin/members` 为 403）；`separation of duties…（H1）` 增加平台管理员改自己角色被拒；`apps/server/test/auth.isolation.test.ts` 新增 `REQ-TEN-002 紧急重置恢复租户管理员角色并在审计中记录前后值`。
- **AC9 授权先于查找（L4）**：`restartPersonal(…, 'admin')` 先 `authorize('instance.restart')` 再查找实例；对他租户与不存在的实例 id，无权主体得到相同的 403。
  - 测试：`packages/core/test/personal-instances.test.ts` 新增 `REQ-SES-010 管理员重启个人实例先授权后查找`。

## 边界情况

- **平台管理员同时是租户管理员**：允许（判定只看租户管理员角色）。
- **平台管理员被授予后又撤销租户管理员角色**：下一请求即被拒（主体按请求从数据库构造）。
- **自我授予不可能（设计如此）**：只有平台身份的成员没有 `member.tenant-roles`，自我修改的豁免也已删除；平台身份需要租户权限只能由该租户的另一名租户管理员授予，或经属主连接的紧急重置（审计）。
- **租户开通不变**：平台管理员经 `createTenant` 创建租户（`tenant.create`）；新租户的首个管理员仍由 `pnpm guling:bootstrap` 以属主连接创建（规格 002 AC5b），带 `{tenant_admin}` 与平台标志；本规格不改该流程，也不新增"平台管理员在他租户建首个管理员"的接口。
- **租户只剩无法行使的租户管理员**（被停用、锁定或遗失凭据）：此前平台管理员可凭平台身份代为操作；收紧后只能用紧急重置（`--reset`，审计、恢复 `{tenant_admin}`）。登记为新风险 R152（见"需要同步的文档"第 7 项）；运维手册中的紧急重置条目是 T011 的必交物。
- **关闭带平台标志成员的单位账号登录（文档审查更正 2026-11-22）**：带平台标志的成员不可能开启 SSO（迁移 0014 的触发器 `members_privileged_no_sso`），`setMemberSso(false)` 对其不改变任何东西、不吊销会话，因此不能借此强制平台管理员下线。实施时让"关闭本就未开启的 SSO"不再写 false→false 的审计行（`switchSsoOff` 在 `!before && !cleared` 时直接返回；`REQ-TEN-003 关闭本就未开启的单位账号登录不改变任何东西、不写审计（规格 048 文档审查）`）。原"已知缺口"与进展日志后续项撤销。
- **审计员兼平台管理员**：`audit.read` 不变；`audit.export` 仍拒绝（规格 018 AC8）；收紧的动作中审计员原有的读取（成员列表、空间成员、空间配置、保留期）照常。
- **空间负责人兼平台管理员**：只对自己负责的空间有原有权限；平台标志不扩大到其他空间。
- **系统路径**：空闲回收、组合变化触发的重启、恢复监听等内部路径不经 `authorize`（`runtime-pool` 以 `'composition'` 等原因直接调用），不受影响；T001 以搜索确认没有以合成"平台主体"调用这些用例的系统代码（起草时搜索：源码中不存在 `platformAdmin: true` 的合成主体）。
- **拒绝的顺序**：授权先于查找（`setSpaceKernel` 先 `assertKernelVersion` 授权再校验版本；工作区重置先授权再查实例；`restartPersonal(…, 'admin')` 按 AC9 改为先授权），不存在"404 与 403 区分存在性"的旁路；指令对非本租户的 `scopeId` 维持 404（既有，先于授权，与随机 id 相同）。
- **拒绝不写审计**：所有收紧路径的拒绝都在写入之前抛出，不写拒绝审计——与现有全部授权拒绝一致，可接受。

## 不做

- 不给平台身份新增任何跨租户的租户治理接口，也不新增"平台运维代管"模式；平台人员需要租户权限时由租户授予租户管理员角色。
- 不改 `audit.read` 的授予（D6：规格 018 / ADR-0023 的职责分离设计让平台管理员可读其所属租户的审计），只把它写成 `PLATFORM_ONLY` 中命名的例外。
- 不改 `isPrivileged`：它是限制（特权成员不能开启单位账号登录、改角色时关闭 SSO），不是授予。
- 不改接口路径、参数与状态码集合（403 已在各接口登记），只改描述；不改表结构。
- 不改租户开通流程与 `guling:bootstrap` 的首次引导；只改 `--reset`（D7）。
- 不改市场两人确认、兜底审核的数据库约束与双链审计（ADR-0047），只把入口判定移入 `authz.ts`。

## 决定 — 已确认 2026-11-21

1. **（D4）范围：平台角色从不隐含租户角色。** "影响面"表中经 `isTenantAdmin` 放行平台身份的全部动作——`member.list/create/status/sso/tenant-roles`、`space.list-all/create/status/update/members.read/members.manage`、`tenant.retention.read/write`、`model.list/manage`、`space.config.read`、`instance.list/restart`、`space.kernel`、`instructions.tenant.write`、`instructions.space.write`、`space-grant.revoke-any`——一律收紧。删除 `isTenantAdmin`，导出唯一的 `holdsTenantAdminRole`，并在 `data-plugins/service.ts`（约第 168 行）、`market-service.ts`（约第 162 行）、`installs-admin.ts`（约第 90、144 行）复用。保留 `isPrivileged`（限制，不是授予）。
2. **（D5）只属于平台的动作保留**，与租户角色无关地表达，在 `authz.ts` 中命名为 `platform.*`：`tenant.list`、`tenant.create`（名称不变）；平台市场（导入、注册表记录、漏洞库、审核队列、改派、带两人确认的包决定、撤回请求）；租户版本的兜底审核（ADR-0047，两条链都审计）；数据源允许清单与数据插件运行器；`guardAdminChange` 对带平台标志成员的保护（`platform.admin-member.status`）。
3. **（D6）`audit.read`** 作为写明的例外留在 `PLATFORM_ONLY`，只在所属租户内（ADR-0023 / 规格 018 职责分离）。
4. **（D7）角色治理**：租户管理员可改带平台标志成员的租户角色，不能改其状态与平台标志——这是租户治理租户角色。平台管理员不能给自己授予 `tenant_admin`（设计如此）。`bootstrap --reset` 设 `tenant_roles = '{tenant_admin}'`（去掉审计员，职责分离），在 `member.break-glass-reset` 审计中记录前后值。租户开通（`guling:bootstrap` 建首个管理员、属主连接、规格 002 AC5b）不变。
5. **期望表**：新增成员、空间、访问授权、模型目录、保留期、可选内核版本、审计归档 7 行，平台管理员格为 403（访问授权为"200、空列表"，需新增单元格类型 `{ empty: 200 }`；审计归档为允许且只限所属租户）；写接口不进期望表，由 AC3 覆盖。
6. **e2e 不新建账号**：用既有的 `e2e-padmin2`。
7. **市场审核人 id 的可见性**（`market-service.ts` 约第 613 行）改为只认租户管理员角色，不保留平台例外：平台管理员在平台区的审核页已能看到平台版本的审核人。

## 修订记录

- 2026-11-21 初稿（draft）：只收紧 `instance.*`、`space.kernel`、`instructions.tenant.write`。
- 2026-11-21 重写并批准（autonomous）：按协调者决定 D4–D7 扩大为"平台角色从不隐含租户角色"；纳入安全审查 M1–M3、L2–L4、Info 与文档审查意见；新增 AC7–AC9。
- 2026-11-21 安全复审"两处小改后批准"（仍为 approved）：F1 平台标志对非平台动作结果相等、增加两种主体形态；F2 源码扫描按记号计数、扩大到 `packages/*/src` 与 `apps/*/src`、解构与方括号访问直接失败；F3 隔离测试的接口集合由 `internal.yaml` 的 `x-authz` 推导；降级后下一请求即被拒；R152 运维条目为必交物；`setMemberSso(false)` 缺口记为后续。
- 2026-11-22 实施（T001 核对，仍为 approved）：AC3 写明 `revokeSpaceGrant` 对平台管理员为 404（规格 017 AC10 既有行为，与随机 id 相同）；AC7 的解构检测不再用设计中的单个正则（误报允许清单中的类型注解、调用参数与箭头函数返回的对象字面量；后改为语法树检测，见下条）；`listSpaceGrants` 的 `x-authz` 含 `space-grant.revoke-any`（管理视图的可见范围即该动作覆盖的授权）；平台市场与数据网络入口的单测放在新文件 `packages/core/test/platform-actions.test.ts`（`DataPluginService` 原无单测）。
- 2026-11-22 按安全审查（只有低项）与文档审查（修后批准）修订（仍为 approved）：租户市场 13 个操作以命名动作 `market.tenant.manage`（规则同 `holdsTenantAdminRole`）判定，`MarketService.requireTenantAdmin` 经 `authz.can`，`x-authz` 记 `[market.tenant.manage]`（安全 L4）；访问授权管理视图的"全部"改为 `can(p, 'space-grant.revoke-any', {})`（L5）；AC7 的解构与方括号访问改用 TypeScript 语法树检测，能识别跨行解构（L1）；`guling:bootstrap --reset` 一律吊销该成员的 Web 会话与内核会话凭据并在审计中记录 `sessionsRevoked` / `credentialsRevoked`（L2）；`data-gateway.yaml`、`admin-console.yaml` 的 `/api/admin/*`、`/api/platform/*` 操作也带 `x-authz`，推导测试覆盖全部 OpenAPI 文档（L3）；"关闭带平台标志成员的单位账号登录"的已知缺口更正为不存在（触发器 `members_privileged_no_sso`），关闭本就未开启的 SSO 不再写审计行。
- 2026-11-22 注记（规格 049 实施，步骤 9.7a；本规格不变）：9.7a 在 `MarketService.platformReviewTrialTarget` 新增一个 `platform.market.review` 调用点（平台审核试用的第 1 步）；不改 `PLATFORM_ONLY`，不新增 `.platformAdmin` 读取点。规格 049 AC1 的提权链测试（`setMemberTenantRoles`、`putSpaceMember`、`putSpaceConfig`、`setTenantPersonalSettings` 对只有平台身份的成员依次 403）复用本规格的收紧。
