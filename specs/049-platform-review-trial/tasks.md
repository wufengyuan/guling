---
status: approved (autonomous, 2026-11-21)
spec: 049-platform-review-trial
---

# 任务

## 前置

- 规格 049 的 spec 与 design 已经设计审查（安全：未通过后按 H1、M1、M2、L1–L6 修订；文档：修后批准）与协调者决定 D-a、D-b、D-c 修订并批准（autonomous, 2026-11-21）。
- **规格 048 已实施**（9.7b，决定 D-a 的硬前提）：`can(p, 'platform.market.review')` 存在；只有平台身份的成员对 `setMemberTenantRoles`、`putSpaceMember`、`putSpaceConfig`、`setTenantPersonalSettings` 得到 403。未实施即不开始本步。
- 9.6a（规格 046）已合入（同改市场 / 入库代码）。
- 设计"需要同步的文档"第 10 项（路线图 P1 改为 9.7b → 9.7a、9.7a 完成标准：平台版本部分的偏离移除；兜底审核不提供试用（较窄偏离，协调者决定 2026-11-21））已由协调者写入；第 3–5、12 项（REQ-CH-009、REQ-PLG-004 / REQ-SES-010 注记、ADR-0047 按成员同意的注记、术语表）已写入；第 1、2 项（YAML）由 T001 写入。
- 迁移编号：开始实施时以 `packages/db/migrations` 的最大编号 + 1 为准（暂定 0030）。

## 实施代理的简报

- 不读取 `deploy/compose/.env` 与 `deploy/compose/.generated/`；不打开 `packages/core/test/fixtures/injection/blind/*`。
- 不执行宿主级 Docker 清理，只操作 `guling` 项目的容器、卷与网络；临时文件放 `.tmp/p049/`。
- 只用合成数据与合成归档（`@guling-e2e/platform-review-echo`）；夹具源码中不出现手机号、身份证号或登记格式的形状（入库扫描会判 `sensitive-root`）。
- 平台函数（`platform_market_*`、`market_platform_*`）只在 `packages/db/src/market.ts` 调用；`packages/db/src/authoring.ts` 不调用任何平台函数。
- 组合路径只用 `platform_market_trial_ref(实例, 试用行)`；`platform_market_review_trial(p_actor, …)` 只在创建时以已认证主体调用。
- 不新增 `.platformAdmin` 读取点：平台身份只经 `can(p, 'platform.market.review')`。
- 不改包源进程、运行时宿主、中继、`kernel-port` / `kernel-dsh`；可见性只在数据库函数中扩展。
- 任何环节不确定即拒绝：判定函数出错、名单读取失败、市场事实读取失败、污染标记读取失败——一律按"不可试用 / 不豁免 / 已污染"处理；保护性动作（移出名单、停止、重启、移除）不因审计失败而停止。
- 每个任务先写测试（测试名以 REQ / NFR 编号开头，名称取自规格各 AC），看到失败后再实现。

## 任务

- [x] **T001** 接口：按设计"接口改动"修改 `docs/04-api/openapi/authoring.yaml`（`createAuthoringReviewTrial` 的 `source`、错误码、`TrialItem.reviewSource`、文件说明）、`internal.yaml`（`PersonalSettings.platformReviewTrialMembers`、`MarketVersionMeta.sourceReviewTainted`、`setTenantPersonalSettings` 与 `getPlatformMarketVersion` 说明）与 `asyncapi/session-events.yaml`（`authoring.closed.reason` 三个新值）；运行 `pnpm gen:contracts`。
  - 关联：REQ-PLG-004、REQ-CH-009、REQ-SES-010、REQ-CH-008；验证：`pnpm gen:contracts:check && pnpm lint:api && pnpm docs:check`。
- [x] **T002** 数据库隔离测试先行（新文件 `packages/db/test/platform-review-trials.isolation.test.ts`；验证：`COMPOSE_PROFILES=isolation pnpm vitest run --project isolation packages/db/test/platform-review-trials.isolation.test.ts` 在预期处失败）
  - 名单函数：`tenant_platform_review_trial_grant` 只接受本租户在职租户管理员为执行者（只有平台标志 `42501`）、只接受本租户在职平台管理员为对象、同事务写审计（审计插入失败即回滚）；`_revoke` 不写审计、总能提交；应用角色不能直接写该列。
  - `REQ-PLG-004 审核状态、审核人、平台标志、同意名单、包决定或撤回清单变化后包源与启动前复核立即拒绝`（逐项断言 `authoring_trial_admissible`、`pkgsrc_archive_index` / `pkgsrc_archive_chunk`、`market_generation_admissible` 为假或无行；全局撤回清单与平台标志以直接写库模拟）。
  - 试用行约束：`origin = 'review'` 时 `version_id` 与 `platform_version_id` 恰有一个；触发器拒绝非审核人、非待审、不在名单、杂凑不符的平台审核行（`review-trial-forbidden`）；触发器与并发的改派在 `for share` 下串行（两个事务的交错用例）；成员 RLS 照常。
  - `platform_market_trial_ref`：只对本租户、本实例、平台审核行且完整可试用时返回内容；他实例的试用行、移出名单后、平台标志去掉后均无行。
  - `platform_market_review_mounted`：挂载代与正在准备的代各一例，按 `consent` / `role` / `review` 分类；试用行已删除时仍能从准备记录找到。
  - `REQ-PLG-005 重建豁免的市场事实包含任何状态的平台版本与审核试用行的杂凑`（db 部分：`market_platform_exemption_shas`，他租户的不返回）。
  - `authoring_drafts.review_tainted` 不可修改；`market_versions.source_review_tainted` 在 `origin = 'upload'` 时只能为 false。
  - 授权：`guling_app` 对 `platform_plugin_versions`、`plugin_package_decisions` 仍无表权限；`guling_pkgsrc` 的可执行函数集合不变；新函数对 `public` 不可执行；`platform_market_review_trial` 对非平台管理员 `42501`、不可试用时内容列为空。
- [x] **T003** 迁移与数据字典（`packages/db/migrations/0030_platform_review_trials.sql`，设计第 2 节与"数据改动"；先以 `pg_constraint` 查出 0027 中两条未命名检查约束的实际名称再按名删除；新列注释标数据级别与加密；验证：`pnpm db:docs`、T002 转绿、`pnpm docs:check`）
  - 关联：REQ-PLG-004、REQ-SES-010、REQ-PLG-005、NFR-SEC-008。
- [x] **T004** 包源隔离测试（`apps/package-source/test/package-source-db.isolation.test.ts` 新增一组；验证：`COMPOSE_PROFILES=isolation pnpm vitest run --project isolation apps/package-source/test/package-source-db.isolation.test.ts apps/package-source/test/author-view.isolation.test.ts`）
  - `REQ-PLG-004 待审平台归档只经审核人本人创作实例的准备视图提供`；`REQ-PLG-004 待审平台归档不在作者视图、个人实例、同租户他人与他租户实例的视图中`；`REQ-KER-011 租户版本审核试用与个人实例准备路径不变`。
  - 包源代码不改；若这一组在 T003 之后不能直接通过，先回到设计确认原因（不在包源中加分支）。
- [x] **T005** core 单测先行（新文件 `packages/core/test/authoring-platform-review.test.ts`，改 `authoring-preparation.test.ts`；验证：`pnpm vitest run --project unit packages/core/test/authoring-platform-review.test.ts packages/core/test/authoring-preparation.test.ts` 在预期处失败）
  - `AuthoringService.reviewTrial(…, 'platform')` 的判定顺序（规格 AC2 第 1–8 步，以替身端口）：`platform.market.review` 失败、不可试用、不在名单、需要构建、内核或创作参考行缺失、冲突各自的错误码；空间访问先于内核版本读取；预检失败不创建实例；审计失败不写行。
  - 对账：`reviewMounted` 的三类原因分别走 `close(…, 'platform-review-consent-removed' | 'platform-role-removed', false)` 与立即重启；单个失败不影响其余；审计失败时照常执行。
  - `REQ-PLG-005 平台审核项按审核项处理：污染该代且不享受草稿豁免`；`REQ-PLG-005 缺少创作参考行、需要构建或数据类别的平台审核项在组合时被移除`；`reviewTrialRef` 报错（含 `42501`）即 `admissible: false`、该项移除、其余照常；`REQ-PLG-005 重建豁免的市场事实包含任何状态的平台版本与审核试用行的杂凑`（core 部分：事实读取失败即全部命中）。
  - 污染标记：打包时读取挂载代的 `review_tainted`，读取失败按 true；提交时复制到版本。
- [x] **T006** 实现 core 与仓储（设计第 3、4 节；验证：T005 转绿；`pnpm test`）
  - `market-service.ts`：`platformReviewTrialTarget`（`can(p, 'platform.market.review')` + `PlatformMarketRepository.reviewTrialVersion`）；`submitAuthoredVersion` 写 `source_review_tainted`。
  - `authoring-service.ts`：`reviewTrial` 的 `source`、对账扩展（`reviewMounted`、`close`、立即重启）、`onPlatformReviewConsentRevoked`、草稿污染标记、审计载荷 `source`。
  - `effective-set.ts`：`reviewSource` 字段（判定不变）。
  - `packages/db/src/market.ts`：`reviewTrialVersion`、`reviewTrialRef`（错误映射为不可试用）、`reviewMounted`；`exemptionFacts` 改用 `market_platform_exemption_shas`；版本元数据加 `sourceReviewTainted`。`packages/db/src/authoring.ts`：`platform_version_id` 与 `review_tainted` 的读写。`packages/db/src/personal.ts`：名单读取、授予与撤回。
  - 关联：REQ-PLG-004、REQ-PLG-005、REQ-KER-011。
- [x] **T007** server 隔离测试先行，再接处理器与组合根（新文件 `apps/server/test/authoring-platform-review.isolation.test.ts`；`handlers/authoring.ts`、个人实例设置处理器、`composition.ts`（`REVIEW_CHANGING_OPS`、试用源、`reviewMounted` 注入）；验证：`COMPOSE_PROFILES=isolation pnpm vitest run --project isolation apps/server/test/authoring-platform-review.isolation.test.ts apps/server/test/authoring-ac.isolation.test.ts apps/server/test/authoring-market-rows.isolation.test.ts` 先红后绿）
  - AC1：`REQ-PLG-004 平台审核试用名单缺省为空，只有租户管理员能加入平台管理员且写审计`、`REQ-PLG-004 移出平台审核试用名单立即生效、停止受影响的创作实例且不因审计失败而拒绝`、`REQ-TEN-002 只有平台身份的成员不能为平台审核试用自行打通前提：自授租户角色、加入空间、开启本地工具、加入同意名单一律 403`（四步依次 403，每步之后数据库状态与审计计数不变）。
  - AC2：`REQ-PLG-004 平台版本的被分配审核人能把待审平台版本装进本人创作实例试用`、`REQ-PLG-004 非平台管理员、非当前审核人、非待审与他人改派后的平台版本不能试用且不暴露存在性`、`REQ-PLG-004 不在同意名单、需要构建、缺少创作参考行、包决定被撤销或与本租户可见范围冲突的平台版本不能试用`、`REQ-TEN-002 平台审核试用不授予任何租户角色：空间访问、本地工具与名额按成员本人`、`REQ-PLG-004 租户审核试用的行为不变`。
  - AC4：`REQ-PLG-005 组合时平台标志被去掉或成员停用的平台审核项被移除且组合不失败`、`REQ-PLG-005 审核污染期间打包的草稿与其提交的版本带污染标记`、`REQ-PLG-005 平台审核项的创作实例准备只从准备视图取得包且可追溯`（`authoring-market-rows.isolation.test.ts` 新增，替身宿主）。
  - AC5：`REQ-PLG-004 平台版本的决定与改派立即重启受影响的创作实例`（含改派到另一租户的平台管理员）、`REQ-PLG-004 平台重新检查、撤回请求处理、包决定撤销与同意名单修改触发对账`、`REQ-PLG-004 平台标志在应用外被去掉后对账停止受影响的创作实例`、`REQ-PLG-004 对账移除失效的平台审核项`。
  - AC7：`REQ-AUD-001 平台审核试用的审计写入失败即不生效，移除、移出名单与停止照常执行`。
- [x] **T008** 控制台与工作台（测试先行：`apps/workbench/test/console/review.test.tsx`、新文件 `apps/workbench/test/console/platform-review-trial.test.tsx`、`apps/workbench/test/authoring/drafts-panel.test.tsx`；实现 `ReviewPage.tsx`、`InstancesPage.tsx`、草稿面板；验证：`pnpm vitest run --project web apps/workbench/test/console apps/workbench/test/authoring` 先红后绿）
  - `REQ-CH-009 平台版本的当前审核人在审核页看到在创作实例中试用`；`REQ-CH-009 兜底审核不显示试用按钮`（由 `REQ-CH-009 平台版本与兜底审核不显示试用按钮` 改名，去掉平台版本一半）；`REQ-CH-009 租户管理员维护平台审核试用名单，加入须确认代码可能来自其他单位`；`REQ-CH-009 租户审核页显示审核污染期间打包的标记`；`REQ-CH-008 草稿面板标明平台待审试用项并在其离开后提供重置工作区`。
- [x] **T009** 完整栈与浏览器端到端（夹具 `e2e/fixtures/dsh-plugins/platform-review-echo`，经 `pnpm plugin-fixtures:build --write` 生成；`e2e/authoring/platform-review-trial.isolation.test.ts`；`e2e/browser/platform-review-trial.spec.ts`；验证：`pnpm stack:up` 后 `COMPOSE_PROFILES=isolation pnpm vitest run --project isolation e2e/authoring/platform-review-trial.isolation.test.ts` 与 `pnpm e2e platform-review-trial` 通过）
  - AC8：`REQ-PLG-004 平台审核人在创作实例中调用待审平台版本的工具`、`NFR-SEC-008 平台待审归档不能经同租户其他成员的创作实例或个人实例取得`、`REQ-PLG-004 不在所属租户同意名单中时平台审核试用被拒，移出名单后实例立即停止`。
  - AC9：`REQ-CH-009 平台管理员在控制台把待审平台版本加入创作实例试用后批准`（平台管理员 B 只有平台身份、在所属租户中是普通空间成员，由租户管理员列入名单；合成账号按 `global-setup.ts` 的运行记录建立与清理）。
- [ ] **T010** 完成的定义与同步（验证：全部通过）
  - `pnpm check`；`pnpm test:isolation` 全量一次（全新栈）；`pnpm stack:up && pnpm stack:smoke`；`pnpm e2e` 全量；`pnpm docs:check`；`pnpm gen:contracts:check`；`pnpm test:contract`（回归，未改内核适配层）。
  - 审查：实施后的安全审查（必须）；文档一致性审查。
  - 交协调者：设计"需要同步的文档"第 6–9、11 项（R153–R157、规格 048 / 043 / 045 / 032 修订记录注记含租户审核项的同一缺口、进展日志与路线图 9.7a 状态、运维文档"平台审核试用"一节——含"待审版本缺少创作参考行须以新版本号重新导入"）。

## 实施状态（实施代理维护，中断后从这里接续）

- 2026-11-21 规格起草（draft）。
- 2026-11-21 设计审查：安全未通过（H1、M1、M2、L1–L6），文档修后批准；按协调者决定 D-a（规格 048 为硬前提、路线图改序）、D-b（兜底审核不提供试用，较窄偏离）、D-c（按成员的同意名单）与全部审查项修订；批准（autonomous, 2026-11-21）。尚未开始实施；等待规格 048 实施完成。
- 起草时的核对（T002 / T006 复核）：
  - 包源的平台分块读取路径已存在（`pkgsrc_archive_index` / `pkgsrc_archive_chunk` 按杂凑回落到 `platform_plugin_versions` / `platform_archive_chunks`），授权只差 `authoring_trial_admissible` 的平台分支。
  - `PgTenantMarketRepository.exemptionFacts` 中"`authoring_trials` 的审核项"查询在只设 `app.tenant_id` 的事务中运行，受成员 RLS 限制而为空；平台部分只含 `market_platform_catalog()`。T002 / T005 的豁免用例应先在现有代码上失败。
  - 0027 中 `authoring_trials` 的两条检查约束未命名；`review_trial_admissible_internal` 的最新定义在 0028。
  - `withReviewHooks`（`apps/server/src/composition.ts`）现有 `REVIEW_CHANGING_OPS` 不含 `recheckPlatformMarketVersion`、`resolveRevocationRequest`、`revokePackageDecision`；`MarketService.recheckable` 不接受 `pending-review`；撤回只适用于已发布 / 撤回的版本。
  - 应用中没有清除 `members.platform_admin` 的路径（应用角色无写权限），平台标志的去掉只能在应用之外发生（R157）。
- **2026-11-22 实施（实施代理，步骤 9.7a 改为 doing）**：9.7b（规格 048，提交 7e0c35e）已实施，前提成立。迁移编号 0030。
  - **已完成（代码、单元与 web 测试、文档）**：
    - T001 接口：`authoring.yaml`（`source`、三个新错误码、`TrialItem.reviewSource`）、`internal.yaml`（`PersonalSettings.platformReviewTrialMembers`、`MarketVersionMeta.sourceReviewTainted`、两处说明）、`session-events.yaml`（`authoring.closed.reason` 三个新值）；`pnpm gen:contracts`、`lint:api` 通过。
    - T003 迁移 `0030_platform_review_trials.sql`（名单列与授予 / 撤回函数、`platform_version_id` 与两条命名检查约束（0027 的两条未命名约束在迁移中按 `pg_get_constraintdef` 查名删除）、草稿与版本的污染标记、`platform_review_trial_base_internal` / `_admissible_internal`、替换 `authoring_trial_admissible` / `authoring_trials_guard` / `authoring_drafts_state_guard` / `market_versions_origin_guard` / `authoring_system_trials`、四个应用 / 系统函数）；已在开发库以回滚事务试跑并冒烟调用全部新函数，随后 `pnpm db:migrate` 应用到开发库、`pnpm db:docs` 重新生成数据字典。**注意**：0030 已应用到开发库（schema_migrations 记录了其杂凑）；若之后修改 0030，须先 `pnpm stack:reset`（或在全新栈上验证），否则迁移器报"modified after being applied"。
    - T005 / T006 core 与仓储：`AuthoringService.reviewTrial(…, 'platform')`（规格 AC2 顺序）、`sweepPlatformReviewMounted`（对账：consent / role 停止、review 立即重启）、`onPlatformReviewConsentRevoked`；`MarketService.platformReviewTrialTarget`；`withPlatformReviewRefs`（组合时经 `platform_market_trial_ref` 补全，报错即不可试用）；`PgPlatformMarketRepository.reviewTrialVersion / reviewTrialRef / reviewMounted`、`exemptionFacts` 改用 `market_platform_exemption_shas`、版本元数据 `sourceReviewTainted`；`PgDraftRepository` 的 `platform_version_id` 读写与草稿污染标记；`PgPersonalStore` 的名单读取、授予与撤回。测试 `packages/core/test/authoring-platform-review.test.ts`（14 例）通过。
    - T007 处理器与组合根：`createAuthoringReviewTrial` 的 `source`（平台分支不预先核对空间，由服务按规格顺序核对）；个人实例设置处理器的名单求差（先移出、提交后保护性审计并强制对账，再逐个加入）；`REVIEW_CHANGING_OPS` 加 `recheckPlatformMarketVersion`、`resolveRevocationRequest`、`revokePackageDecision`（并导出供测试）；试用源接 `withPlatformReviewRefs`；端口 `platformReviewTarget`、`canEnterSpace`（403 `authoring-forbidden`）、`spaceKernelVersion`、`restartNow`、`reviewMounted`。
    - T008 控制台与工作台：审核页（平台版本的当前审核人可试用、`source: platform`、错误码文案、兜底审核说明改写、没有空间的说明、租户版本污染标记）、"个人实例与名额"的"平台审核试用名单"、草稿面板"平台待审"标签与离开后的说明、时间线三个新的关闭原因。web 测试 `apps/workbench/test/console/platform-review-trial.test.tsx`（8 例）、`review.test.tsx` 改名用例、`drafts-panel.test.tsx` 两例通过。
    - 文档：REQ-CH-009 / REQ-PLG-004 / REQ-SES-010 注记、ADR-0047 注记、术语表三条、风险 R153–R157、规格 048 / 045 / 032 注记；路线图 9.7a 行（第 10 项，此前未写入）与进展日志开始条目。
    - `pnpm check` 通过（lint、依赖边界、类型检查、266 个测试文件 2211 例、文档门禁、契约生成核对、API lint）。
  - **已写但未运行（需要数据库 / 栈，磁盘 11 GiB < 15 GiB）**：T002 `packages/db/test/platform-review-trials.isolation.test.ts`；T004 `apps/package-source/test/package-source-db.isolation.test.ts` 新增"平台待审归档的包源视图"一组；T007 `apps/server/test/authoring-platform-review.isolation.test.ts`。这些测试是在实现之后补写的（先红后绿未能验证），首次运行时预计需要小修。
  - **待执行（磁盘）**：
    1. `df -h .` ≥ 15 GiB 后：`COMPOSE_PROFILES=isolation pnpm stack:up`（全新栈；0030 已在开发库应用，若改过 0030 先 `pnpm stack:reset`）。
    2. `COMPOSE_PROFILES=isolation pnpm vitest run --project isolation packages/db/test/platform-review-trials.isolation.test.ts apps/package-source/test/package-source-db.isolation.test.ts apps/package-source/test/author-view.isolation.test.ts apps/server/test/authoring-platform-review.isolation.test.ts apps/server/test/authoring-ac.isolation.test.ts apps/server/test/authoring-market-rows.isolation.test.ts packages/db/test/authoring.isolation.test.ts packages/db/test/market.isolation.test.ts`，修到全绿；然后 `COMPOSE_PROFILES=isolation pnpm test:isolation` 全量。
    3. T009（未开始）：合成夹具 `e2e/fixtures/dsh-plugins/platform-review-echo`（`pnpm plugin-fixtures:build --write`，含参考准备，需要镜像）、`e2e/authoring/platform-review-trial.isolation.test.ts`（AC8）、`e2e/browser/platform-review-trial.spec.ts`（AC9）；镜像按 `.tmp/p044/build-images.sh all`（`TRIVY_DIST_DIR=.tmp/p041/t001/e1/dl`，不重新下载 Trivy 库）。
    4. `pnpm stack:smoke`、`pnpm e2e`（全量）、`pnpm docs:check`、`pnpm test:contract`（回归）。
    5. 审查：实施后的安全审查（必须）、文档一致性审查。
  - **AC4 的两个 server 隔离用例已补写（未运行，待执行（磁盘））**：`apps/server/test/authoring-market-rows.isolation.test.ts` 新增 `REQ-PLG-005 平台审核项的创作实例准备只从准备视图取得包且可追溯` 与 `REQ-PLG-005 组合时平台标志被去掉或成员停用的平台审核项被移除且组合不失败`（以 `/api/platform/market/imports` 导入合成归档，审核人 p2 经名单同意）；随第 2 步的隔离测试一起运行。
  - **与设计的偏离**（交协调者）：见进展日志与本步报告——草稿污染标记在仓储 SQL 中读取挂载代（不经 `ports.mountedReviewTainted`），版本的 `source_review_tainted` 在插入时由 SQL 从草稿复制（不经 `submitAuthoredVersion` 参数），并以 `market_versions_origin_guard` 拒绝去掉污染的创作版本；`authoring_system_trials` 替换为另返回 `platform`（设计写"不改"，审计 `source` 需要它）；`platform_market_trial_ref` 直接以 `platform_review_trial_admissible_internal` 判定（比经 `authoring_trial_admissible` 更窄，避免同杂凑的租户审核行放行）；`platform_market_review_mounted` 只看准备记录中 `origin = review` 的项，并排除同杂凑且该成员仍可试用的租户审核项；包决定失效另含"漏洞接受已过期但尚未做过期处理"；"立即重启"不另标会话中断（沿用成员"立即重启"路径：先发 `authoring.closed { review-item-invalid }`，再以新组合重启）。
  - **共享文件（规格 047 提交后由协调者放行，已写入）**：规格 043 修订记录注记（第 8 项，含租户审核项的同一缺口）、`docs/07-operations/plugin-market.md`"平台审核试用"一节（第 11 项）；租户审核项缺口另记入进展日志后续。
- **2026-11-22 实施后安全审查修订（M1、M2、L1–L7）**：迁移 `0031_review_taint_persistence.sql`（不改已应用的 0030；已在开发库回滚事务试跑、`pnpm db:migrate` 应用、`pnpm db:docs`）；core 对账顺序与逐步隔离、立即重启的停止回退；server 的工作区重置清除污染、实例删除清除污染、过期任务与钩子失败路径触发对账；控制台 / 工作台的平台版本污染标记与"重置工作区"；接口说明与 `x-authz`。单元与 web 测试（core 2 例、server 钩子 1 例、web 2 例）通过；`pnpm check` 通过。
  - **已写但未运行（待执行（磁盘），随第 2 步一起运行）**：db 隔离 `REQ-PLG-005 平台审核项离开并重建后打包的草稿仍带污染标记，直到重置工作区`、`REQ-PLG-005 晋升审核污染的创作版本时平台审核页显示污染标记`、`platform_market_review_mounted` 用例扩展（L3）；server 隔离 `REQ-PLG-005 平台审核项离开并重建后打包的草稿仍带污染标记，直到重置工作区`；包源隔离 `REQ-PLG-004 待审平台归档不在审核人本人的个人实例与另一空间中无试用行的创作实例的视图中（安全审查 L6）`。0031 也已应用到开发库：修改它之前先 `pnpm stack:reset`。
- **2026-11-22 文档审查修订（7 项必改、3 项建议）**：规格 / 设计的"重置工作区"措辞、偏离清单（修订记录同一编号）、设计的数据改动表 / 接口改动 / 总览计数 / AC5 验证表；PRD 旧推迟注记的改写说明；`session-events.yaml` 的 `session.interrupted` 适用范围与 `restarted` 字段，时间线区分已重启与已停止；R131 / R153、规格 043 注记、运维文档两条。新增测试：core `REQ-PLG-005 重建豁免的市场事实包含任何状态的平台版本与审核试用行的杂凑`（通过）、web 时间线一例（通过）；server 隔离 `REQ-PLG-005 审核污染期间打包的草稿与其提交的版本带污染标记`（已写，未运行，随待执行第 2 步运行）。草稿面板测试改名为 `REQ-CH-008 草稿面板标明平台待审试用项并在其离开后提供重置工作区`。
- **2026-11-22 全栈验证（验证代理；镜像从 `main` 的干净 worktree `.tmp/verify-p1/wt` 构建，全新隔离栈；日志 `.tmp/verify-p1/logs/`）**：
  - T002 `packages/db/test/platform-review-trials.isolation.test.ts`、T004 包源两个文件：全量隔离中通过（`19-test-isolation.log`）。
  - T007：全量中 `authoring-platform-review`、`authoring-ac`、`authoring-market-rows` 等因替身入库宿主缺 `GULING_INTAKE_HMAC_ALG`（规格 021 的变化）失败，修复提交 **0eecbb0**；首次运行的三处测试问题修正提交 **773bc87**（`authoring-market-rows` 的租户创作名额、`authoring-platform-review` 比较时含 traceId、`personal-instances` 的期望缺 `platformReviewTrialMembers`）；重跑通过（`20-iso-rerun-server.log`、`21-iso-rerun-049.log`、`21b-iso-amrows.log`）。
  - T009：夹具 `platform-review-echo`（提交 **b63c9f5**，`plugin-fixtures:build --write` 生成 rc.1 / rc.2 参考行，其余夹具不变）；AC8 `e2e/authoring/platform-review-trial.isolation.test.ts` 4 / 4（`22-iso-ac8.log`）；AC9 `e2e/browser/platform-review-trial.spec.ts` 通过（`24c-e2e-ac9.log`）；提交 **bb18453**（含 `multiuser-demo` 第 1 步：平台版本的被分配审核人现在有试用按钮）。AC9 的 skill 断言改为经脚本化模型的 `@has:review-notes`（会话 skill 接口只列个人实例会话）。
  - T010 未完成：全量隔离仍有不属于本步的失败（见验证报告：4.4 / 4.8 / 规格 021 / 规格 050 各项），`pnpm e2e` 全量中本步两项已修复后单独重跑通过。

