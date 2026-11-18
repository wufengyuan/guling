---
status: approved (autonomous, 2026-11-18)
spec: 041-plugin-market
---

# 任务

## 前置

- 规格 041 的 spec 与 design 已批准；原待决问题已由用户于 2026-11-18 决定（规格"决定"第 8–11 条），CLAUDE.md 例外、ADR-0045 / ADR-0047、REQ / NFR 注记、kernel-surface #14 与规格 040 修订记录已在规格阶段同步。
- 9.2（规格 040）已完成；ADR-0044、ADR-0045、ADR-0047 已接受（开发阶段）。
- 不依赖暂停的步骤：4.3c、4.10、4.12、5.5、阶段 7–8。

## 实现代理的简报

- 不读取 `deploy/compose/.env` 与 `deploy/compose/.generated/`。
- 不执行宿主级 Docker 清理，只操作 `guling` 项目的容器、卷与 slice；临时文件放 `.tmp/`。
- 测试、夹具与入库样本只用合成数据（敏感数据样本为合成身份证号、手机号与登记格式的合成病历号）。
- 原型目录 `experiments/px-gates-b` 只读参考，产品代码不引用；ADR-0047 列出的五项"规格不得照搬"的做法按设计第 10 节改正。
- 宿主侧（server、宿主进程、启动器、包源）从不解包归档；古灵代码不读 `DSH_HOME` 中的文件，只在 CLAUDE.md 例外内（2026-11-18 收窄版）。
- 平台表只经定义者函数访问；`guling_app` 不得获得平台表的任何表权限。

## 任务

- [ ] **T001** 实测（设计"实测"E1–E7；E2 决定构建命令形式并据此更新 kernel-surface 与 CLAUDE.md 例外中的条件）：脚本在 `.tmp/p041/t001/`；结论写入设计"实测"；不成立的项按风险表修订设计并重新评审。
  - 关联：REQ-PLG-004、REQ-PLG-006、NFR-SEC-010；验证：脚本输出与结论记录。
- [ ] **T002** 接口 YAML（设计"接口改动"）：`internal.yaml`、`runtime-host.yaml`、`package-source.yaml`、`model-gateway.yaml`、`session-events.yaml`；运行 `pnpm gen:contracts`。
  - 关联：REQ-PLG-002、003、004、006；验证：`pnpm gen:contracts:check && pnpm lint:api && pnpm docs:check`。
- [ ] **T003** 迁移 `0025_plugin_market.sql`（注释标注级别与加密），运行 `pnpm db:docs`。先写 `packages/db/test/market.isolation.test.ts`：
  - 租户表 RLS（`using` 与 `with check`）、`plugin_installs` 的复合外键与成员范围检查；
  - 平台表对 `guling_app`、`guling_pkgsrc`、`guling_dataplane`、`guling_gateway` 无任何表权限；`platform_market_*` 以非平台管理员 `p_actor` 调用即 `42501`；
  - 状态机（含可重试原因码的 `rejected → checking`）与发布后不可变；
  - `market_versions_reviewer_guard`、`market_assign_reviewer`、`market_fallback_assignment(s)` 的全部真假格；
  - `plugin_installs_guard`（含撤回清单）；`public_registry_records` 冲突导入；漏洞接受的到期上限与第二确认人约束；
  - `market_archive_visible` 全部真假格（含撤回清单）；`pkgsrc_*` 的视图推导（视图外杂凑、他宿主、非 `preparing`、杂凑格式）；`instances_with_archive`；`market_generation_admissible`；`market_build_admission`；
  - 新函数的 `search_path` 与授予对象。
  - 关联：REQ-PLG-002、REQ-PLG-004、REQ-EGR-005；验证：`pnpm test:isolation -- packages/db/test/market`、`pnpm docs:check`。
- [ ] **T004** 核心纯函数（`packages/core/src/market/`）：先写 `test/market-intake.test.ts`（根包绑定、依赖说明、`decideSensitive`、`decideBuilds` 含闭包、`decideVulns` 含到期与第二确认、只有注册表记录中的三元组可请求决定、报告模式校验）、`test/market-display.test.ts`（Markdown、SVG、PNG 辅助块、嵌套压缩识别）、`test/market-installs.test.ts`（有效集全部组合、最窄范围、未开放、`blocked`、`revoked`、撤回清单、内核兼容与未定义即不兼容）、`test/market-sbom.test.ts`（确定性）；再实现 `types.ts`、`report-schema.ts`、`intake-decision.ts`、`sbom.ts`、`conflicts.ts`、`display.ts`、`effective.ts`，以及 `dsh-plugins/registry-view.ts`（从包源抽出，包源测试保持通过）。
  - 关联：REQ-PLG-003、REQ-PLG-004、REQ-PLG-006、NFR-SEC-010；验证：`pnpm test -- packages/core`、`pnpm lint`。
- [ ] **T005** 准备流水线：先写 `packages/core/test/dsh-plugins.test.ts` 的 `checkServed` 新用例（完整三元组、同三元组多归档取并集、子集、执行构建的代中全部取得的包须在公共注册表记录中）与 `preparation-pipeline.test.ts` 的用例（`build` 成功、失败作废、重试规则、批准读取出错即拒绝、启动前复核含崩溃恢复）；再改 `preparation.ts`、`pipeline.ts`；kernel-dsh 方言加 `profilePreparation.buildArgs`（T001 E2 决定的形式）与契约用例；docs-gate 的 dsh-internals 检查扩充：构建命令片段（`--config.dangerously-allow-all-builds`、按包构建许可的配置键）只出现在 `packages/kernel-dsh/src/dialects`。
  - 关联：NFR-SEC-010、REQ-KER-011；验证：`pnpm test -- packages/core packages/kernel-dsh`、`pnpm test:contract`。
- [ ] **T006** 入库沙箱脚本：先写 `apps/runtime-host/test/intake.test.ts`（以 Node 直接运行 `sandbox/intake.ts` 于合成样本：PX-E11 的恶意布局 / SVG / 分类 / 敏感数据样本、唯一 `package/` 前缀、依赖闭包、锁文件一致、`bundleDependencies`、安装脚本内容判定、原型污染键、路径与提取字符串命中及占位、命中上限、嵌套压缩、红队样本组；Trivy 部分以测试漏洞库运行 `vuln` 输入）；再实现 `sandbox/intake.ts`、`sandbox/view-registry.ts`。
  - 关联：REQ-PLG-004、NFR-SEC-010；验证：`pnpm test -- apps/runtime-host/test/intake`。
- [ ] **T007** 入库宿主与启动器：先写 `apps/runtime-host/test/launcher-intake.test.ts`（`HOST_CLASS=intake` 拒绝实例操作与中继上游；`intake-scan` / `intake-vuln` / `intake-reference` / `intake-read-file` 的形状核对、每沙箱只挂载本任务目录、无网络与无上游、任务目录用后删除、并发与输出上限、只返回原因码；个人宿主 `build` 不挂载 `upp/`、无凭据、固定形状、300 s、构建后以常量重写自己的文件）；再实现启动器操作、宿主控制路由、`auxiliaryOciSpec` 的新形态与回收；镜像加入入库脚本、core 副本与 Trivy（cosign 验证的校验和）；`image/check.ts` 加 AC5、AC8、AC11、AC13、AC22 的镜像检查。
  - 关联：REQ-PLG-004、NFR-SEC-010、REQ-KER-011；验证：`pnpm test -- apps/runtime-host`、`pnpm runtime-personal:image:check`。
- [ ] **T008** 包源数据库存储：先写 `apps/package-source/test/package-source-db.isolation.test.ts`（AC17、AC18 包源项）、`store.test.ts`（上下文缺失与杂凑格式）与配置测试（`PACKAGE_SOURCE_STORE` 三个取值与开发形态条件）；再把 `ArchiveStore` 改为异步并加视图上下文，实现 `PgArchiveStore`、`CompositeArchiveStore`、处理器第 3 步。
  - 关联：REQ-EGR-005、REQ-PLG-006、NFR-SEC-010；验证：`pnpm test:isolation -- apps/package-source`。
- [ ] **T009** server 市场与入库：先写 `apps/server/test/market.isolation.test.ts`、`market-intake.isolation.test.ts`（以替身入库宿主与真实数据库：AC1–AC12、AC19–AC21、AC25）；再实现仓储（`PgMarketRepository`、只调用定义者函数的 `PlatformMarketRepository`）、`MarketService`（含兜底审核）、`MarketIntakeWorker`（含 SBOM、库年龄、宿主回收）、入库宿主客户端、上传路由、授权动作、标识格式核对、接口路由与组合根；docs-gate 增加平台函数调用点检查与 `tools/docs-gate/test/platform-functions.test.ts`。
  - 关联：REQ-PLG-002、REQ-PLG-004、REQ-PLG-006、REQ-AUD-001；验证：`pnpm test:isolation -- apps/server/test/market`、`pnpm lint`、`pnpm docs:check`。
- [ ] **T010** 安装与有效插件集：先写 `apps/server/test/market-installs.isolation.test.ts`（AC14–AC16）与 `config.test.ts` 新用例；再实现 `InstallService`、`InstallPluginSet`、`UnionPluginSet`、`SpaceConfig.allowMemberPluginInstalls`、`RuntimePool` 的内核兼容过滤与启动前复核、`me/plugins`、组合根（删除 `NoPlugins`）。
  - 关联：REQ-PLG-003、REQ-TEN-004、REQ-EGR-005、REQ-KER-011；验证：`pnpm test:isolation -- apps/server/test/market-installs`。
- [ ] **T011** 撤回与安全撤回：先写 `apps/server/test/market-revocation.isolation.test.ts`（AC18：同事务、撤回清单、按杂凑定位含"准备后关闭开放"、晋升杂凑在租户市场、按租户审计失败不阻断、假时钟与替身宿主、无法停止的告警、会话事件 `plugin.revoked`）；再实现 `RevocationService`、`RevocationListener` 与个人实例监听者、重扫。
  - 关联：REQ-PLG-004、REQ-SES-010；验证：`pnpm test:isolation -- apps/server/test/market-revocation`。
- [ ] **T012** 工具与夹具：先写 `tools/plugin-archive/test/pack.test.ts`（本地合成注册表：确定性、公共注册表记录、非注册表说明被拒）与 `market:vulndb import` 的单元测试（只接受预期常规文件）；再从 `tools/plugin-fixtures` 提取 `tools/plugin-archive`，夹具构建改为调用它；`pnpm market:import`、`pnpm market:vulndb`；夹具 `market-canary`、`intake-canary`、`build-closure`（合成）并更新夹具清单（`pnpm plugin-fixtures:build --write`）。
  - 关联：REQ-PLG-006；验证：`pnpm test -- tools/plugin-archive tools/plugin-fixtures`、`pnpm plugin-fixtures:build --check`。
- [ ] **T013** compose 与 `tools/stack`：`runtime-dsh-pi`（只读根、tmpfs 任务目录）与监督容器、网络 `kernel-pi`、卷 `market-vulndb` 与漏洞库准备、宿主清单、包源 `db+fixtures`、server 的 `MARKET_*` 与 `IDENTIFIER_FORMATS`、网关的格式杂凑；compose 测试；冒烟 `marketIntakeProbe`、`packageSourceDbProbe`、`intakeHostIsolated`。
  - 关联：REQ-PLG-006、NFR-SEC-008；验证：`pnpm stack:up && pnpm stack:smoke`、`pnpm test -- tools/stack`。
- [ ] **T014** 端到端与红队：`e2e/market/market.isolation.test.ts`（AC22 的五项）、`e2e/market/install-revoke.isolation.test.ts`（AC23 两条路径，`MARKET_REVOKE_SWEEP_S=5`）。
  - 关联：REQ-PLG-003、REQ-PLG-004、NFR-SEC-008、NFR-SEC-010；验证：`pnpm test:isolation -- e2e/market`。
- [ ] **T015** 审查：`security-reviewer`、`kernel-boundary-reviewer`、`docs-consistency-reviewer`；意见处理记入设计修订记录。
- [ ] **T016** 文档同步（设计"需要同步的文档"中"实施时"一项）：CLAUDE.md 常用命令、arc42 第 5、7、11 章（R121–R126）、kernel-surface 中 E2 决定的构建命令、运维文档、`docs/04-api/`；路线图 9.3 状态与进展日志。
  - 验证：`pnpm docs:check`。
- [ ] **T017** 完成检查：`pnpm check`、`pnpm test:contract`、`pnpm test:isolation`、`pnpm runtime-personal:image:check`、`pnpm stack:up && pnpm stack:smoke`、`pnpm e2e`；跳过的检查写明原因与风险。

- 2026-11-18 规格与设计按复审修订后批准（autonomous, 2026-11-18）；T003 另测 `tenant_revoked_archives`、`platform_decision_suspend` 与准备记录上的夹具标记；T009 另含漏洞接受到期定时任务、重叠任务丢弃与 `MARKET_PATH_HMAC_KEY`；T011 另测租户撤回的范围与无时间窗重扫。

## 实施状态（实施代理维护，中断后从这里接续）

- （尚未开始）
