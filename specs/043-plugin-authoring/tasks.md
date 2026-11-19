---
status: approved (autonomous, 2026-11-19)
spec: 043-plugin-authoring
---

# 任务

## 前置

- 规格 043 的 spec 与 design 已批准；协调者决定 1–6 已写入规格"决定"（2026-11-19）。
- 规格 042（9.4）已提交：本规格的工作台改动落在 042 新建的文件上，迁移 0027 依赖 0026。
- 规格批准时由协调者写入的文档（REQ-CH-008 实施注记、路线图 9.5 注记）已就绪；ADR-0045 注记与 kernel-surface 不在前置中（分别由 T002 与 T014 写入）。
- 9.3（规格 041）与 9.2（规格 040）已完成；ADR-0044、ADR-0045、ADR-0047 已接受（开发阶段）。
- 不依赖 9.6、9.7 与暂停的步骤（4.3c、4.10、阶段 7–8）；数据插件相关只留钩子。
- 已知状态：规格阶段写入的 YAML 未生成契约，T002 之前 `pnpm check` 的 `gen:contracts:check` 失败。

## 实现代理的简报

- 不读取 `deploy/compose/.env` 与 `deploy/compose/.generated/`，不递归搜索 `deploy/compose`；不打开 `packages/core/test/fixtures/injection/blind/*`。
- 不执行宿主级 Docker 清理，只操作 `guling` 项目的容器、卷与 slice；临时文件与实测脚本放 `.tmp/p043/`。
- 测试、夹具、工作区样例与敏感数据样本只用合成数据（合成身份证号、手机号与登记格式的合成病历号）。
- 宿主侧（server、宿主进程、启动器、包源）从不读取工作区文件、从不解包归档；打包只在打包沙箱中，扫描只在入库宿主的 `scan` 沙箱中；**未扫描的草稿字节从不写库**。
- 古灵代码不读写 `DSH_HOME`；创作实例的 `plugin_manager` 任何请求对 DSH 一律答拒绝；创作实例的代从不执行批准构建；CLAUDE.md 的例外不扩大。
- `dsh plugin` 命令行、`plugin_manager` 的工具名、动作形状与参数解析、Creator skill 名与目录、注册表指向变量、打包标记键只写在 `packages/kernel-dsh/src/dialects/` 中。
- 保护性动作（停止、删除、移除、关闭）不因审计失败而停止；授予性动作审计失败即不生效。
- 每个任务先写测试（测试名以 REQ / NFR 编号开头，名称取自规格各 AC），看到失败后再实现。

## 任务

- [ ] **T001** 实测（设计"实测"E1–E6）：脚本在 `.tmp/p043/t001/`；先建合成夹具 `e2e/fixtures/authoring/authored-echo/`（Host 工具 + skill，依赖一个已发布的夹具包，无安装脚本）与红队工作区样本（PX-E15 的链接与特殊文件；禁止的文件含大小写变体、无扩展名的 zip / PDF 文件头、`.jsonl`；含合成手机号的文件名、目录名、包名与版本预发布段；与基础组合包同名的包；插入重复 id 与修补他包行的组合包）；结论写入设计"实测"，E1 / E2 / E3 / E4 决定方言字段与观察行判定；不成立的项按设计修订并请协调者重新评审。
  - 关联：REQ-PLG-005、REQ-EGR-005；验证：脚本输出与结论记录。
- [ ] **T002** 接口与 ADR 注记：核对规格阶段写入的 `authoring.yaml`、`package-source.yaml`、`model-gateway.yaml` 与 T001 结论一致；按设计"接口改动"第二部分修改 `internal.yaml`、`runtime-host.yaml`、`session-events.yaml`；运行 `pnpm gen:contracts`；工作台 `events/types.ts` 与 AsyncAPI 同步；按设计"需要同步的文档"写入 ADR-0045 注记（措辞用"打包沙箱"）。
  - 关联：REQ-PLG-005、REQ-CH-008、REQ-EGR-005；验证：`pnpm gen:contracts:check && pnpm lint:api && pnpm docs:check`。
- [ ] **T003** 迁移 `0027_plugin_authoring.sql`（若 042 合入时另有新迁移则顺延编号；被替换的函数以当时最新的定义为起点；注释标注级别与加密），运行 `pnpm db:docs`。先写 `packages/db/test/authoring.isolation.test.ts`：
  - `runtime_host_pins.host_class`、实例类别 ↔ 宿主类别触发器（`authoring` 只在 `personal-nonprod` 上、不可改宿主）、按名替换后的策略约束、`profile_preparations.capability_policy` 与 `review_tainted`；
  - `sessions.session_kind` 双向约束与不可修改；
  - 草稿、分块、试用行的 RLS（`using` 与 `with check`，跨租户）与成员 GUC（同租户另一成员不可见、未设 `app.member_id` 不可见）；复合外键与级联（实例删除级联试用行）；分块插入守卫（非 `ready` / `submitted` 的草稿不能有分块）；被拒草稿的内容列为空约束；`authoring_trials` 守卫（他人草稿、非 `ready` 草稿、非审核人或兜底的 `review` 项均失败）；
  - `market_entries.author_member_id` 触发器（非空当且仅当等于事务内的 `app.member_id`、不可修改）、`origin = 'authoring'` 版本的提交者须等于条目作者、`market_versions` 的插入列授权；成员 GUC 的策略写法（`nullif(current_setting('app.member_id', true), '')::uuid`，`using` 与 `with check`）；
  - `author_archive_visible`、`authoring_trial_admissible`、替换后的 `auth_pkg_instance` / `pkgsrc_archive_*` / `market_generation_admissible` / `instances_with_archive` 的全部真假格；`auth_pkg_author` 与 `pkgsrc_author_*`（被分配审核的待审归档不可见、他宿主、他租户、成员离开空间、个人实例、`personal` 宿主、撤回清单）；`authoring_dependency_triples`（有未决包决定请求的待审归档不返回）；`authoring_reserved_names`；
  - `market_assign_reviewer` 的作者分支与兜底选择（只限本人的创作版本、只在尚无审核人时、不选提交者；**存在合格的非作者租户管理员时以空审核人兜底被拒**）、`review_trial_admissible_internal` 与 `market_review_trial_admissible` 包装（兜底审核人为假）；`authoring_dependency_triples` / `authoring_instance_counts` 只用 `app.tenant_id`；`authoring_system_*` 不返回分块内容、只能删除与修正状态；
  - `guling_pkgsrc` 只能执行所列函数；`guling_app` 对平台表仍无权限；新函数的 `search_path` 与授予对象。
  - 关联：REQ-PLG-005、REQ-PLG-004、REQ-EGR-005、REQ-SES-010；验证：`pnpm test:isolation -- packages/db/test/authoring`、`pnpm docs:check`。
- [ ] **T004** 内核端口与方言：先写 `packages/kernel-dsh/test/authoring-composition.contract.test.ts`（创作组合 `--dump-config` 行清单等于方言基础行；`tool-plugin-manager` 开启；四个 Creator skill 在 `<available_skills>` 中；注册表指向生效）、`plugin-manager-input.contract.test.ts`（E1 的每个动作的 `rawInput` 与相对路径基准）、`plugin-manager-actions.contract.test.ts`（任何动作——允许或拒绝——重启后行清单不变；不询问的修改动作失败）、`authoring-capability.test.ts`（能力门四个前提、rc.1 为真、rc.2 为假、`parseInstallTarget` 只在为真时存在、`builtinNames['authoring']` 含 `plugin_manager`、`other` 原因为封闭中性枚举）与方言单元用例（`parseInstallTarget` 的各形状、`mandatoryDisabledRowPatterns`、`authoringEnv`）；再在 kernel-port 加 `authoringComposition`、`CompositionPolicy` 的 `authoring`、`permissionTools.parseInstallTarget`、`authoringEnv(registryUrl)`；方言加 `authoringLayer`（完整行配置）、`CREATOR_SKILLS`、`baseRows('authoring')`、`mandatoryDisabledRowPatterns`、`PACK_SHAPE`；`kernel:check` 加入创作断言；假内核同步；docs-gate 新增方言专属词检查（`plugin_manager`、`install_bundle`、`customSkillDirs`、Creator skill 名、`pnpm_config_registry` / `npm_config_registry`）及其单元测试。
  - 关联：REQ-PLG-005、REQ-KER-011；验证：`pnpm test:contract`、`pnpm test -- packages/kernel-dsh tools/docs-gate`、`pnpm kernel:check 0.2.2-rc.1`。
- [ ] **T005** 核心纯函数：先写
  - `packages/core/test/authoring-instances.test.ts`（路由键、`hostClassOf('authoring')` 不回退、级别上限、恒为域内、方式 C、组合 JSON 含试用行、有效集排除 `data` 类别与需要构建的归档、试用项优先、`resolve` 复核试用行）；
  - `draft-decision.test.ts`（规格 AC8 全部判定：依赖三元组与取得的包的可追溯、依赖命中只认已发布或无未决决定的待审、任何包的安装脚本、包名冲突与保留名含大小写变体、名称检测）；
  - `authoring-preparation.test.ts`（草稿无参考行；观察行四条件：新 id、根包归属、无双重归属、强制禁用类别；豁免条件 1–4 每条一例；`review_tainted` 的递推（审核项仍在时的重建之后仍被污染、只由组合计算）；创作代取得的包有安装脚本即 `authoring-build-unsupported`；**含草稿的代从不构建**——流水线对 `authoring` 不调用宿主 `build`）；
  - `kernel-permissions.test.ts` 的创作分支（任何 `plugin_manager` 请求答拒绝、试用请求、中性原因、个人实例回归、`resolveWorkspacePath` 的全部拒绝格含双向与零宽字符）；
  再实现 `personal-instances.ts`、`dsh-plugins/effective-set.ts`（`AuthoringPluginSet`）、`dsh-plugins/preparation.ts` / `pipeline.ts`、`kernel-permissions.ts`、`authoring/draft-decision.ts`、`authoring/paths.ts`。
  - 关联：REQ-PLG-005、REQ-SES-010、REQ-KER-011、REQ-APR-005、NFR-SEC-010；验证：`pnpm test -- packages/core`、`pnpm lint`。
- [ ] **T006** 打包逻辑下沉：先把 `tools/plugin-archive/test/pack.test.ts` 改为同时覆盖 `packages/core/src/dsh-plugins/archive-build.ts`（确定性、依赖说明规则、闭包解析只认精确 / `^` / `~`、按 `dist.integrity` 核对）；再把 `packDir`、`checkDependencySpecs`、`satisfies`、`closure`、`archiveBytes` 与闭包解析移到 core，`tools/plugin-archive` 改为导入（行为不变）；docs-gate 第 9 项"宿主侧不解包"的名单加入新函数。
  - 关联：REQ-PLG-005、REQ-PLG-006；验证：`pnpm test -- tools/plugin-archive packages/core`、`pnpm plugin-fixtures:build --check`、`pnpm docs:check`。
- [ ] **T007** 运行时宿主：先写
  - `apps/runtime-host/test/pack-draft.test.ts`（规格 AC7 的全部单元用例：`openat` / `fstat` 遍历与遍历中被换成链接、`package.json` 链接数、排除与禁止的文件含大小写与文件头、`files` 子集、上限、依赖只从替身视图解析、缺失依赖列出名称、同一输入同一杂凑、失败只输出原因码与清单、标记键取自 `PACK_SHAPE`）；
  - `wsops.test.ts` 的 `index-plugins` 用例（链接数 > 1 的 `package.json` 被跳过）；
  - `launcher-authoring.test.ts`（`authoring-pack` 的固定形状、`ro,nosuid,nodev,noexec`、只有 `pkg` 的上游、无凭据、时限、名额；`index-plugins` 不挂载 `DSH_HOME` 与 `agents-home`；`PersonalLaunch.instanceClass` 与宿主类别、`capabilityPolicy` 与实例类别不一致即拒绝；`authoring` 实例的 `build` 被拒；创作实例 `up/` 含 `pkg`、环境只含允许清单中的注册表指向变量）；
  - 中继单元（实例 `pkg` 请求带 `vk: 'author'`、准备请求带 `vk: 'prep'`）；
  再实现 `sandbox/pack-draft.ts`、`wsops.ts index-plugins`、启动器与宿主路由、`HOST_CLASS=personal-nonprod`；镜像沙箱根加入 `pack-draft.ts` 与 `archive-build.ts` 副本；`runtime-images.test.ts` 锁定 `PACK_SHAPE` 与创作实例环境允许清单；`runtime-personal:image:check` 加入打包沙箱的挂载选项与网络检查、`plugin_manager` 动作不改变行清单、草稿试用的真实 runsc 用例。
  - 关联：REQ-PLG-005、REQ-EGR-005、NFR-SEC-008；验证：`pnpm test -- apps/runtime-host`、`pnpm runtime-personal:image:check`。
- [ ] **T008** 标注、包源、模型网关与数据平面（**`vk` 与包源分支同一任务交付**）：先写 `packages/relay-stamp` 的 `vk` 单元用例；`apps/package-source/test/author-view.isolation.test.ts`（规格 AC5、AC11 的包源用例，含 9.2 个人实例准备路径的回归）与 `author-view.test.ts`（限速、404 日志不含包名原文）；`apps/model-gateway/test/authoring-listener.isolation.test.ts`（互拒、`domainOnly` 由数据库类别推出、无域内后端 503）；`apps/data-plane/test/authoring-listener.isolation.test.ts`（互拒）与 `authoring-tools.isolation.test.ts`（规格 AC4：`ask_user` 之外缺省无工具、允许清单按条目绑定且每次调用复核、按实例类别施加规则、类别不一致即拒绝）；再实现 `vk` 分支、`PgArchiveStore` 的作者视图方法、限速与日志、三个服务在 `kernel-pn1` 上的监听与类别核对、创作会话的工具规则。
  - 关联：REQ-PLG-005、REQ-EGR-005、REQ-KER-011、NFR-SEC-008；验证：`pnpm test -- packages/relay-stamp`、`pnpm test:isolation -- apps/package-source apps/model-gateway apps/data-plane`。
- [ ] **T009** server：先写
  - `apps/server/test/authoring.isolation.test.ts`（AC1、AC2、AC3、AC4 的 server 用例、AC12：作者离开空间与租户下线删除 `DSH_HOME` 与 HOME、对账、跨成员全部创作接口 404）；
  - `authoring-trials.isolation.test.ts`（AC6–AC9 的 server 用例，以替身宿主与真实入库替身；含"有敏感数据命中的草稿从不产生分块行"、被拒草稿最小化、"从不回显"扩展样本、根包名保留、server 重启时 `pack-interrupted`、重置创作实例、豁免条件 5 与 6）；
  - `authoring-submit.isolation.test.ts`（AC10、AC11：条目归属、不透明兜底候选、提交上限、审核状态变化立即排队重新组合、需要构建的审核项不能试用）；
  - `authoring-audit.isolation.test.ts`（AC14 授予性动作逐类；AC12 保护性动作在审计失败时照常执行并重试）；
  - `config.test.ts` 的新配置项；
  再实现 `AuthoringService`（含 `DraftByteBuffer`、对账、清理、保护性动作的审计重试、重置的本人 / 进行中 / 限速规则）、`PgDraftRepository`（成员事务 `inMember`：UUID 校验、`set local`、`withTenant` 加入、嵌套为另一成员即抛错，单元测试锁定）、`MarketService.submitAuthoredVersion` / `reviewerCandidates` / `authorVersions` 与决定回调、`RuntimePool.acquireAuthoring` / `refreshAuthoringComposition` / `resetAuthoring`、名额、成员关系与租户下线钩子、`SpaceConfig.authoringToolAllowlist` 的保存校验、`authoring.yaml` 的处理器、会话 `kind` 与事件。
  - 关联：REQ-PLG-005、REQ-PLG-004、REQ-SES-010、REQ-AUD-001；验证：`pnpm test:isolation -- apps/server/test/authoring`、市场与个人实例的既有隔离测试回归。
- [ ] **T010** 工作台：先写 `apps/workbench/test/authoring/entry.test.tsx`、`trial-card.test.tsx`、`drafts-panel.test.tsx`（含残留说明与"重置创作实例"二次确认）、`submit-dialog.test.tsx`（目录、不透明兜底候选、源码可见性说明、进度与失败显示）、`review-queue.test.tsx`（"待我审核"与"在创作实例中试用"）；再实现入口启用、会话头标签、试用卡片、草稿面板、提交对话框与"我的提交"、"待我审核"、需要构建的插件在创作会话中的标注、`api/authoring.ts`。
  - 关联：REQ-CH-008、REQ-PLG-005；验证：`pnpm test -- apps/workbench`、`pnpm lint`。
- [ ] **T011** compose 与 `tools/stack`：`kernel-pn1`、`runtime-dsh-pn1` 与监督容器、三个创作监听、server 配置（只出站）、宿主清单与证书、OpenBao 宿主密钥；先写 compose 测试（pn 宿主与创作监听的网络归属、server 在 `kernel-pn1` 上无监听）与冒烟 `REQ-EGR-005 authoringHostIsolated`、`REQ-EGR-005 authoringViewProbe`，再实现；T001 E6 校准资源上限。
  - 关联：REQ-EGR-005、REQ-SES-010；验证：`pnpm test -- tools/stack`、`pnpm stack:up && pnpm stack:smoke`。
- [ ] **T012** 隔离与红队：`e2e/authoring/authoring.isolation.test.ts`（规格 AC15 的六项）；`redteam-bundle` 扩展为可在创作实例中运行并重跑 NFR-SEC-008 用例 1–6、9 的适用部分；`pnpm plugin-fixtures:build --write` 只在夹具变化时运行。
  - 关联：NFR-SEC-008、NFR-SEC-010；验证：`COMPOSE_PROFILES=isolation pnpm test:isolation`。
- [ ] **T013** 端到端与基准：`e2e/browser/authoring.spec.ts`（规格 AC16 的两条测试，含负面路径；CSP 违规计数为 0、无 DSH Web 请求）；`pnpm bench:personal` 加草稿试用耗时并记入设计"实测"。
  - 关联：REQ-CH-008、REQ-PLG-005、NFR-PERF-006；验证：`pnpm e2e`、`pnpm bench:personal`。
- [ ] **T014** kernel-surface 与审查：按设计"需要同步的文档"更新 kernel-surface 第 11、14、15、17、18、19、22、24 行，新增"已知行为"（豁免前提）与升级复核 1–7（创作行清单、Creator skill、`plugin_manager` 动作、草稿行归属、注册表指向、豁免前提、打包标记形状）；复核 T002 写入的 ADR-0045 注记与实现一致；`security-reviewer`、`kernel-boundary-reviewer`、`docs-consistency-reviewer` 三项审查，意见逐项修订并记入规格与设计的修订记录。
  - 关联：全部；验证：三份审查通过、`pnpm docs:check`。
- [ ] **T015** 文档同步与完成的定义：arc42 第 5、7、11 章（R131–R135）、`docs/07-operations/`、规格 041 修订记录（9.5 钩子已实现）；运行 `pnpm check`、`pnpm test:contract`、`pnpm test:isolation`、`pnpm runtime-personal:image:check`、`pnpm stack:up && pnpm stack:smoke`、`pnpm e2e`；路线图 9.5 改为 `done`，写进展日志。
  - 关联：全部；验证：上述命令全部通过，跳过的检查在提交说明中写明原因与风险。

## 实施状态（实施代理维护，中断后从这里接续）

- 2026-11-19 规格、设计与任务起草（draft）；规格阶段写入 `docs/04-api/openapi/authoring.yaml`（新）、`package-source.yaml` 与 `model-gateway.yaml` 的创作部分、`docs/04-api/README.md` 一行、REQ-PLG-005 与 REQ-EGR-005 注记、ADR-0044 与 ADR-0047 草稿注记。未运行 `pnpm gen:contracts`（T002；在此之前 `pnpm check` 的生成核对失败）。
- 2026-11-19 按三份设计审查与协调者决定 1–6 修订 spec / design / tasks / YAML / ADR 注记（逐项见规格修订记录）；待决问题清空；状态仍为 draft，待协调者复审后批准。
- 2026-11-19 按复审修订；spec 与 design 批准（autonomous, 2026-11-19）。
- 下一步：规格 042 提交后从 T001 开始。
