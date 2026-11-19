---
status: approved (autonomous, 2026-11-19)
spec: 045-admin-console
---

# 任务

## 前置

- 规格 045 的 spec 与 design 已批准；协调者决定 1–3（2026-11-19：平台版本审核试用推迟（用户确认）、控制台上传以 `platform-fallback` 兜底、数据插件空间视图留在 `admin-console.yaml` 与 REQ-SES-010 第 6 条注记）已写入规格"决定"，待决问题已清空。
- 规格 043（9.5）与规格 044（9.6）已实施并提交：审核试用、"对话创作"来源、`market_assign_reviewer` 的 null 兜底分支（迁移 0027）、数据插件页与演示第 5、6 步依赖它们；`internal.yaml` 的改动、迁移编号（暂定 0029）与风险编号（暂定 R143–R147）以合入后的状态为起点，被占用则顺延；被替换的函数 `market_assign_reviewer` 以替换时最新的定义为起点；`platform_intake_decisions` 不改。
- 协调者已批准并写入（或确认在 T013 一并写入）"需要同步的文档"第 4、5、8 项：REQ-CH-009 / REQ-PLG-004 第 3、4 条 / REQ-SES-010 第 6 条 / REQ-CH-002 注记、ADR-0047 注记（必须）、路线图"平台版本审核试用（暂定）"一行。
- 9.1–9.4（规格 039–042）已完成；ADR-0044–0047 已接受（开发阶段）。
- `admin-console.yaml` 的契约类型由协调者在规格提交时以 `pnpm gen:contracts` 生成并随规格提交；T002 修改 `internal.yaml` 后再生成一次。

## 实现代理的简报

- 不读取 `deploy/compose/.env` 与 `deploy/compose/.generated/`，不递归搜索 `deploy/compose`；不打开 `packages/core/test/fixtures/injection/blind/*`。
- 不执行宿主级 Docker 清理，只操作 `guling` 项目的容器、卷与网络；临时文件与实测脚本放 `.tmp/p045/`。
- 测试、夹具与演示只用合成数据；夹具中的合成敏感字符串一望即知为合成，测试只以规则名与位置断言，不打印、不快照命中字符串；e2e 产物只写入已被忽略的目录。
- 本规格**除兜底审核人参数外不改写接口**、不新增权限与审计类型：控制台的每个写操作都调用既有接口；新增与改动的只读接口读取或派生失败一律 503，超上限 503，从不返回空列表、部分结果或截断结果。
- 授权先于存在性判定；游标严格解析且不能扩大可见范围；兜底审核人的身份只对其本人可见；租户调用者不能指定平台管理员。
- 第三方文本只以文本节点显示并经 `text/invisible.ts` 的共享处理；从不使用 `dangerouslySetInnerHTML`；文件内容只经 `FileViewer`；路由从不触发写操作。
- 界面上的隐藏与禁用只是显示；每个授权由 server 判定并以 server 隔离测试（确切状态码）锁定。
- 古灵代码不读写 `DSH_HOME`；本规格不改内核端口、方言、运行时宿主、包源与运行器。
- e2e 运行中授予的平台管理员与建立的租户由全局清理撤销与停用；tag 不推送。
- 每个任务先写测试（测试名以 REQ / NFR 编号开头，名称取自规格各 AC），看到失败后再实现。

## 任务

- [ ] **T001** 实测（设计"实测"E1–E4）：脚本在 `.tmp/p045/t001/`。E1 平台演示归档按运行生成唯一版本的可行性与耗时（不可行即采用"已发布即核对"的退回路径并记入设计）；E2 `instancesInUse` 查询在合成数据上的耗时与计划（不达标即改为内存计数，语义不变）；E3 `console-demo`（豁免）与 `console-build`（构建批准）从上传到 `pending-review` 的耗时；E4 规格 043 / 044 合入后的实际审计类型名与 `market_assign_reviewer`、`platform_intake_decisions` 的最新定义，核对设计 2.6、2.4、2.8。结论写入设计"实测"。
  - 关联：REQ-CH-009、REQ-PLG-003、REQ-PLG-004；验证：脚本输出与结论记录。
- [ ] **T002** 接口：按设计"需要同步的文档"第 1、2 项修改 `internal.yaml`（`ReviewerRef` 与 `platform-fallback`（既有写接口的改动）、兜底审核人标识隐藏（含上传 201 与幂等 200）、既有的租户 / 平台版本列表、包决定请求与撤回请求列表的上限 + 1 → 503 `result-too-large`（行为收紧）、`searchAudit.category`、`GET /api/platform/market/package-decisions` 与 `PackageDecision`、如仍缺则 `MarketVersionMeta.origin`、`result-too-large`；必要时 `authoring.yaml` 的兜底隐藏说明）与 `docs/04-api/README.md`；核对 `admin-console.yaml` 与 T001 结论一致；运行 `pnpm gen:contracts`；工作台 `api/admin-console.ts` 与 `api/admin.ts` 增补（类型来自生成的契约）。
  - 关联：REQ-CH-009、REQ-AUD-002、REQ-PLG-004；验证：`pnpm gen:contracts:check && pnpm lint:api && pnpm docs:check`。
- [ ] **T003** 迁移 `0029_admin_console.sql`（编号被占用则顺延）：先写 `packages/db/test/admin-console.isolation.test.ts`：
  - `REQ-PLG-004 平台包决定列表只对平台管理员且不含命中文本` 的数据库部分：非平台管理员与 `null` 调用者 42501；返回已撤销、过期与待第二确认的决定且 `status` 与 `market_decision_effective` 一致；至多 1 001 行；`search_path` 固定；`guling_app` 对 `plugin_package_decisions` 的 `has_table_privilege`（select / insert / update / delete）全部为假；
  - `market_assign_reviewer` 收紧：非 null 的平台管理员（非本租户租户管理员）`reviewer-invalid`；null 分支的三格（只有提交者一名租户管理员 → 平台管理员且 `fallback_review`；另有在职租户管理员 → `reviewer-invalid`；没有合格平台管理员 → `reviewer-invalid`）；作者分支回归：对话创作版本的作者以 null 指派 → 成功（兜底）；作者传入平台管理员 id → `reviewer-invalid`；
  - `platform_intake_decisions` 未被修改（以函数定义杂凑断言）；
  再写迁移；运行 `pnpm db:docs`；在 docs-gate `platform-functions` 的单元测试中加 `platform_market_decisions_list` 在不允许的调用点被报告的命中用例（既有正则已覆盖）。
  - 关联：REQ-PLG-004、NFR-SEC-010；验证：`pnpm test:isolation -- packages/db/test/admin-console`、`pnpm test -- tools/docs-gate`、`pnpm docs:check`。
- [ ] **T004** core 与权限期望表：先写
  - `packages/core/test/audit-categories.test.ts`（AC14：四个类别的前缀、完整类型与排除；`data.reencrypted` 不属于任何类别；`tenant.personal-settings-changed` 相等匹配；`market.` 下每个类型恰属插件或市场之一；扫描 `packages/core/src`、`apps/*/src`、`packages/db/src`、`packages/db/migrations` 的审计类型字面量全部归类（`REQ-CH-009 审计类别前缀表覆盖代码中全部插件、市场、数据插件与实例审计类型`）；新的 `data.` 类型与模板 / 拼接构造的类型使测试失败；未知类别抛错）；
  - `installs-admin.test.ts`（AC10：授权分支与"授权先于查找"（空间负责人 `scope=member` 与不负责的 `spaceId` 在调用仓储之前即 403，以仓储替身断言未被调用）；空间负责人的查询谓词从不含个人范围且与游标无关；游标的严格解析（每种畸形 400）；状态取第一个成立者；`canManage` 与 `me/plugins` 一致且个人范围恒为 false；`latestVersionId` 只取可见集合，未开放 / 阻断时为 null）；
  - `market-reviewer.test.ts`（`assignReviewer(…, null)` 的映射与错误）；
  - `tenant-version-meta.test.ts`（一个映射函数 `toTenantVersionMeta`：兜底且调用者不是审核人时 `reviewerId` 为 null；静态检查租户 meta 只在该函数中构造）；
  - `decision-status-crosscheck.test.ts`（对匹配某条命中的决定，列表 `status = effective` 当且仅当 core `acceptanceEffective` 对该命中为真；生效 / 待第二确认 / 过期 / 撤销各一例；数据库部分在 T003 的隔离测试中以同一组数据核对）；
  再实现 `packages/core/src/audit/categories.ts`、`market/installs-admin.ts`、`MarketService.assignReviewer / listPackageDecisions`、`DataPluginService.spacesOf / forSpace`（复用规格 044 的生效角色与目录判定函数；授权先于查找；上限 + 1）；`packages/contracts/src/permission-matrix.ts`（手写常量，每格写明确切状态码，从 `index.ts` 导出）。
  - 关联：REQ-CH-009、REQ-AUD-002、REQ-PLG-003、REQ-PLG-004、REQ-DP-009、NFR-SEC-010；验证：`pnpm test -- packages/core packages/contracts`、`pnpm lint`。
- [ ] **T005** server：先写
  - `apps/server/test/tenant-installs.isolation.test.ts`（AC10：`REQ-PLG-003 租户安装列表按角色返回且不含成员停用与按行停用`、`REQ-PLG-003 空间负责人越权的筛选在查找之前即 403`、`REQ-PLG-003 安装列表的游标严格解析且不能扩大可见范围`、`REQ-PLG-003 使用中的实例数只计覆盖范围内运行中且当前代含该杂凑的实例`、`REQ-PLG-003 可更新版本只取本租户可见的版本`、`REQ-PLG-003 安装列表读取失败即 503 不返回部分结果`；`list=disables` 以 101 条构造验证分页而非截断；他租户 0 条；平台条目关闭开放后 `title: null` 与 `not-opened`；响应按 YAML 比对）；
  - `data-plugin-spaces.isolation.test.ts`（AC11：`REQ-DP-009 数据插件的空间视图只对租户管理员且他租户 404`（含已停用空间）、`REQ-DP-003 空间负责人只见负责空间的数据插件且不见数据源与凭据引用`（递归键集合，含 `tools[]` 与错误体；不负责与不存在的空间均 403）、`REQ-DP-009 生效角色按上限与收窄求交，null 不限、空集拒绝`、`REQ-DP-009 数据插件空间视图超过上限即 503 不截断`（上限 + 1））；
  - `package-decisions-list.isolation.test.ts`（AC9：平台管理员 200、租户管理员 403、`detail` 只有规则 / 位置 / 次数、`status` 字段、`REQ-PLG-004 平台包决定列表超过上限即 503 不截断`（1 001 行））；
  - `market-platform-fallback.isolation.test.ts`（AC8：`REQ-PLG-004 控制台上传以 platform-fallback 指派兜底审核人，仅当本租户没有其他在职租户管理员`：只有一名租户管理员 → 成功、审核人为非提交者的平台管理员、审计 `fallback: true`；两名租户管理员 → 400；没有合格平台管理员 → 400；租户调用者直接传平台管理员 id → 400；`assignTenantMarketReviewer` 同样四格）；审计 `market.version-submitted` / `market.reviewer-changed` 含实际指派的审核人 id（同一事务读回）；同步修改直接传平台管理员 id 作为租户版本审核人的既有测试：`packages/db/test/market.isolation.test.ts`（约第 232、237、249–261 行）、`apps/server/test/market.isolation.test.ts`（约第 217–260 行）、`e2e/market/market.isolation.test.ts`（约第 91–96 行），改为 null / `platform-fallback` 并断言属性（`fallback` 为真；审核人为在职、非提交者的平台管理员，经属主连接读回；需要该审核人会话时经属主连接在准备中固定）；`e2e/market/harness.ts` 的 `publishPlatform` 是平台导入，不改；
  - `market-fallback-visibility.isolation.test.ts`（AC4：`REQ-PLG-004 兜底审核人的标识只对其本人返回`：列表、详情、上传 201、同一杂凑幂等重放 200 与改派后的读取，租户管理员、提交者与其他平台管理员得到 `null`，兜底审核人本人在平台区得到自己的分配；审计行含实际审核人 id）；
  - `market-list-caps.isolation.test.ts`（`REQ-CH-009 既有市场列表超过上限即 503 不截断`：租户与平台版本列表、包决定请求、撤回请求各以上限 + 1 构造）；
  - `audit-category.isolation.test.ts`（AC14：`REQ-AUD-002 审计检索按类别过滤且与类型和时间筛选取交集`；`data.reencrypted` 与前缀相近的类型不命中；未知类别 400；租户管理员 403）与 `admin-console-audit.isolation.test.ts`（`REQ-CH-009 控制台的每种写操作都写入审计并落在对应类别`，按设计 2.6 期望表逐项调用既有写接口，含连接器插件事件归入"插件"）；
  - `market-submitter-decision.isolation.test.ts`（AC6：`REQ-PLG-004 提交者的审核按钮不可用且接口拒绝提交者的决定` 的 server 部分：租户、平台与兜底三条路径，版本状态不变）；
  - `permission-matrix.isolation.test.ts`（AC2、AC12：`REQ-CH-009 权限说明表与服务端授权期望表一致` 的 server 部分，按 `permission-matrix.ts` 逐格断言**确切**状态码；`REQ-CH-009 平台区页面对非平台管理员不可达`）；
  再实现 `handlers/admin-console.ts`、`searchAudit` 的类别条件、`listPackageDecisions` 处理器与仓储、`platform-fallback` 的接口映射、版本 DTO 的兜底隐藏、组合根注册。
  - 关联：REQ-CH-009、REQ-PLG-003、REQ-PLG-004、REQ-DP-003、REQ-DP-009、REQ-AUD-002、REQ-TEN-002；验证：`COMPOSE_PROFILES=isolation pnpm test:isolation -- apps/server/test`（上列文件）；市场（规格 041）、创作（规格 043）、数据插件（规格 044）与个人实例既有隔离测试回归。
- [ ] **T006** 控制台外壳、共享文本处理与成员权限（AC1、AC2、AC5 的共享部分）：先写 `apps/workbench/test/text/invisible.test.ts`（`REQ-CH-009 共享不可见字符处理覆盖完整清单并用于受限 Markdown、文件查看器与控制台文本`：逐码位，含 U+061C、U+180E、U+2028 / U+2029、U+FFF9–U+FFFB、U+E0000–U+E007F、谚文填充、双向与零宽；静态检查 `SafeMarkdown`、`FileViewer` 与连接器插件审核页导入同一模块）、`console-shell.test.tsx`（`REQ-CH-009 控制台菜单按角色分组且平台区只对平台管理员显示`：普通成员不显示控制台与"市场审核"，"市场审核"只对租户管理员，"兜底审核"只在平台区；徽标）、`console-route.test.ts`（`REQ-CH-009 控制台子路由校验参数、刷新后停留且无权路由不发请求`：路由模块不引用任何写接口）、`space-config.test.tsx`（`REQ-TEN-004 空间配置抽屉可开关成员个人安装并保留其他配置`）、`member-spaces.test.tsx`（`REQ-CH-009 成员的空间与角色由既有接口组合且任一失败即整体报错`）、`permissions-page.test.tsx`（`REQ-CH-009 权限说明表与服务端授权期望表一致` 的工作台部分）；再实现 `text/invisible.ts`（替换连接器插件审核页的局部 `escapeInvisible`，`SafeMarkdown` 改为调用它）、分组菜单、`console/route.ts`、"连接器插件"与"个人实例与名额"改名（同步修改 `e2e/browser/plugins.spec.ts`、`console.spec.ts` 等的菜单名引用）、空间开关、成员的空间与角色抽屉、权限说明页、`console/codes.ts` 与 `i18n/zh.ts` 文案。
  - 关联：REQ-CH-009、REQ-CH-002、REQ-TEN-002、REQ-TEN-004；验证：`pnpm test -- apps/workbench`、`pnpm lint`。
- [ ] **T007** 市场页面（AC3–AC8）：先写 `platform-openings.test.tsx`（`REQ-PLG-002 开放整个平台市场须勾选并确认且显示因冲突跳过的条目`）、`review-queue.test.tsx`（`REQ-CH-009 审核队列按待我审核、全部与我的提交分组`；兜底审核人显示为"平台审核（兜底）"）、`review-page.test.tsx`（`REQ-PLG-004 审核页显示入库检查、敏感扫描规则与位置、提示、漏洞、构建脚本与文件清单`、`REQ-PLG-004 维护者看未发布版本只有元数据`）、`file-viewer.test.tsx`（`REQ-PLG-004 文件查看器只按纯文本显示并转义不可见字符，敏感文件不显示内容`）、`review-actions.test.tsx`（`REQ-PLG-004 提交者的审核按钮不可用且接口拒绝提交者的决定` 的工作台部分、`REQ-PLG-004 批准携带页面加载时的归档杂凑`、`REQ-PLG-005 审核人从控制台把待审版本加入创作实例试用`、`REQ-CH-009 平台版本与兜底审核不显示试用按钮`）、`withdraw-dialog.test.tsx`（`REQ-PLG-004 安全撤回须二次确认并必填原因`）、`upload-dialog.test.tsx`（`REQ-CH-009 没有其他租户管理员时上传只能选择平台兜底审核`：唯一选项、请求参数为 `platform-fallback`、界面不出现任何平台管理员的 id 或姓名；改派对话框同样规则）、`promote-dialog.test.tsx`（`REQ-PLG-004 晋升须勾选同意并选择署名`）；再实现 `console/market/*`。
  - 关联：REQ-CH-009、REQ-PLG-002、REQ-PLG-004、REQ-PLG-005；验证：`pnpm test -- apps/workbench`、`pnpm lint`。
- [ ] **T008** 平台区（AC9、AC12）：先写 `package-decisions.test.tsx`（`NFR-SEC-010 构建批准与豁免从请求建立且豁免内容不可编辑、不显示命中文本`、`NFR-SEC-006 严重漏洞接受的第二确认不能由决定人完成`、列表 503 时显示错误不显示部分结果）、`allowlist-page.test.tsx`（`REQ-DP-009 允许清单删除须确认并说明数据源将停用`）与租户、撤回请求、兜底审核、运行器页面的渲染与错误用例；再实现 `console/platform/*`（兜底审核复用 `ReviewPage`，上下文只取自分配行）。
  - 关联：REQ-CH-009、REQ-PLG-004、REQ-PLG-006、REQ-DP-009、REQ-TEN-001、NFR-SEC-006、NFR-SEC-010；验证：`pnpm test -- apps/workbench`。
- [ ] **T009** 已安装插件（AC10）：先写 `installs-page.test.tsx`（`REQ-CH-009 已安装插件页按 canManage 显示操作并先预览后执行`：预览响应不带 `dryRun: true` 时停止并报错；个人安装只读；安装与空间禁用两个标签各自"加载更多"；空间禁用与撤销；"到插件市场安装"跳转）；再实现 `console/installs/InstallsPage.tsx`。
  - 关联：REQ-CH-009、REQ-PLG-003；验证：`pnpm test -- apps/workbench`。
- [ ] **T010** 数据插件与数据源（AC11）：先写 `data-plugin-detail.test.tsx`（`REQ-DP-009 工具确认表单只提供收紧方向的选项并携带观察到的签名`：`tighteningOptions` 逐字段；第三方说明经共享处理并限长；绑定变化的确认文案；"不限 / 指定角色 / 全部禁止"与 `null` / 数组 / 空数组的对应；已停用空间的标记；接口 503 时显示错误）、`data-sources.test.tsx`（`REQ-CH-009 数据源登记被拒只显示通用原因`、仍有绑定时删除不可用）与空间数据插件页用例（空间负责人没有上限编辑控件；标题为 null 时显示根包名）；再实现 `console/data/*`。
  - 关联：REQ-CH-009、REQ-DP-003、REQ-DP-009、REQ-DP-010；验证：`pnpm test -- apps/workbench`。
- [ ] **T011** 个人实例与名额、审计类别（AC13、AC14 界面）：先写 `instances-page.test.tsx`（`REQ-SES-010 个人实例表列出成员、空间、用途、组合、内核、域内标志、状态、内存、磁盘与启动时间`、`REQ-SES-010 名额摘要按成员汇总运行数并说明不排队`、设置越界显示服务端消息）与审计页类别选择的用例（"插件"的说明含连接器插件）；再实现。
  - 关联：REQ-CH-009、REQ-SES-010、REQ-AUD-002；验证：`pnpm test -- apps/workbench`。
- [ ] **T012** 夹具与端到端（AC15、AC16）：建 `e2e/fixtures/dsh-plugins/console-demo/`、`_deps/console-dep/`（一望即知的合成命中样本）、`console-build/`、`_deps/console-build-dep/`（合成 `install` 脚本）、`platform-demo/` 与两个依赖的公共注册表记录，运行 `pnpm plugin-fixtures:build --write`；`global-setup.ts` 加 `e2e-owner` 与 `e2e-padmin2`；`global-setup.ts` 在授予 `platform_admin` 之前写运行记录（成员与租户 id，`.tmp/e2e-runs/`）并先清扫被中断的旧运行留下的合成 e2e 平台管理员与租户；新建 `global-teardown.ts`（按运行记录撤销本次运行授予的 `platform_admin`、停用运行租户，失败即运行失败）并在 `playwright.config.ts` 注册；**为 `e2e/market` 加入同样的平台管理员清理**（运行记录、启动清扫与结束清理）；核对 `OUTPUT_DIR` 落在 `.gitignore` 已忽略的目录；写 `e2e/browser/admin-console.spec.ts`（`REQ-CH-009 第 1 条 …` 至 `REQ-CH-009 第 7 条 …`；第 2 条含豁免与构建批准两条流程）与 `e2e/browser/multiuser-demo.spec.ts`（`REQ-CH-009 多用户 DSH 端到端演示：平台与租户市场、安装、创作、数据插件、撤回与审计`；第 3 步含豁免），复用规格 043 / 044 的 e2e 辅助函数；全程 CSP 违规为 0、请求允许清单（规格 042 AC2）；断言只用规则名与位置；在同一栈上连续运行两次验证可重跑与清理。
  - 关联：REQ-CH-009、REQ-PLG-002、REQ-PLG-003、REQ-PLG-004、REQ-PLG-005、REQ-PLG-006、REQ-DP-009、REQ-SES-010；验证：`pnpm plugin-fixtures:build --check`、`pnpm stack:up && pnpm stack:smoke`、`pnpm e2e`（两次）、两次运行（其中一次在中途终止）后以属主连接确认没有残留的运行期平台管理员，`e2e/market` 运行后同样确认。
- [ ] **T013** 审查与文档同步：`security-reviewer` 与 `docs-consistency-reviewer` 两项实现审查（触及 `kernel-*` 时另加 `kernel-boundary-reviewer`），意见逐项修订并记入规格与设计的修订记录；arc42 第 5、8、11 章（R143–R147，编号以合入时为准）；`docs/08-compliance` 中管理员可见成员个人安装的说明（R144）；规格 041 / 042 / 044 修订记录（9.7 界面已实现；规格 041 的兜底指派方式已收紧）；若协调者尚未写入，起草"需要同步的文档"第 4、5、8 项（PRD 注记、ADR-0047 注记、路线图"平台版本审核试用（暂定）"）交协调者批准。
  - 关联：全部；验证：两份审查通过、`pnpm docs:check`。
- [ ] **T014** 完成的定义与里程碑：运行 `pnpm check`、`pnpm test:contract`（回归）、`COMPOSE_PROFILES=isolation pnpm test:isolation`、`pnpm stack:up && pnpm stack:smoke`、`pnpm e2e`、`pnpm docs:check`、`pnpm lint:api`；生成 `.tmp/p045/tag-message.txt`（规格编号、测试名与结果、偏离"平台市场版本的审核试用推迟（用户 2026-11-19 确认）"、跳过的检查；不含主机、地址、凭据或真实数据）；核对 `git config --get push.followTags` 在仓库与全局均为空；交协调者：路线图 9.7 与阶段 9 状态、进展日志（含 `git tag -n20 v0.9.0-multiuser-dsh` 与 `push.followTags` 的核对结果）；协调者在最终提交上 `git tag -a v0.9.0-multiuser-dsh -F .tmp/p045/tag-message.txt`（AC17，不推送，不使用 `--tags` / `--follow-tags`）。
  - 关联：全部；验证：上述命令全部通过，跳过的检查在提交说明与 tag 注释中写明原因与风险。

## 实施状态（实施代理维护，中断后从这里接续）

- 2026-11-19 规格、设计与任务起草（draft）；规格阶段新建 `docs/04-api/openapi/admin-console.yaml`（三个只读接口，`pnpm lint:api` 通过）。未修改任何共享文件。迁移编号 0029 与风险编号为暂定。
- 2026-11-19 按两份设计审查（安全：未通过，1 高 3 中 13 低；文档：修后批准）与协调者决定 1–3 修订 spec / design / tasks / `admin-console.yaml`（逐项见规格修订记录）：平台版本审核试用推迟（用户确认）；控制台上传与改派以 `platform-fallback` 指派兜底（既有写接口的改动，租户调用者不能直接传平台管理员 id）；兜底审核人标识隐藏；不截断；授权先于查找；严格游标；共享的不可见字符清单；审计类别收窄与扫描扩展；`console-build` 构建批准流程；e2e 全局清理；tag 规则。待决问题清空。`internal.yaml`、迁移、PRD（REQ-CH-009、REQ-PLG-004 第 3、4 条、REQ-SES-010 第 6 条、REQ-CH-002）、ADR-0047 注记（必须）、路线图"平台版本审核试用（暂定）"全部列入设计"需要同步的文档"，未直接修改。风险暂定 R143–R147。`pnpm lint:api` 通过；`pnpm docs:check` 唯一的失败为规格 043 未更新的数据字典。
- 2026-11-19 按复审（"修后批准"）小修：兜底标识隐藏改为一个租户 meta 映射函数（含上传 201 与幂等 200）、审计记录实际审核人；受影响的既有测试点名、断言属性、`publishPlatform` 不改、作者分支回归；`platform_intake_decisions` 不变、`market_decision_effective` 只供列表并与 core `acceptanceEffective` 交叉核对；既有市场列表上限 + 1 → 503；e2e 运行记录、启动清扫与 `e2e/market` 清理。spec、design、tasks 批准（autonomous, 2026-11-19）。`pnpm lint:api` 通过；`pnpm docs:check` 唯一的失败为规格 043 未更新的数据字典。
- 下一步：规格 043 与 044 实施并提交、协调者写入"需要同步的文档"第 4、5、8 项后从 T001 开始（本阶段不实施）。
