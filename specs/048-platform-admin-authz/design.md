---
status: approved (autonomous, 2026-11-21)
spec: 048-platform-admin-authz
adrs: [ADR-0023, ADR-0047]
---

# 收紧平台管理员权限 设计

## 方案

### 1. 授权（`packages/core/src/authz.ts`）

```ts
export const ACTIONS = [
  'tenant.list', 'tenant.create',
  'member.list', /* … the existing actions, unchanged … */ 'plugin.operate',
  // Spec 048 (D5): platform-only actions, granted by the platform flag alone.
  'platform.market.import', 'platform.market.review', 'platform.market.package-decision', 'platform.market.revocation',
  'platform.market.fallback-review', 'platform.data.allowlist', 'platform.data.runners', 'platform.admin-member.status',
] as const;
export type Action = (typeof ACTIONS)[number];

/** Spec 048 (D4): the tenant administrator ROLE only — a platform role never implies a tenant role. */
export const holdsTenantAdminRole = (p: Pick<Principal, 'tenantRoles'>): boolean => p.tenantRoles.includes('tenant_admin');
/** Spec 048 (D5): the platform flag — read here and nowhere else in core (source scan, AC7). */
const holdsPlatformRole = (p: Principal): boolean => p.platformAdmin;
```

- **删除** `isTenantAdmin`。原经它判定的每个动作改为 `holdsTenantAdminRole(p) || <原有的其他项>`，即：
  - `member.list`：`|| isAuditor(p)`；`member.create`、`member.status`、`member.sso`、`space.list-all`、`space.create`、`space.status`、`tenant.retention.write`、`model.manage`、`instance.list`、`instance.restart`、`space.kernel`、`instructions.tenant.write`：只有角色；
  - `member.tenant-roles`：角色且所授角色 ⊆ `TENANT_ROLES`；
  - `space.update`、`space.members.manage`、`instructions.space.write`、`space-grant.revoke-any`：`|| ownsSpace(p, r.spaceId)`；
  - `space.members.read`、`space.config.read`：`|| ownsSpace(p, r.spaceId) || isAuditor(p)`；
  - `tenant.retention.read`：`|| isAuditor(p)`；`model.list`：`|| 负责任一空间`。
- `tenant.list`、`tenant.create` 与全部 `platform.*`：`return holdsPlatformRole(p)`。
- `audit.read`：`isAuditor(p) || holdsPlatformRole(p)`（D6，注释写明是 `PLATFORM_ONLY` 中唯一的租户接口例外，只在所属租户内——主体的 `tenantId` 只来自会话）。
- `audit.export`：`isAuditor(p) && !holdsTenantAdminRole(p) && !holdsPlatformRole(p)`（不变，改写法）。
- `isPrivileged` 不变（限制，不是授予）。
- `can` 的 `switch` 末尾加 `default: { const unreachable: never = action; return unreachable; }`，与 `ACTIONS` 一起保证穷尽（AC2）。
- 导出 `PLATFORM_ONLY` **不放在源码中**：它只是测试常量（AC2），避免源码"自证"。

### 2. `authz.ts` 之外的平台判定（安全审查 M1）

| 位置 | 现状 | 改为 |
|---|---|---|
| `packages/core/src/space-grants.ts` 约第 256 行（`list(…, 'managed')`） | `all = p.platformAdmin \|\| 租户管理员` | `all = holdsTenantAdminRole(p)` |
| `packages/core/src/tenancy.ts` 约第 272 行（`setMemberTenantRoles`） | `before.id === p.memberId && !p.platformAdmin` 时拒绝 | 去掉 `&& !p.platformAdmin`：任何人不改自己的租户角色 |
| `packages/core/src/tenancy.ts` 约第 234 行（`guardAdminChange`） | `target.platformAdmin && !p.platformAdmin` 拒绝，状态与角色变更都经过 | 拆为两个检查（见第 3 节）：带平台标志成员的**状态**变更须 `can(p, 'platform.admin-member.status')`；"最后一个租户管理员"检查对状态与角色变更都保留 |
| `packages/core/src/market/market-service.ts` 约第 613 行（`getEntry` 的审核人 id） | 租户管理员或平台身份可见 | 只认 `holdsTenantAdminRole(p)`（决定 7） |
| `market-service.ts` 约第 162 行 `requireTenantAdmin` | 本地写 `tenantRoles.includes('tenant_admin')` | 用 `holdsTenantAdminRole` |
| `market-service.ts` 约第 166 行 `requirePlatformAdmin`（20 处调用） | `!p.platformAdmin` → `forbidden()` | 删除；各调用点改为 `if (!can(p, '<platform.market.*>')) throw forbidden()`，按 spec"保留给平台身份的动作"表分配动作；`withUploadSlot(…, 'platform')` 用 `platform.market.import`；私有方法 `fallback()` 用 `platform.market.fallback-review` |
| `packages/core/src/data-plugins/service.ts` 约第 168 行本地 `isTenantAdmin`；约第 211 行 `requirePlatform` | 本地角色判定；`!p.platformAdmin` | 本地判定删除，改用 `holdsTenantAdminRole`；`requirePlatform` 删除，`listAllowlist` / `createAllowlistEntry` / `deleteAllowlistEntry` 用 `platform.data.allowlist`，`listRunners` 用 `platform.data.runners` |
| `packages/core/src/market/installs-admin.ts` 约第 90、144 行 | 本地写 `tenantRoles.includes('tenant_admin')` | 用 `holdsTenantAdminRole`（行为不变） |

各服务仍抛自己的 `forbidden()`，公开错误码（`market-forbidden`、`data-plugin-forbidden`）与状态码不变，接口契约不变。

**源码扫描（AC7，安全复审 F2）**：新测试 `packages/core/test/platform-flag-reads.test.ts` 遍历 `packages/*/src` 与 `apps/*/src` 的 `.ts`（排除 `apps/workbench`、任何 `generated` 目录与 `node_modules`）：

- **记号计数**：按文件统计正则 `/\bplatformAdmin\b/g` 的匹配数（类型声明、对象字面量键、属性读取、注释都计入；`platformAdminId`、`platformAdminHomeTenantOnly` 不匹配），与允许清单逐项相等——多一处、少一处、清单外的文件出现都失败。预期清单（T001 实测为准）：`packages/core/src/authz.ts` 4、`packages/core/src/tenancy.ts` 6、`packages/core/src/oidc-login.ts` 1、`packages/db/src/repos.ts` 1、`packages/db/src/sso.ts` 1、`apps/server/src/handlers/auth.ts` 2、`apps/server/src/bootstrap.ts` 4（现为 2，紧急重置审计的 `before` / `after` 各加一个键）。
- **直接失败的模式**（不看清单）：解构——`/\{[^}]*\bplatformAdmin\b[^}]*\}\s*[=:)]/`（变量解构、函数参数解构）；方括号访问——`/\[\s*['"`]platformAdmin['"`]\s*\]/`。允许清单中的对象字面量键与类型字段不会命中（其后不是 `=` / 解构位置），T001 以现有源码验证模式无误报，若有误报改为逐行豁免并在测试中写明理由。
- SQL 列名 `platform_admin` 不在统计内（数据库层的写入由 `guling_app` 列权限约束，既有）。

现在计数（起草时实测）：`authz.ts` 7、`tenancy.ts` 8、`space-grants.ts` 1、`market-service.ts` 2、`data-plugins/service.ts` 1、`permission-matrix.ts` 1（注释）、`oidc-login.ts` 1、`repos.ts` 1、`sso.ts` 1、`bootstrap.ts` 2、`handlers/auth.ts` 2。

### 3. 角色治理与紧急重置（D7，安全审查 M2）

`packages/core/src/tenancy.ts`：

```ts
/** Spec 048 (D7): a platform-flagged member's STATUS is changed only by a platform admin (who also needs member.status). */
private guardPlatformTarget(p: Principal, target: Member): void {
  if (target.platformAdmin && !can(p, 'platform.admin-member.status')) throw new DomainError('forbidden', '没有权限修改平台管理员');
}
/** The last active tenant admin cannot be removed or disabled (unchanged). */
private async guardLastTenantAdmin(p: Principal, target: Member, removes: boolean): Promise<void> { … }
```

- `setMemberStatus`：`guardPlatformTarget` + `guardLastTenantAdmin`（行为不变：只有兼有租户管理员角色的平台管理员能停用带平台标志的成员）。
- `setMemberTenantRoles`：只 `guardLastTenantAdmin`——租户管理员可以授予或收回带平台标志成员的租户角色（D7）；删除自我修改的平台豁免（第 2 节）；`isPrivileged` 触发的 SSO 关闭不变；审计 `member.tenant-roles` 记录前后角色（既有）。
- 平台标志从不经接口修改（`guling_app` 无该列写权限，既有）。

`apps/server/src/bootstrap.ts`（`--reset`）：

- 读取既有成员时一并读 `tenant_roles`、`platform_admin`、`status`；
- `on conflict … do update` 增加 `tenant_roles = '{tenant_admin}'`（去掉审计员，保持职责分离；数据库的职责分离约束因此恒满足）；
- `member.break-glass-reset` 审计载荷改为 `auditPayload({ before: { tenantRoles, platformAdmin, status }, after: { tenantRoles: ['tenant_admin'], platformAdmin: true, status: 'active' } })`；首次引导的 `member.bootstrapped` 不变。`audit()` 辅助函数增加可选的 `before` 参数。
- 首次引导（无既有成员）与无 `--reset` 的幂等路径不变（规格 002 AC5b）。

### 4. 授权先于查找（安全审查 L4）

`packages/core/src/sessions.ts` `restartPersonal`：`by === 'admin'` 时先 `authorize(p, 'instance.restart')`，再查 `personalLive`；`by === 'member'` 的本人校验与 404 不变。其余实例用例（`restartInstance`、`stopPersonalInstance`、`assertKernelVersion`）与处理器（`listInstances`、`resetInstanceWorkspace`、名额设置）已是先授权，T001 复核。

### 5. 权限期望表（`packages/contracts/src/permission-matrix.ts`）

- `area` 增加 `'成员与权限' | '其他'`。
- `MatrixCell` 增加 `{ empty: 200 }`：请求成功但结果为空（无可见项）；权限说明页显示"不允许（200，空列表）"；`permission-matrix.isolation.test.ts` 断言状态 200 且响应为空数组。
- 行改动：

| 行 | 接口 | 平台管理员 | 租户管理员 | 空间负责人 | 成员 | 审计员 | 只限所属租户 |
|---|---|---|---|---|---|---|---|
| `members`（新，成员与权限，"查看与管理成员、租户角色"） | `GET /api/admin/members`（`listMembers`） | 403 | 200 | 403 | 403 | 200 | — |
| `spaces`（新，成员与权限，"查看全部空间、新建与停用空间"） | `GET /api/admin/spaces`（`listSpaces`） | 403 | 200 | 403 | 403 | 403 | — |
| `grants`（新，成员与权限，"管理访问授权（管理视图）"） | `GET /api/space-grants?view=managed`（`listSpaceGrants`） | 200 空 | 200 | 200 | 200 空 | 200 空 | — |
| `models`（新，其他，"模型目录与出域开关"） | `GET /api/admin/models`（`listModels`） | 403 | 200 | 200 | 403 | 403 | — |
| `retention`（新，其他，"会话保留期"） | `GET /api/admin/tenant/retention`（`getTenantRetention`） | 403 | 200 | 403 | 403 | 200 | — |
| `kernels`（新，实例，"查看可选内核版本（空间内核版本）"） | `GET /api/admin/kernels`（`listKernels`） | 403 | 200 | 403 | 403 | 403 | — |
| `instances` | 不变 | 200 → **403** | 200 | 403 | 403 | 403 | 去掉 |
| `personal-settings` | 不变 | 200 → **403** | 200 | 403 | 403 | 403 | 去掉 |
| `audit` | 不变 | 200 | 403 | 403 | 403 | 200 | 保留 |
| `audit-archive`（新，审计，"审计归档状态"） | `GET /api/admin/audit/archive`（`getAuditArchive`） | 200 | 403 | 403 | 403 | 200 | 是 |

  `grants` 行的夹具：隔离测试在租户 T 与租户 U 各建一条合成授权，使"空"有意义（`u0` 在 U 中也看不到）。具体请求参数（`view`、分页）以 T001 对 `internal.yaml` 的核对为准。
- 删除现有注释中的 `` `p.platformAdmin` `` 字样（源码扫描使该文件计数为 0）；`platformAdminHomeTenantOnly` 注释改写为："平台身份本身被授予的租户接口——只有审计检索与审计归档（`audit.read`，规格 048 D6，ADR-0023 / 规格 018 职责分离）；只在所属租户内成立。其他租户接口平台身份一律 403（规格 048）"。
- `only()` 上方注释"Platform admins in the table are platform admins without tenant roles"保留。

### 6. 控制台（`apps/workbench`，安全审查 L2）

- `src/api/admin.ts` `consoleAccess`：返回 `{ tenantAdmin, platform, ownedSpaces, auditor, auditReader, exporter, retentionEditor, retentionReader, any }`，其中 `auditor` 只看审计员角色、`auditReader = auditor || platform`、`any = tenantAdmin || ownedSpaces.length > 0 || auditor || platform`；删除 `admin`（编译器找出全部旧用处）。
- `src/console/ConsoleApp.tsx`：

| 菜单项 / 页面 | 现状 | 改为 |
|---|---|---|
| 成员 | `admin` | `tenantAdmin` |
| 空间（标题"空间"/"我负责的空间"） | `admin \|\| owner` | `tenantAdmin \|\| owner`，标题按 `tenantAdmin` |
| 访问授权 | `admin \|\| owner` | `tenantAdmin \|\| owner` |
| 权限说明 | `admin \|\| owner \|\| auditor(含平台)` | `tenantAdmin \|\| owner \|\| auditor \|\| platform` |
| 连接器插件 | `admin \|\| owner` | `tenantAdmin \|\| owner` |
| 个人实例与名额 | `admin` | `tenantAdmin` |
| 模型目录 | `admin \|\| owner` | `tenantAdmin \|\| owner` |
| Agent 审核 | `admin \|\| owner` | `tenantAdmin \|\| owner` |
| 租户设置 | `admin` | `tenantAdmin` |
| 审计 | `auditor(含平台)` | `auditReader` |
| `SpacesPage` / `PluginsPage` / `PresetsPage` 的 `isAdmin`；`ModelsPage` 的 `canManage` | `access.admin` | `access.tenantAdmin` |

- 缺省落地页：`const first = access.platform && !access.tenantAdmin && !owner && !access.auditor ? 'tenants' : groups[0]!.children[0]!.key;`。
- `SpacesPage` 的 `kernels` 查询与"内核版本"列已按 `isAdmin`，随属性改为只对租户管理员（无单独属性）。
- `PermissionsPage.tsx`：`cellText` 增加 `{ empty: 200 }` 的文案"不允许（200，空列表）"。
- `Workbench.tsx` 的 `canManage = access.any` 不变（`any` 已显式包含 `platform`）。

### 7. 测试先行的顺序

1. `authz.test.ts`：AC1、AC2（先红：收紧的动作对平台身份仍为真；`ACTIONS`、`platform.*` 不存在时以类型错误 / 失败呈现）。改既有矩阵第 13–20 行与第 50 行的 `platform` 期望。
2. `platform-flag-reads.test.ts`（AC7，先红：`space-grants.ts`、`market-service.ts`、`data-plugins/service.ts` 有多余读取，`tenancy.ts` 多一处）。
3. `tenancy.test.ts`（AC8）、`workspace.test.ts`、`space-grants.test.ts`、`installs-admin.test.ts`、`personal-instances.test.ts`（AC9）先红。
4. `permission-matrix.ts` 改表 → `packages/contracts/test/permission-matrix.test.ts`（新行的接口存在）、`apps/workbench/test/console/permissions-page.test.tsx`（只限所属租户为 `['audit', 'audit-archive']`）先红。
5. `apps/server/test/platform-admin-authz.isolation.test.ts`（新）、`permission-matrix.isolation.test.ts`（表驱动）、`auth.isolation.test.ts`（紧急重置）先红。
6. `console.test.tsx`、`consoleAccess` 单测先红。
7. `e2e/browser/admin-console.spec.ts` 新增一项（实现后在全栈上运行）。
8. 实现第 1–6 节；全部转绿。

### 8. 隔离测试设计（`apps/server/test/platform-admin-authz.isolation.test.ts`）

复用 `market-stack.ts`（真实数据库、进程内 server）：租户 T 的 `p1`（引导管理员：平台 + 租户管理员）、`ta1`（租户管理员）；租户 U 的 `u0`（平台管理员，`tenant_roles = '{}'`）与 `ua1`（U 的租户管理员）。夹具在 U 与 T 中各建合成的成员、空间（含一个 `u0` 不属于的空间）、空间成员、模型条目、一条访问授权、一个个人实例记录（运行时不可用时只用记录 id）与租户 / 空间指令；名称带"（合成）"。

- **路由表**：测试文件顶部一个常量数组，一行一个接口，列出 spec 影响面表"收紧的动作"中的全部 operationId（`listMembers`、`createMember`、`setMemberStatus`、`setMemberSso`、`setMemberTenantRoles`、`listSpaces`、`createSpace`、`setSpaceStatus`、`putSpaceConfig`、`listSpaceMembers`、`putSpaceMember`、`getTenantRetention`、`setTenantRetention`、`listModels`、`getTenantEgress`、`putModel`、`deleteModel`、`setTenantEgress`、`getSpaceConfig`、`listInstances`、`listKernels`、`restartInstance`、`stopInstance`、`resetInstanceWorkspace`、`getTenantPersonalSettings`、`setTenantPersonalSettings`、`setSpaceKernel`、`putInstructions`（租户、空间）、`getInstructions`（`u0` 不属于的空间）、`revokeSpaceGrant`、`listSpaceGrants`（`view=managed`）），每行给出方法、路径构造函数、请求体与预期（403，或指令他租户 404、管理视图 200 空列表）。
- **接口集合由 `x-authz` 推导（安全复审 F3）**：测试以 `yaml` 解析 `docs/04-api/openapi/internal.yaml`，取 `x-authz` 与收紧动作集合有交集的全部 operationId，断言它恰等于路由表的 operationId 集合（`putInstructions` / `getInstructions` 按范围拆行，比较时去重）；并断言 `/api/admin/*`、`/api/platform/*`、`/api/space-grants*`、`/api/instructions/*` 下每个操作都带 `x-authz`。`x-authz` 的取值由 T001 按代码逐项写出；它由人维护、可能与代码漂移——已接受的剩余风险，由 T001 核对、安全审查与不依赖它的 AC2 单元测试兜底。
- **降级即生效**：`u0` 的同伴 `u2`（U 中兼有平台标志与租户管理员角色）先成功调用 `GET /api/admin/members`，`ua1` 收回其租户管理员角色后，`u2` 以同一会话的下一次请求得到 403。
- **所属租户（U）**：整批调用前以属主连接记录 U 与 T 的 `count(*)` 与 `max(seq)`（`audit_events`），以及第 3 列所述状态；`u0` 依次调用每一行，逐个断言状态码；整批之后再读，计数与最大序号都不变（同时覆盖 `actor:'system'` 的伴随事件）、各状态逐项不变。
- **他租户（T）**：`u0` 以 T 的真实 id（成员、空间、实例、授权、模型名、租户 id）与随机 UUID 各调用一次，两者状态码与公开错误码相同；T 的审计计数与状态不变。
- **对照**：`ua1` 在 U 中对同样请求成功（2xx；破坏性操作对专门的合成对象执行；名额与保留期设置写回原值）。
- 所有数据合成；测试不打印凭据或会话 cookie。

## 接口改动

无契约改动：路径、参数、状态码集合与公开错误码不变，各接口的 403 已登记。新增供应商扩展 `x-authz`（与既有 `x-req` 同类，只作文档与测试推导用，不影响生成的类型；T001 确认 `gen:contracts` 输出不变或只有注释变化）。改描述（`internal.yaml`：成员、空间、空间配置、保留期、模型目录与出域、实例、内核、指令、访问授权撤销的描述补"只有租户管理员角色；平台管理员身份不授予（规格 048）"），改后运行 `pnpm gen:contracts` 与 `gen:contracts:check`——列入"需要同步的文档"第 5 项，由协调者或实施代理在 T002 前写入。

## 数据改动

无迁移、无新列。`bootstrap --reset` 只改它已在写的 `members` 行的 `tenant_roles` 值。

## 安全与隐私影响

- **租户隔离**：增强——平台运维身份不再能单凭平台角色读取或改动租户的成员、空间、配置、模型与出域、保留期、实例、内核版本、指令与访问授权；主体的 `tenantId` 仍只来自会话，本规格不引入任何跨租户入口。
- **职责分离**：平台管理员不能自我授予租户管理员角色；紧急重置恢复 `{tenant_admin}` 时去掉审计员并在审计中记录前后值；`audit.read` 的平台例外写入 `PLATFORM_ONLY`（D6，ADR-0023 / 规格 018），`audit.export` 仍只给纯审计员。
- **令牌 / PEP / 出域**：不涉及判定逻辑；`model.manage` 收紧使平台身份不能再开启出域或改出域模型。
- **审计**：拒绝的请求不写审计（与现有全部授权拒绝一致，可接受）；授予平台管理员租户角色写 `member.tenant-roles`（既有）；紧急重置写前后值（新）。
- **失败即拒绝**：判定只认显式的租户角色；`ACTIONS` + 固定清单测试 + 源码扫描三重钉住，今后新增动作或新的 `.platformAdmin` 读取都会使测试失败；控制台隐藏只是体验，服务端判定为准。
- **可用性风险**：租户的租户管理员全部不可用时，平台身份不再能代为操作，只能紧急重置——新风险 R152（"需要同步的文档"第 7 项）。
- **敏感数据**：测试只用合成数据。
- **须审查**：安全审查（路线图 9.7b 要求）；文档一致性审查。

## 被否决的更简单方案

- **只收紧 `instance.*`、`space.kernel`、`instructions.tenant.write` 四个动作**（本规格初稿）：剩余十余个动作仍让平台身份默认拥有租户治理权限，与"平台角色从不隐含租户角色"（D4）及审查意见 M1–M3 不符；权限说明页仍要以"只限所属租户"掩饰。
- **只在权限说明页标注、不改授权**（规格 045 的现状）：说明页承认偏差但行为仍越过规格 003 与接口文档的约定。
- **在 server 处理器中逐个加 `!platformAdmin` 判断**：授权逻辑分散，遗漏风险高；改为在 `authz.ts` 一处表达，并以 `ACTIONS`、固定清单与源码扫描测试钉住。
- **保留 `isTenantAdmin` 改名但保持原义**：同名不同义的辅助函数正是本次偏差的来源；只保留一个只看角色的 `holdsTenantAdminRole`。
- **为平台身份新增"代管租户"模式（临时、审计的跨租户治理）**：新组件与新审批流，超出本步范围；需要时由租户授予租户管理员角色即可（宪章第 5 条）。
- **把 `platform.*` 直接改成 `authorize` 抛 `forbidden`**：会改变市场与数据插件接口的公开错误码（契约改动）；改为服务以 `can` 判定、沿用自己的错误。

## 验证方式

| 项 | 命令 / 文件 |
|---|---|
| 授权单测 | `pnpm vitest run --project unit packages/core/test/authz.test.ts packages/core/test/platform-flag-reads.test.ts packages/core/test/tenancy.test.ts packages/core/test/workspace.test.ts packages/core/test/space-grants.test.ts packages/core/test/installs-admin.test.ts packages/core/test/personal-instances.test.ts` |
| 期望表与控制台 | `pnpm vitest run --project unit --project web packages/contracts apps/workbench/test/console` |
| 隔离 | `pnpm test:isolation`（全量一次；含 `platform-admin-authz.isolation.test.ts`、`permission-matrix.isolation.test.ts`、`auth.isolation.test.ts`、市场与数据插件隔离测试） |
| 全栈 | `pnpm stack:up && pnpm stack:smoke`；`pnpm e2e`（全量） |
| 全部 | `pnpm check`；`pnpm docs:check`；`pnpm gen:contracts:check`（描述改动后） |

## 需要同步的文档（本规格不改这些共享文件；须在实施 T002 之前写入第 1–6 项）

1. **路线图 9.7b 行**（`docs/06-roadmap/roadmap.md`）：描述改为"收紧平台管理员权限：平台角色从不隐含租户角色（规格 048）——收紧经 `isTenantAdmin` 放行平台身份的全部租户治理动作（成员、空间、保留期、模型与出域、空间配置、实例与名额、内核版本、租户 / 空间指令、访问授权撤销）与 `authz.ts` 之外的三处平台判定；平台专属动作命名为 `platform.*`；`audit.read` 为写明的例外；`bootstrap --reset` 恢复 `{tenant_admin}` 并审计前后值"；需求列加 REQ-TEN-001、REQ-CH-002、REQ-SES-010；完成标准改为"授权单测与隔离测试：不是该租户租户管理员的平台管理员对该租户的全部收紧动作被拒且无副作用；只有平台身份时允许的动作集合恰为 `PLATFORM_ONLY`；`.platformAdmin` 读取钉在允许清单；权限说明页与期望表一致；`pnpm test:isolation`、`pnpm stack:smoke`、`pnpm e2e` 通过"。**进展日志**：开始与完成各一条。
2. **REQ-TEN-001 / REQ-TEN-002 注记**（`docs/01-requirements/PRD-tenancy.md`）：平台管理员角色不隐含任何租户角色；平台管理员创建租户（REQ-TEN-001 第 1 条）不变，空间的创建与停用只由租户管理员；平台身份只授予租户开通、平台市场、兜底审核、数据源允许清单与运行器，以及所属租户的审计检索（职责分离例外）；租户管理员可改平台管理员成员的租户角色、不能改其状态；任何人不改自己的角色；紧急重置恢复租户管理员角色并审计前后值（规格 048）。
3. **REQ-CH-002 注记**（`docs/01-requirements/PRD-channel.md`）：成员、空间、模型路由、实例与内核版本只对租户管理员（及原有的空间负责人 / 审计员入口）；平台管理员只看到平台区与审计（规格 048）。**REQ-CH-009 注记**：第 1、6 条的页面只对租户管理员；权限说明页新增成员、空间、访问授权、模型目录、保留期、可选内核版本、审计归档行，"只限所属租户"只剩审计检索与审计归档；只有平台身份的成员缺省落在"平台 › 租户"。
4. **REQ-SES-010 第 8 条注记**（`docs/01-requirements/PRD-session.md`）："租户管理员可停止"指租户管理员角色；平台管理员身份不授予（规格 048）。
5. **`docs/04-api/openapi/internal.yaml`（只改描述）**：`listMembers`、`createMember`、`setMemberStatus`、`setMemberSso`、`setMemberTenantRoles`、`listSpaces`、`createSpace`、`setSpaceStatus`、`listSpaceMembers`、`putSpaceMember`、`getSpaceConfig`、`putSpaceConfig`、`getTenantRetention`、`setTenantRetention`、`listModels`、`putModel`、`deleteModel`、`getTenantEgress`、`setTenantEgress`、`listInstances`、`restartInstance`、`stopInstance`、`resetInstanceWorkspace`、`getTenantPersonalSettings`、`setTenantPersonalSettings`、`setSpaceKernel`、`listKernels`、`putInstructions`、`revokeSpaceGrant` 的描述补"只有租户管理员角色（及原有的空间负责人 / 审计员）；平台管理员身份不授予（规格 048）"；`searchAudit`、`getAuditArchive` 补"平台管理员只在所属租户内可读（规格 048 D6）"。另为 `/api/admin/*`、`/api/platform/*`、`/api/space-grants*`、`/api/instructions/*` 下每个操作加 `x-authz: [<动作>…]`（取值由 T001 写出；F3）。改后运行 `pnpm gen:contracts` 与 `gen:contracts:check`。
6. **规格修订记录**：
   - [规格 002](../002-tenancy-identity/design.md)：H1"平台管理员在租户外管理"的含义改为：平台标志只保护状态；租户角色由租户管理员治理；自我修改无平台豁免；`--reset` 恢复 `{tenant_admin}` 并审计前后值。AC5b 不变。
   - [规格 003](../003-runtime-sessions/design.md)："实例管理接口"一行由本规格恢复为"仅 tenant_admin"，指令授权"tenant → tenant_admin"同。
   - [规格 017](../017-purpose-scope-grants/spec.md)：`space-grant.revoke-any` 与管理视图只给租户管理员角色与空间负责人。
   - [规格 045](../045-admin-console/design.md) 2.7 与修订记录：期望表的新行、新单元格类型 `{ empty: 200 }`、两格改动；`consoleAccess` 删除 `admin`、新增 `auditReader`；L4 后续由规格 048 完成。
7. **风险**（`docs/02-architecture/arc42/11-risks.md`）：无可关闭的风险（L4 未登记为风险）。新增 **R152**：租户的租户管理员全部不可用时平台身份不能代为操作，只能紧急重置——缓解：最后一个租户管理员不可移除 / 停用；`guling:bootstrap --reset` 经属主连接恢复并审计前后值；运维手册写明（规格 048）。**运维手册条目是 T011 的必交物**：`docs/07-operations/README.md` 新增"紧急重置租户管理员"一节——何时使用、命令（`pnpm guling:bootstrap --tenant-code <代码> --admin <账号> --reset`，可选 `--password-env <变量名>`）、它做什么（恢复 `{tenant_admin}` 与平台标志、去掉审计员、重置密码与锁定、关闭 SSO 并吊销会话）、事后核对（`member.break-glass-reset` 审计的前后值、尽快由租户补任租户管理员）。
9. **进展日志后续项（文档审查更正 2026-11-22：撤销）**：原担心 `setMemberSso(false)` 可强制平台管理员下线。带平台标志的成员不可能开启 SSO（迁移 0014 触发器 `members_privileged_no_sso`），关闭对其不改变任何东西、不吊销会话；实施时改为关闭本就未开启的 SSO 不写审计行。无后续项。
8. **规格 032**（5.3，未实施）：其"租户记忆只有租户管理员（`instructions.tenant.write`）"与本规格一致，无需修改，备查。

## 修订记录

- 2026-11-21 初稿（draft）：只收紧四个动作。
- 2026-11-21 重写并批准（autonomous）：按 D4–D7 收紧全部租户治理动作；`platform.*` 动作；`authz.ts` 之外的调用点与源码扫描（M1）；角色治理与紧急重置（M2）；`ACTIONS` 与固定探测（M3）；控制台访问标志（L2）；审计计数快照（L3）；`restartPersonal` 先授权（L4）；期望表新行（Info）。
- 2026-11-21 安全复审"两处小改后批准"（仍为 approved）：F1 等式探测与两种新主体形态（`authz.test.ts`）；F2 源码扫描按记号计数、范围扩大、解构与方括号访问直接失败；F3 `x-authz` 推导接口集合并记录剩余风险；降级即生效的断言；R152 运维条目为 T011 必交物；`setMemberSso(false)` 缺口列为第 9 项后续。
- 2026-11-22 实施与审查修订（仍为 approved）：第 2 节源码扫描的解构与方括号访问检测改用 TypeScript 语法树（对象绑定模式的元素、作为赋值目标的对象字面量、键为字面量 `platformAdmin` 的元素访问），替代原单个正则（误报允许清单中的类型注解、调用参数与箭头返回的对象字面量，且不能识别跨行解构）；第 8 节路由表中 `revokeSpaceGrant` 的预期为 404（规格 017 AC10，无权撤销者一律 404，与随机 id 相同）；`listSpaceGrants` 的 `x-authz` 含 `space-grant.revoke-any`，管理视图的"全部"即 `can(p, 'space-grant.revoke-any', {})`；租户市场 13 个操作的 `x-authz` 为 `[market.tenant.manage]`（新增命名动作，`MarketService.requireTenantAdmin` 经 `authz.can`）；`x-authz` 扩展到 `data-gateway.yaml` 与 `admin-console.yaml`，推导测试遍历全部 OpenAPI 文档；第 3 节 `--reset` 另在同一事务中一律吊销该成员的 Web 会话与内核会话凭据，审计 `after` 增加 `sessionsRevoked`、`credentialsRevoked`；"需要同步的文档"第 9 项撤销（见该项）。
