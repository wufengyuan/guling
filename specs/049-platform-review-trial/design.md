---
status: approved (autonomous, 2026-11-21)
spec: 049-platform-review-trial
adrs: [ADR-0047, ADR-0045, ADR-0044, ADR-0016]
---

# 平台市场版本的审核试用 设计

## 方案

### 1. 总览

```
前提：规格 048 已实施（平台身份不能自授租户角色、加入空间、开启本地工具、修改同意名单）
租户管理员：控制台"个人实例与名额" → 平台审核试用名单（加入：授予、确认、同事务审计；移出：保护、立即停止）
控制台 平台审核页（当前审核人、pending-review）"在创作实例中试用"，选择所属租户中本人的空间
  └─ POST /api/authoring/review-trials { spaceId, versionId, source: 'platform' }
       AuthoringService.reviewTrial(p, spaceId, versionId, 'platform')
         1. MarketService.platformReviewTrialTarget(p, versionId)  ← can(p, 'platform.market.review')
              └─ PlatformMarketRepository.reviewTrialVersion → platform_market_review_trial(p_actor = 主体, p_version)
                   （所属租户 = app.tenant_id；审核人、待审、平台标志、包决定、撤回清单、同意名单、构建、参考行内核、冲突）
         2. 预检：allowed / buildRequired / 创作参考行 / conflicts
         3. 空间与实例：同 createAuthoringSession（成员本人；平台身份不放宽）
         4. PgDraftRepository.addReviewTrial（成员事务；authoring_trials.platform_version_id；触发器 for share 复核）+ 审计
         5. recompose → AuthoringPluginSet.resolve
              平台审核项的归档引用 ← PlatformMarketRepository.reviewTrialRef → platform_market_trial_ref(p_instance, p_trial)
              （无执行者参数；完整 authoring_trial_admissible 为真才给内容；报错即 admissible:false → 移除，组合不失败）
              → 准备记录 plugins[] origin=review（reviewTainted）→ 9.2 准备流水线
  runtime-dsh-pn1 准备沙箱（vk=prep）→ package-source
       pkgsrc_archive_index / pkgsrc_archive_chunk（不改）→ pkgsrc_instance_archive_visible（不改）
         → authoring_trial_admissible（扩展：平台分支 → platform_review_trial_admissible_internal）
  启动前：market_generation_admissible（不改，经 authoring_trial_admissible）
平台决定 / 改派 / 撤回 / 重新检查 / 撤回请求处理（withReviewHooks）、同意名单修改（设置处理器）
  → AuthoringService.versionChanged() → reconcile({ force: true })
       platform_market_review_mounted()（从准备记录找含平台审核项且已不可试用的运行中创作实例）
         同意撤回 / 失去平台身份 → close(…, drop=false)；其他 → 立即以新组合重启
       authoring_system_trials（经扩展后的 authoring_trial_admissible）→ 移除失效的试用行
```

复用（宪章第 5 条）：试用集、准备视图、包源读取路径（已能按杂凑读平台分块）、启动前复核、审核污染、组合时移除、对账与 `withReviewHooks`、`AuthoringService.close`、"立即重启"、控制台审核页与试用对话框全部沿用规格 043 / 045；新增的只有七列（0030：名单、`platform_version_id`、草稿与租户版本的污染标记；0031：实例的工作区污染、平台版本的污染标记）、十个定义者 / 内部函数（0030：名单授予与撤回、`platform_review_trial_base_internal` / `_admissible_internal`、四个应用 / 系统函数；0031：`workspace_review_taint_clear`、`platform_market_version` 的新返回列）、五个替换函数与五个触发器函数、一个接口参数与一个设置字段（实施后计数，见修订记录 2026-11-22）。包源进程、运行时宿主、内核端口与方言都不改。

### 2. 数据库（迁移 `0030_platform_review_trials.sql`，暂定）

全部新函数 `language … security definer set search_path = pg_catalog, public, pg_temp`，`revoke execute … from public` 后只授予所列角色；被替换的函数以替换时最新的定义为起点（`authoring_trial_admissible`、`authoring_trials_guard` 取 0027）。

#### 2.1 平台审核试用名单（按成员的租户同意）

- `tenants.platform_review_trial_members uuid[] not null default '{}'`，检查 `cardinality ≤ 50`，与 0023 的个人实例设置列同一列族；应用角色没有直接写权限（同其他 `tenants` 设置列）。
- `tenant_platform_review_trial_grant(p_member uuid, p_actor uuid) returns boolean`（`guling_app`）：租户 = `app.tenant_id`；`p_actor` 须是本租户在职成员且 `'tenant_admin' = any(tenant_roles)`（平台标志不计，否则 `42501`）；`p_member` 须是本租户在职、`platform_admin` 的成员（否则 `22023`，接口 400 `personal-settings-invalid`）；已在名单中返回 `false`；否则追加，并在**同一事务**中写 `audit_events`（`tenant.personal-settings-changed`，载荷 `{ change: 'platform-review-trial-members', op: 'grant', member, before, after }`）。授予性：审计插入失败即整个事务回滚。
- `tenant_platform_review_trial_revoke(p_member uuid, p_actor uuid) returns boolean`（`guling_app`）：同样的执行者核对；从名单中移除并返回是否移除；**不在函数内写审计**——保护性动作，审计由 server 在提交后写入并进入重试队列（安全 L2）。
- `set_tenant_personal_settings` **不改**（签名与行为不变）。

#### 2.2 试用行与草稿 / 版本标记

- `authoring_trials.platform_version_id uuid null references platform_plugin_versions (id)`（外键检查以表属主身份进行，`guling_app` 对平台表仍没有表权限）。
- 替换两条检查约束（T003 先以 `pg_constraint` 查实际名称，按名删除；0027 中二者未命名）：
  - `authoring_trials_origin_draft`：`(origin = 'draft') = (draft_id is not null and version_id is null and platform_version_id is null)`；
  - `authoring_trials_origin_review`：`(origin = 'review') = (draft_id is null and num_nonnulls(version_id, platform_version_id) = 1)`。
- `authoring_drafts.review_tainted boolean not null default false`：打包开始时由 server 取该实例挂载代的 `profile_preparations.review_tainted` 写入；插入后不可修改（扩展 0027 的状态守卫触发器）。
- `market_versions.source_review_tainted boolean not null default false`：创作提交时由 `submitAuthoredVersion` 从草稿复制；`guling_app` 的插入列授权加入该列、`select` 列授权加入该列；`origin = 'upload'` 时必须为 `false`（检查约束）。

#### 2.3 可试用判定

```sql
-- Package-source context: the tenant comes from the caller's instance row, never from a GUC.
create function platform_review_trial_admissible_internal(p_tenant uuid, p_member uuid, p_version uuid) returns boolean
  -- true iff:
  --   platform_plugin_versions v (id = p_version): state = 'pending-review', reviewer_id = p_member;
  --   platform_plugin_entries e: kind = 'dsh', status = 'active';
  --   members m (tenant_id = p_tenant, id = p_member): status = 'active' and platform_admin;
  --   tenants t (id = p_tenant): status = 'active' and p_member = any(t.platform_review_trial_members);
  --   no plugin_package_decisions d matching any (name, version, integrity) of v.packages
  --     with d.revoked_at is not null or d.lapsed_at is not null;            -- security L5
  --   not market_sha_revoked(p_tenant, v.archive_sha256)                      -- global list ∪ this tenant's list
```

无授予（内部）。

- 替换 `authoring_trial_admissible(p_tenant, p_instance, p_sha)`：`review` 分支拆为——`version_id` 非空时原条件；`platform_version_id` 非空时 `platform_review_trial_admissible_internal(i.tenant_id, i.member_id, tr.platform_version_id)` 且该平台版本的杂凑 = `p_sha`。其余（撤回清单、实例类别与成员一致、草稿分支）不变。
- 替换触发器函数 `authoring_trials_guard`：`review` 行按引用的列分别核对；平台分支先 `select … from platform_plugin_versions where id = new.platform_version_id for share` 与 `select … from tenants where id = new.tenant_id for share`（安全 L3：与并发的改派、决定、名单移出串行化），再调用内部函数并核对杂凑；失败抛 `review-trial-forbidden`（`42501`）。
- `pkgsrc_instance_archive_visible`、`pkgsrc_archive_index`、`pkgsrc_archive_chunk`、`market_generation_admissible`、`instances_with_archive`、`authoring_system_trials` **不改**（都经 `authoring_trial_admissible` 或准备记录）；T002 的 db 隔离测试对它们逐个断言。

#### 2.4 应用与系统函数

| 函数 | 授予 | 说明 |
|---|---|---|
| `platform_market_review_trial(p_actor uuid, p_version uuid)` | `guling_app` | 只用于**创建**（`p_actor` 取自已认证主体，R122）。所属租户 = `market_app_tenant()`；`p_actor` 须是该租户在职成员且为在职平台管理员（否则 `42501`）。返回一行：`admissible`（内部函数去掉同意名单一项）、`allowed`（在同意名单中）；**仅当 `admissible` 为真时**另返回 `entry_id`、`root_name`、`version`、`archive_sha256`、`kernel_versions`、`reference_rows` 的内核键与是否含 `authoring`、`build_required`、`conflicts`（`market_conflicts_with(packages, 所属租户, entry_id, false)`，≤ 50 项）；否则这些列为空，不区分原因 |
| `platform_market_trial_ref(p_instance text, p_trial uuid)` | `guling_app` | 只用于**组合**（安全 L1）。租户 = `market_app_tenant()`；实例须属该租户、类别 `authoring`；试用行须属该实例且 `platform_version_id` 非空；成员取自实例行、版本取自试用行（无执行者参数）。仅当 `authoring_trial_admissible(租户, 实例, 版本杂凑)` 为真（含同意名单）时返回归档引用所需的列（`entry_id`、`version`、`archive_sha256`、`packages`、`reference_rows`、`kernel_versions`、`executable_static`、`kind`）；否则不返回行 |
| `platform_market_review_mounted()` | `guling_app`（系统） | 对账用。返回运行中（`starting` / `ready` / `draining`）的创作实例中，**挂载代**（`generation = profile_generation` 且 `outcome = 'ok'`）或**正在准备的代**（`outcome = 'preparing'`）的准备记录 `plugins[]` 里杂凑等于某个平台版本杂凑、且 `platform_review_trial_admissible_internal(实例租户, 实例成员, 该版本)` 为假的项：（`tenant_id`、`member_id`、`instance_id`、`platform_version_id`、`reason`），`reason` ∈ `consent`（不在名单）、`role`（成员不在职或无平台标志）、`review`（其他）；只返回 id 与原因；上限 5 000 行 + 1 即抛错（告警） |
| `market_platform_exemption_shas(p_shas bytea[])` | `guling_app` | 租户 = `market_app_tenant()`（无租户参数）；`p_shas` ≤ 2 000；返回其中等于本租户任何 `market_versions`、**任何状态**的 `platform_plugin_versions` 或本租户任何 `authoring_trials`（`origin = 'review'`，不受成员 RLS 限制）的杂凑。只返回杂凑 |

docs-gate 把 `platform_(market|…)_*` 与 `market_platform_*` 函数的调用限制在平台调用点文件中；本规格把这四个函数的调用都放在 `packages/db/src/market.ts`（不改 docs-gate）。`tenant_platform_review_trial_*` 不访问平台表，由 `packages/db/src/personal.ts` 调用。

### 3. 核心领域（`packages/core`）

#### 3.1 市场服务（`market/market-service.ts`）

- `platformReviewTrialTarget(p, versionId) → PlatformReviewTrialTarget`：
  - `if (!can(p, 'platform.market.review')) throw forbidden`，公开码 `review-trial-forbidden`（该接口属创作接口，错误码在 `authoring.yaml` 登记）；
  - 调用 `PlatformMarketRepository.reviewTrialVersion(p.tenantId, p.memberId, versionId)`（`p_actor` 只取自主体）；
  - 返回 `{ admissible, allowed, rootName, sha256, kernelVersions, authoringKernels, buildRequired, conflicts }`。

#### 3.2 创作服务（`authoring/authoring-service.ts`）

- `reviewTrial(p, spaceId, versionId, source: 'tenant' | 'platform' = 'tenant')`：`tenant` 分支完全不变。`platform` 分支：
  1. `ports.platformReviewTarget(p, versionId)`（即 3.1）；`!admissible` → 403 `review-trial-forbidden`；
  2. `!allowed` → 409 `review-trial-not-allowed`；`buildRequired` → 409 `review-trial-build-required`；
  3. 先按空间规则核对调用者能进入该空间（否则 403 `authoring-forbidden`，避免对他人空间的存在性泄露），再取空间内核版本（`ports.spaceKernelVersion`）；不在 `kernelVersions` 或不在 `authoringKernels` 中 → 409 `review-trial-unavailable`；
  4. `conflicts.length > 0` → 409 `review-trial-conflict`（`details` = 冲突清单）；
  5. 实例：`ports.authoringInstance` / `ports.createSession(p, spaceId)`（规则与错误码同 `createAuthoringSession`）；
  6. `drafts.addReviewTrial(..., { platformVersionId, rootName, sha256 }, grant(authoring.trial-added { source: 'platform' }))`；
  7. `ports.recompose(...)`。
  - 预检失败不创建创作实例。
- `removeReviewTrial` 不变（审计载荷加 `source`）。
- **对账扩展**（`reconcile`，安全 M1 / L4）：在既有步骤之后调用注入的 `PlatformMarketRepository.reviewMounted()`（即 `platform_market_review_mounted`），对每一行：
  - `reason = 'consent'` → `close(tenant, instance, 'platform-review-consent-removed', false)`；
  - `reason = 'role'` → `close(tenant, instance, 'platform-role-removed', false)`；
  - `reason = 'review'` → `ports.restartNow(tenant, instance, 'review-item-invalid')`（"立即重启"同一路径：中断进行中的回合，会话事件 `authoring.closed { reason: 'review-item-invalid' }` 后以新组合启动）。
  - 每个实例单独处理，失败告警后继续；`close` 与重启都是保护性的。
- `onPlatformReviewConsentRevoked(tenantId, memberId)`：移出名单提交后由设置处理器调用，等价于 `versionChanged()`（立即强制对账）；另写保护性审计 `tenant.personal-settings-changed`（`op: 'revoke'`，失败进入重试队列）。
- **打包时的污染标记**：`requestTrial` / `submit` 插入草稿元数据行时读取实例挂载代的 `review_tainted`（`ports.mountedReviewTainted(instanceId)`，读取失败按 `true` 处理）写入 `authoring_drafts.review_tainted`。

#### 3.3 有效插件集（`dsh-plugins/effective-set.ts`）

- `AuthoringTrial` 加 `reviewSource?: 'tenant' | 'platform'`；`PluginArchiveRef.trial` 加同名可选字段（只供显示与审计）。
- `resolve` 的判定不变：平台审核项走现有 `origin === 'review'` 分支。`AuthoringTrialSource.trials` 对平台审核项由 `reviewTrialRef` 给出 `ref` 与 `admissible`：`reviewTrialRef` 对 `42501` 或任何错误返回 `{ admissible: false }`（安全 L1、文档第 4 项），于是该项被移除（`not-admissible`），组合不失败。

#### 3.4 准备与重建（`dsh-plugins/preparation.ts`、`pipeline.ts`）

- `review_tainted` 的计算不变（"该代含任何 `origin = 'review'` 的项"）；准备记录 `plugins[]` 元素可带 `reviewSource`（只供显示；`platform_market_review_mounted` 按杂凑判定，不依赖它）。
- `needsRebuild` 的 `marketShas` 改由 `market_platform_exemption_shas` 给出。

#### 3.5 端口

- `TenantMarketRepository.exemptionFacts(tenantId, shas)`：`market` 集合改为调用 `market_platform_exemption_shas`（替代原先的两条查询），`security` 不变；任何失败仍视为全部命中。
- `DraftRepository`：`addReviewTrial` 接受 `{ versionId } | { platformVersionId }`；`trials(...)` 对平台审核项只返回行信息与 `platformVersionId`，`ref` 由组合根注入的 `PlatformMarketRepository.reviewTrialRef(tenantId, instanceId, trialId)` 补全。
- `PlatformMarketRepository.reviewMounted()`：注入 `AuthoringService` 供对账使用（不经 `DraftRepository`）。
- `MarketService.submitAuthoredVersion`：插入版本时 `source_review_tainted` = 草稿的 `review_tainted`。

### 4. 仓储（`packages/db/src`）

- `market.ts`：`PlatformMarketRepository.reviewTrialVersion(tenantId, actor, versionId)`、`reviewTrialRef(tenantId, instanceId, trialId)`（错误一律映射为不可试用）、`reviewMounted()`（系统）；`PgTenantMarketRepository.exemptionFacts` 改用 `market_platform_exemption_shas`；版本元数据读取加 `source_review_tainted`。
- `authoring.ts`（`PgDraftRepository`）：`addReviewTrial` 写 `platform_version_id`；`trials` 读出 `platform_version_id`；`removeTrialById` 返回 `source`；草稿插入写 `review_tainted`。**不调用任何平台函数**。
- `personal.ts`：`platformReviewTrialMembers` 的读取；`grantPlatformReviewTrial` / `revokePlatformReviewTrial`。

### 5. server（`apps/server`）

- `handlers/authoring.ts`：`createAuthoringReviewTrial` 的请求体加 `source`（缺省 `tenant`）；新错误码映射；`TrialItem` 加 `reviewSource`。
- 个人实例设置的处理器：`PUT` 带 `platformReviewTrialMembers` 时与当前名单求差——先逐个移出（保护性：提交后写审计、失败重试；随后 `AuthoringService.onPlatformReviewConsentRevoked`），再逐个加入（授予性：任一失败即 400 / 503 并停止，已完成的移出不回滚）；其余字段照旧经 `set_tenant_personal_settings`。
- `composition.ts`：`REVIEW_CHANGING_OPS` 加 `recheckPlatformMarketVersion`、`resolveRevocationRequest`、`revokePackageDecision`（安全 L4、L5；包决定过期由既有定时任务与每 10 分钟的对账兜底）；`AuthoringPluginSet` 的试用源接上 `PlatformMarketRepository.reviewTrialRef`；`AuthoringService` 注入 `reviewMounted`。

### 6. 控制台与工作台（`apps/workbench`）

- `console/market/ReviewPage.tsx`：平台版本在调用者是当前审核人、`pending-review`、无阻断时显示试用按钮，请求带 `source: 'platform'`；新错误码文案；兜底审核说明改为"兜底审核暂不支持在创作实例中试用，请依据审核页内容审核"；租户版本 `sourceReviewTainted` 为真时显示规格 AC4 的标记。没有可选空间时说明"你在本单位没有可用于创作的空间"。
- `console/InstancesPage.tsx`："平台审核试用名单"一节（规格 AC6），加入与移出的确认文案见规格 AC1、AC6。
- 工作台草稿面板：`reviewSource === 'platform'` 的项标"平台待审"；收到 `authoring.trial-removed`（`source: 'platform'`）或 `authoring.closed`（`review-item-invalid` / `platform-*`）后显示说明与"重置工作区"（重置创作实例不清理工作区；安全审查 M1）。
- `api/admin.ts` / `api/authoring.ts`：生成类型。

### 7. 不改的部分

包源进程（`apps/package-source`）、运行时宿主与启动器、中继标注、`kernel-port` / `kernel-dsh`（无内核接触面变化，kernel-surface 不改）、模型网关、数据平面、入库宿主与入库流程。

## 接口改动

**规格阶段不修改任何 YAML**（共享文件）。由 T001 写入（"需要同步的文档"第 1、2 项），随后运行 `pnpm gen:contracts`：

- **`docs/04-api/openapi/authoring.yaml`**：
  - `createAuthoringReviewTrial`：`x-req` 加 `REQ-CH-009`；请求体加 `source: { type: string, enum: [tenant, platform], default: tenant }`；说明加平台分支的判定顺序（规格 AC2 第 1–8 步）、"所属租户"与同意名单、平台审核项只经准备视图、失效即停；错误码加 409 `review-trial-not-allowed`、`review-trial-unavailable`、`review-trial-conflict`（`details` 为 `名@版本`），403 `review-trial-forbidden` 说明扩充到平台分支（不暴露存在性）。
  - `deleteAuthoringReviewTrial`：说明"租户与平台审核项相同"。
  - `TrialItem`：加 `reviewSource: { type: string, enum: [tenant, platform] }`（只在 `origin = review` 时出现）；`versionId` 说明"`reviewSource = platform` 时为平台版本 id"。
  - 文件说明的错误码清单加上述三个码。
- **`docs/04-api/openapi/internal.yaml`**：
  - `PersonalSettings` 加 `platformReviewTrialMembers: { type: array, maxItems: 50, items: { $ref: Id }, uniqueItems: true }`（不加入 `required`：`PUT` 不带即不变，`GET` 总是返回）；`setTenantPersonalSettings` 说明加：只有租户管理员；成员须为本租户在职平台管理员（否则 400 `personal-settings-invalid`）；先移出（保护性，立即生效并停止受影响的创作实例，不因审计失败而拒绝）后加入（授予性，审计失败 503）。
  - `MarketVersionMeta`（租户版本元数据）加 `sourceReviewTainted: boolean`（只读）。
  - `getPlatformMarketVersion` 说明加一句"当前审核人可经 `createAuthoringReviewTrial`（`source: platform`）在所属租户的创作实例中试用（规格 049）"。
  - （实施后审查 M1、L2）`MarketVersionMeta.sourceReviewTainted` 的说明扩到工作区污染与平台版本（晋升自污染的创作版本）；`resetMyWorkspace` / `resetInstanceWorkspace` 说明加"重置后清除该实例工作区的审核污染标记"（也适用于本人的创作实例）。
  - （实施后审查 L7）`authoring.yaml` 的 `createAuthoringReviewTrial` 加 `x-authz: [platform.market.review]`。
- **`docs/04-api/asyncapi/session-events.yaml`**：`authoring.closed.reason` 加 `platform-review-consent-removed`、`platform-role-removed`、`review-item-invalid`；摘要写明停止类原因之后收到 `session.interrupted`，`review-item-invalid` 的重启由恢复监听器恢复会话（重启失败即停止）。
- 不新增路径、不新增 YAML 文件；`docs/04-api/README.md` 不改。

## 数据改动

迁移 `packages/db/migrations/0030_platform_review_trials.sql`（依赖 0029）与 `0031_review_taint_persistence.sql`（实施后安全审查 M1、L2、L3），随后运行 `pnpm db:docs`。

| 对象 | 说明 | 级别 / 加密 |
|---|---|---|
| `tenants.platform_review_trial_members` | `uuid[] not null default '{}'`，≤ 50；只经 `tenant_platform_review_trial_grant` / `_revoke` 修改 | L1 加密:否 |
| `authoring_trials.platform_version_id` | `uuid null`，外键 `platform_plugin_versions(id)`；与 `version_id` 恰有一个非空当且仅当 `origin = 'review'`（替换两条检查约束） | L1 加密:否 |
| `authoring_drafts.review_tainted` | `boolean not null default false`；打包时写入、不可修改 | L1 加密:否 |
| `market_versions.source_review_tainted` | `boolean not null default false`；`origin = 'upload'` 时为 false；插入与选择列授权 | L1 加密:否 |
| `tenant_platform_review_trial_grant`、`tenant_platform_review_trial_revoke` | 见 2.1 | — |
| `platform_review_trial_admissible_internal` | 内部，见 2.3 | — |
| `authoring_trial_admissible`、`authoring_trials_guard`（替换） | 平台审核项分支；触发器 `for share` | — |
| `platform_market_review_trial`、`platform_market_trial_ref`、`platform_market_review_mounted`、`market_platform_exemption_shas` | 见 2.4 | — |
| `platform_review_trial_base_internal`（0030，实施增补） | 内部：去掉同意名单一项的判定（创建时的 `admissible` 与对账原因分类共用） | — |
| `authoring_drafts_state_guard`、`market_versions_origin_guard`（0030 替换，实施增补） | 草稿污染标记不可修改；创作版本不得去掉草稿的污染标记，标记不可修改 | — |
| `authoring_system_trials`（0030 替换，实施增补） | 另返回 `platform`（审计 `source`） | — |
| `kernel_instances.workspace_review_tainted`（0031） | `boolean not null default false`；插入审核污染的准备记录时同一事务置位（触发器 `profile_preparations_review_taint`）；应用角色不能直接清除（触发器 `kernel_instances_review_taint_guard`），只经 `workspace_review_taint_clear(实例, 'workspace-reset' \| 'instance-dropped')` | L1 加密:否 |
| `platform_plugin_versions.source_review_tainted`（0031） | `boolean not null default false`；晋升时由触发器 `platform_versions_review_taint` 从来源租户版本复制，不可修改 | L1 加密:否 |
| `platform_market_version`（0031 重建） | 另返回 `source_review_tainted` | — |
| `platform_market_review_mounted`（0031 替换） | `role` / `consent` 只给持有或曾持有平台审核试用行、或是该版本审核人 / 平台管理员的成员，否则 `review` | — |

授权测试断言：`guling_app` 对 `platform_plugin_versions`、`plugin_package_decisions` 仍没有任何表权限，对 `tenants.platform_review_trial_members` 没有直接写权限；`guling_pkgsrc` 的可执行函数集合不变；新函数对 `public` 不可执行。

删除权（规格 032，5.3 暂停）：`member_erase` 已删除成员的试用行与草稿（规格 043）；恢复时另从各租户的 `platform_review_trial_members` 中移除该成员（需要同步的文档第 8 项注记）。

## 配置

无新配置项。

## 审计

| 事件 | 时机 | 载荷 | 类别 |
|---|---|---|---|
| `authoring.trial-added`（已有，扩充） | 加入平台审核项 | 另加 `source: 'platform'`；`versionId` 为平台版本 id | 授予 |
| `authoring.trial-removed`（已有，扩充） | 本人移除、组合时移除、对账移除 | 另加 `source` | 保护 |
| `authoring.closed`（已有，扩充） | 同意撤回、失去平台身份时停止；审核项失效时立即重启 | `reason` 加 `platform-review-consent-removed`、`platform-role-removed`、`review-item-invalid` | 保护 |
| `tenant.personal-settings-changed`（已有，扩充） | 名单加入 / 移出 | `{ change: 'platform-review-trial-members', op, member, before, after }` | 加入授予（同事务）；移出保护（提交后、重试） |

写入执行者所属租户的链（规格 041）；载荷不含条目文本与文件内容。审计类别（规格 045）不变："插件"含 `authoring.*`，"实例"含 `tenant.personal-settings-changed`（相等匹配）。

## 安全与隐私影响

- **前提**：规格 048 已实施（决定 D-a）——只有平台身份的成员不能自授租户角色、加入空间、开启本地工具或修改同意名单；AC1 的提权链测试锁定。
- **租户隔离**：试用行仍带 `tenant_id` 与成员 GUC 的 RLS；所属租户只取自已认证主体（接口）或实例行（包源、组合）；待审平台归档不进入 `market_archive_visible`，因此不会进入所属租户其他成员的个人实例、创作实例或作者视图；他租户无从取得。
- **角色**：平台身份只用于"是该平台版本的当前审核人"（`platform.market.review` + 数据库中的 `reviewer_id` 与 `platform_admin`）；空间、本地工具、宿主、名额与同意名单都按租户内角色。
- **租户自治**：按成员的同意（决定 D-c），缺省为空，加入须确认代码可能经晋升来自其他单位；数据库每次判定都检查名单；移出立即生效并停止实例。
- **失效即停**：同意撤回、失去平台身份时 `close`；版本离开待审、改派、包决定失效时立即重启；受影响实例从准备记录查找（挂载与正在准备的代），不依赖试用行是否仍在。
- **组合路径不带执行者参数**：`platform_market_trial_ref` 从实例行与试用行推出成员与版本，只在完整的可试用判定为真时给内容；错误即移除（安全 L1）。
- **并发**：触发器在 `for share` 锁下复核，与并发的改派、决定与名单移出串行化（安全 L3）；之后的变化由包源、启动前复核与对账兜底。
- **供应链**：包决定被撤销或失效即不可试用（安全 L5）；创作实例从不构建（不变）。
- **令牌与凭据**、**PEP**、**出域**：不变（规格 043 AC2、AC4）。
- **审计**：加入试用项与加入名单是授予性的（失败即不生效）；移出名单、移除、停止、重启、对账是保护性的。平台版本 id 与杂凑出现在所属租户的审计链中（R156）。
- **残留**：污染期间打包的草稿与提交版本带标记、平台审核项离开后提示重置工作区；工作区的审核污染持久化到实例（`kernel_instances.workspace_review_tainted`，迁移 0031），直到重置工作区或删除实例数据（安全 L6、实施后审查 M1）。
- **敏感数据**：平台归档已经过入库的全文件敏感数据扫描；测试只用合成归档；冲突清单只含平台归档中的包名与版本。
- **"不碰 DSH 内部"**、**共享实例规则**：不变。

## 被否决的更简单方案

1. **为平台审核提供专用的"平台审核租户 / 空间"**（平台管理员自动成为其成员）：需要新的开通流程、宿主固定与名额，等于在平台身份之上隐含租户成员关系（违背规格 048 D4）。
2. **在已开放该条目的某个租户中试用**：平台管理员不是那些租户的成员；待审版本也还没有任何租户开放。
3. **在入库宿主的一次性沙箱中试用**（没有对话、只跑工具）：要新建一条运行与会话路径；ADR-0047 规定在创作实例中试用。
4. **不要求租户同意，或只用一个全租户开关**：初稿用全租户开关（缺省关闭）；安全审查 M2 指出它对本租户所有平台管理员一次性放开，且没有说明代码可能来自其他单位。协调者决定 D-c 改为按成员的名单（缺省为空）、加入须确认来源、每次修改写审计。
5. **要求审核人在所属租户中持有租户管理员角色**：租户管理员角色远大于"允许试用"所需；名单更窄、可审计。
6. **把待审平台版本加入 `market_archive_visible`（或作者视图）并按成员过滤**：可见性函数被个人实例、安装与作者视图共用，任何过滤遗漏都会让未发布代码进入他人实例（同规格 043 被否决方案 6）。
7. **新的试用来源值 `origin = 'platform-review'`**：每个"审核项"判断都要加分支，漏掉任何一处都可能让平台审核项落入草稿豁免；沿用 `review`，遗漏时的结果是按审核项（更严）处理。
8. **复用 `version_id` 存平台版本 id（去掉外键）**：失去引用完整性，且来源无法由约束区分。
9. **新增动作 `platform.market.review-trial`**：要改规格 048 的 `PLATFORM_ONLY` 常量与期望表；试用本就是审核活动。
10. **只在数据库中核对平台身份（服务层不判定）**：服务层的 `can` 是规格 048 源码扫描与授权矩阵的锚点；两层都判定。
11. **不做创建时预检，靠准备失败与组合时移除**：冲突会让审核人的创作实例准备失败、无法启动；预检给出明确原因且不创建实例。
12. **新增路径或新 YAML 文件**：要复制空间与实例的全部规则与错误码；在既有创作接口上加 `source` 更小。
13. **离开待审后只在下一次组合时离开（初稿，同租户审核项）**：安全审查 M1 指出审核人可借长回合继续运行已失效的代码；改为对账立即重启，同意撤回与失去平台身份时立即停止（`drop = false`，保留数据）。
14. **兜底审核一并支持**：需要包源跨租户读取另一租户的未发布分块、把一个租户的未发布代码带进另一租户（决定 D-b：不提供，保留较窄偏离）。
15. **`exemptionFacts` 只补一条查询平台待审版本的 SQL**：仍会留下"审核项分支在成员 RLS 下为空"的问题；改为一个定义者函数统一给出三类杂凑。
16. **组合时也用 `platform_market_review_trial(p_actor, …)`（初稿）**：组合以实例成员充当执行者，数据库无法区分调用路径（安全 L1）；改为不带执行者参数、以实例与试用行推出一切的 `platform_market_trial_ref`。
17. **另建 `platform_market_trial_instances` 按版本或租户排队重新组合（初稿）**：与既有的 `withReviewHooks` 全局对账重复（安全 L4）；改为补齐钩子的操作，受影响实例在对账中从准备记录查找。
18. **移出名单与审计同事务（授予性）**：审计故障时租户管理员无法撤回同意（安全 L2）；改为保护性。
19. **以试用行查找受影响的实例**：试用行可能已被删除而挂载的代仍含该项；改为从准备记录（挂载与正在准备的代）按杂凑查找（安全 M1）。

## 风险

| 编号 | 风险 | 缓解 |
|---|---|---|
| R153 | 待审平台代码（可能来自另一租户的晋升）在所属租户固定的非生产个人宿主上、审核人的创作实例中运行：可调用该空间允许清单中的工具（L2、无标识、写不执行）、改写审核人 `/ws` 中的草稿（R131）、沙箱逃逸可接触同宿主其他创作实例（R134） | 按成员的租户同意（缺省为空、确认来源）；只在审核人本人的创作实例；非生产宿主与网络；审核污染与草稿标记；域内模型；入库扫描；失效即停；安全撤回 5 分钟内停止；R108 的隔离兜底 |
| R154 | 版本离开 `pending-review`（退回、批准、改派）或包决定失效到对账发现之间（操作触发的对账通常为秒级），已挂载的平台审核项仍在运行 | 操作经 `withReviewHooks` 立即触发对账并重启；包源与启动前复核立即拒绝；安全撤回立即停止 |
| R155 | 创建路径的 `platform_market_review_trial(p_actor, …)` 由调用方传入执行者，数据库不能验证它就是当前请求的身份（R122 的延伸） | `p_actor` 只取自已认证主体；docs-gate 把平台函数调用限制在平台调用点文件中，本规格把它们放在 `market.ts`；函数核对审核人、平台标志与所属租户；组合路径不带执行者参数（`platform_market_trial_ref`） |
| R156 | 平台版本 id 与杂凑出现在所属租户的审计链中，所属租户的审计员可得知未发布平台版本的存在 | 只含 id、杂凑与原因；内容与条目文本不入审计；试用本身须该租户同意 |
| R157 | 平台标志在应用之外被去掉（应用中没有此路径）后，运行中的实例要到下一次对账（≤ 10 分钟或 server 启动时）才停止 | 包源与启动前复核立即拒绝；对账停止；运维文档要求去掉平台标志后重启 server 或等待对账 |

实施时写入 `docs/02-architecture/arc42/11-risks.md`（需要同步的文档第 6 项）。

## 需要同步的文档

本规格不改下列共享文件。第 10 项（路线图改序与完成标准）在实施开始前写入；第 1、2 项由 T001 写入；第 3–5、12 项在 T002 之前写入；其余随完成写入。

1. **`docs/04-api/openapi/authoring.yaml`**：见"接口改动"。
2. **`docs/04-api/openapi/internal.yaml`** 与 **`docs/04-api/asyncapi/session-events.yaml`**：见"接口改动"。写入后运行 `pnpm gen:contracts`、`pnpm gen:contracts:check`、`pnpm lint:api`。
3. **REQ-CH-009 实施注记**（`docs/01-requirements/PRD-channel.md`）：第 2 条的"试用"改为"租户市场版本的非兜底审核人，与平台市场版本的当前审核人（在所属租户本人的创作实例中，须在所属租户的平台审核试用名单中，规格 049）；平台版本部分的偏离移除；兜底审核不提供试用（较窄偏离，协调者决定 2026-11-21）"；第 6 条注记加"平台审核试用名单"。
4. **REQ-PLG-004 实施注记**（`docs/01-requirements/PRD-plugins.md`）：第 3 条同上改写（同一措辞："平台版本部分的偏离移除；兜底审核不提供试用（较窄偏离，协调者决定 2026-11-21）"）；REQ-SES-010 第 8 条注记加租户设置 `platformReviewTrialMembers`（缺省为空）。
5. **ADR-0047 注记**（2026-11-21 注记（a）之后追加，决策不变）：平台版本的审核试用在审核人所属租户本人的创作实例中进行，须**按成员的租户同意**——所属租户的租户管理员把该平台管理员列入平台审核试用名单（缺省为空，加入时确认代码可能经晋升来自其他单位，每次修改写审计，移出立即停止受影响实例）；待审平台归档只经以试用行授权的准备视图进入，数据库逐次判定（当前审核人、待审、在职平台管理员、同意名单、包决定未撤销或失效、两级撤回清单）；不进入 `market_archive_visible` 与作者视图；兜底审核不提供试用。
6. **风险**（`docs/02-architecture/arc42/11-risks.md`）：R153–R157（编号暂定，写入时按当时最大编号顺延）。
7. **规格 048 修订记录注记**：9.7a 在 `MarketService.platformReviewTrialTarget` 新增一个 `platform.market.review` 调用点；不改 `PLATFORM_ONLY`。
8. **规格 043 / 045 / 032 修订记录注记**：043 AC11 与设计第 6 节"审核项"含平台审核项；`exemptionFacts` 的修正（现状盘点）；**租户审核项的同一缺口**——`review_trial_admissible_internal` 不核对包决定的撤销或失效，离开待审后也不立即重启（安全 L5、M1 在租户侧的对应项，留作后续）。045 AC6 的"平台版本与兜底审核不提供试用"改为"兜底审核不提供试用"，测试改名（规格 049 AC6）。032（删除权）：恢复时 `member_erase` 另从同意名单中移除该成员。
9. **进展日志**：开始与完成各一条；路线图 9.7a 状态。
10. **路线图**（`docs/06-roadmap/roadmap.md`，决定 D-a、D-b）：
    - "P1"一行（"重新规划"表与"阶段 9 收尾"说明）改为"9.5a ∥ 9.6a；**9.7b → 9.7a**（9.7a 依赖 9.7b 已实施：平台角色不隐含租户角色是平台审核试用的前提；9.7a 在 9.6a 之后）"，删除"9.7b 在 9.7a 之后"的说明；
    - 9.7a 行：描述加"依赖 9.7b（规格 048）已实施；按成员的租户同意（规格 049）"；完成标准改为"平台版本的被分配审核人能在创作实例中试用待审平台版本；包源视图授权的隔离测试通过；平台版本部分的偏离移除；兜底审核不提供试用（较窄偏离，协调者决定 2026-11-21）"；
    - 9.7b 行：删除"与 9.7a 都改控制台：在 9.7a 之后"；`replan-2026-11-19.md` 不改（路线图为唯一事实来源）。
11. **运维文档**（`docs/07-operations/plugin-market.md`）新增"平台审核试用"一节：同意名单的维护与含义；没有创作参考行的**待审**平台版本不能重新检查（`recheckable` 不接受 `pending-review`），须退回后以新版本号重新导入；改派、退回、包决定撤销与移出名单的影响（立即重启或停止）；在应用之外去掉平台标志后应重启 server 或等待对账（R157）。
12. **需求术语表**（`docs/01-requirements/glossary.md`）：加"所属租户""平台审核项""平台审核试用名单"三条（释义同规格"术语"）。

CLAUDE.md 不变（例外不扩大；"实例安全"已含创作实例）。

## 验证方式

| AC | 文件 |
|---|---|
| AC1 | `apps/server/test/authoring-platform-review.isolation.test.ts`；`packages/db/test/platform-review-trials.isolation.test.ts` |
| AC2 | `apps/server/test/authoring-platform-review.isolation.test.ts`；`packages/core/test/authoring-platform-review.test.ts`（判定顺序，以替身端口）；`apps/server/test/authoring-ac.isolation.test.ts`（租户回归） |
| AC3 | `apps/package-source/test/package-source-db.isolation.test.ts`（新增平台审核项一组）；`packages/db/test/platform-review-trials.isolation.test.ts`；`apps/package-source/test/author-view.isolation.test.ts`（回归） |
| AC4 | `packages/core/test/authoring-platform-review.test.ts`；`packages/core/test/authoring-preparation.test.ts`（审核污染与豁免）；`packages/db/test/platform-review-trials.isolation.test.ts`（`market_platform_exemption_shas`）；`apps/server/test/authoring-market-rows.isolation.test.ts`（准备，替身宿主）；`apps/server/test/authoring-platform-review.isolation.test.ts`（组合中途去掉平台标志 / 停用成员、草稿标记） |
| AC5 | `apps/server/test/authoring-platform-review.isolation.test.ts`；`packages/core/test/authoring-platform-review.test.ts`（对账顺序与逐步隔离、立即重启失败即停止）；`apps/server/test/review-hooks.test.ts`（钩子的失败路径与过期任务）；`packages/db/test/platform-review-trials.isolation.test.ts`（`platform_market_review_mounted` 的原因分类） |
| AC6 | `apps/workbench/test/console/review.test.tsx`；`apps/workbench/test/console/platform-review-trial.test.tsx`；`apps/workbench/test/authoring/drafts-panel.test.tsx` |
| AC7 | `apps/server/test/authoring-platform-review.isolation.test.ts` |
| AC8 | `e2e/authoring/platform-review-trial.isolation.test.ts`；夹具 `e2e/fixtures/dsh-plugins/platform-review-echo`（合成） |
| AC9 | `e2e/browser/platform-review-trial.spec.ts` |

**静态检查**：docs-gate `platform-functions.ts` 不改——它把平台函数的调用限制在平台调用点文件中，本规格的四个平台函数都在 `packages/db/src/market.ts` 调用（`pnpm docs:check`）；规格 048 的源码扫描不因本步增加 `.platformAdmin` 记号。

**命令**：`pnpm check`（T001 之后）、`pnpm test:isolation`、`pnpm stack:up && pnpm stack:smoke`、`pnpm e2e platform-review-trial`、`pnpm docs:check`、`pnpm lint:api`、`pnpm gen:contracts:check`。不改内核适配层，`pnpm test:contract` 只作回归。

**审查**：`security-reviewer`（设计已审，实施后再审一次，必须）、`docs-consistency-reviewer`；不涉及 `kernel-port` / `kernel-dsh`，不需要 `kernel-boundary-reviewer`。

## 修订记录

- 2026-11-21 初稿（draft）。
- 2026-11-21 按设计审查（安全：未通过——H1、M1、M2、L1–L6；文档：修后批准）与协调者决定 D-a、D-b、D-c 修订（逐项见规格修订记录）：规格 048 为硬前提与路线图改序（第 1 节、需要同步的文档第 10 项）；全租户开关改为按成员的同意名单与授予 / 撤回函数（2.1）；失效即停与 `platform_market_review_mounted`（2.4、3.2）；组合改用 `platform_market_trial_ref`（2.4、3.3）；移出名单为保护性；触发器 `for share`（2.3）；补齐 `withReviewHooks`、去掉 `platform_market_trial_instances`（第 5 节）；包决定撤销 / 失效（2.3）；草稿与版本的污染标记（2.2、3.2）；文档：重新检查与撤回的适用状态、3.2 的方法名改为注入的 `PlatformMarketRepository.reviewMounted`、R155 与 docs-gate 的措辞、需要同步的文档第 10–12 项；被否决方案 4、13、14 改写，新增 16–19；风险加 R157。批准（autonomous, 2026-11-21）。
- 2026-11-22 实施与实施后安全审查（有条件通过，无高项；M1、M2、L1–L7 已修）修订（仍为 approved）。实施偏离逐项：
  1. 草稿的污染标记由仓储在插入 SQL 中读取（挂载代标记 ∨ 实例工作区标记；实例行读取不到按已污染），不经 `ports.mountedReviewTainted`。
  2. 租户版本的 `source_review_tainted` 由插入 SQL 从草稿复制，不经 `submitAuthoredVersion` 参数；`market_versions_origin_guard` 拒绝去掉草稿污染的创作版本。
  3. `authoring_system_trials` 替换为另返回 `platform`（本设计原写"不改"；审计 `source` 需要它）。
  4. `platform_market_trial_ref` 直接以 `platform_review_trial_admissible_internal` 判定（比经 `authoring_trial_admissible` 更窄）。
  5. `platform_market_review_mounted` 只看准备记录中 `origin = review` 的项，排除同杂凑且成员仍可试用的租户审核项；0031 起 `role` / `consent` 只给与平台审核有关的成员（L3）。
  6. 包决定失效另含"漏洞接受已过期但尚未做过期处理"。
  7. "立即重启"沿用成员"立即重启"路径，会话由恢复监听器恢复、不另标中断（L4）；重启失败或未发生即停止（L1）。
  8. 平台分支的处理器不预先核对空间，由服务在第 7 步核对（403 `authoring-forbidden`）。
  9. 工作区污染持久化到实例（0031，M1），草稿面板改为提供"重置工作区"；晋升版本携带污染标记（0031，L2）。
  10. 对账先执行平台审核项的停止 / 重启，其后各步骤与逐行重新组合各自隔离（M2）；过期任务与钩子失败路径同样触发对账（L5）。
  数据改动、接口改动与验证方式表已按实施更新。
