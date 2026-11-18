---
status: approved (autonomous, 2026-11-18)
spec: 040-personal-capabilities
---

# 任务

## 前置

- 规格 040 的 spec 与 design 已批准（原待决问题已由用户与协调者决定，见规格"决定"）。
- 9.1（规格 039）已完成；ADR-0044、ADR-0045、ADR-0047 已接受（开发阶段）。
- 不依赖暂停的步骤：4.3c、4.10、4.12、5.5、阶段 7–8。

## 实现代理的简报

- 不读取 `deploy/compose/.env`。
- 不执行宿主级 Docker 清理，只操作 `guling` 项目的容器、卷与 slice。
- 临时文件放 `.tmp/`。
- 测试与夹具只用合成数据。
- 原型目录 `experiments/px-gates*`、`experiments/dsh-plugins` 只读参考，产品代码不引用它们。
- 古灵代码不打开、读取、写入或解析 `DSH_HOME` 下的任何文件，只在 CLAUDE.md 列出的例外内（准备命令、挂载点占位、沙箱内只读索引个人 skill 前言、删除整个目录）；实验（T001）中为对照而读取锁文件只在 `.tmp/` 的实验脚本中进行。

## 任务

- [ ] **T001** 实测（设计"实测"E1–E8）：
  - 在 9.1 的个人宿主镜像上，用 `.tmp/p040/t001/` 中的脚本完成 E1–E9、E9b（E4 按只读 preset 布局重做；E7 含 `file:` 依赖）；
  - 结论写入设计"实测"；不成立的项按风险表的备选方案修订设计，并重新评审。
  - 关联：REQ-KER-011、REQ-APR-005、NFR-PERF-006、R103；验证：脚本输出与结论记录。
- [ ] **T002** 接口 YAML（设计"接口改动"）：`runtime-host.yaml`、新 `package-source.yaml`、`model-gateway.yaml`、`internal.yaml`、`session-events.yaml`、`guling-tools.md`；改完运行 `pnpm gen:contracts`。
  - 关联：REQ-KER-011、REQ-APR-005、REQ-PLG-007、REQ-EGR-005；验证：`pnpm gen:contracts:check && pnpm lint:api && pnpm docs:check`。
- [ ] **T003** 迁移 `0024_personal_capabilities.sql`，注释标注级别与加密，改完运行 `pnpm db:docs`。先写 `packages/db/test/personal-capabilities.isolation.test.ts`，覆盖：
  - `capability_policy` 约束（非个人实例只能为 `baseline`）；
  - `profile_preparations` 的 RLS、复合外键、`attempt` 与 `outcome` 约束；
  - `approvals` 的 `kernel-permission` 与两列"同为空或同非空、当且仅当该类别"；
  - `auth_model_instance` 的 `turn_window_open`（回合中、`turn_seen_at` 超过 120 s、宽限期内、宽限期外、30 分钟后）、`p_grace_seconds` 越界、旧签名已删除、只授予网关角色；`auth_tool_context` 的 `turn_seen_at` 条件；`turn_seen_at` 回填后约束成立；`attempt` 1–3；
  - `auth_pkg_instance`：宿主不符、租户停用、记录非 `preparing`、超时各返回空；只授予 `guling_pkgsrc`；`guling_pkgsrc` 没有任何表权限（授权矩阵测试）；
  - `profile_preparations` 的 RLS `using` 与 `with check`、列级 `update`、`outcome` 只能由 `preparing` 变为终态；`kernel_instances` 与 `sessions` 新列的列级授权；全部新函数的 `search_path`。
  - 关联：REQ-KER-011、REQ-APR-005、NFR-SEC-008；验证：`pnpm test:isolation -- packages/db/test/personal-capabilities`、`pnpm docs:check`。
- [ ] **T004** kernel-port 与 kernel-dsh：
  - 先写 `packages/kernel-dsh/test/dialects.test.ts`（能力四字段、`personalRows` / `localToolRows` / `personalDisabledRows` 与 ADR-0045 表一致、`personalStateDirs`、`permissionTools`）、`dump-config.test.ts`（真实输出样本；自定义标签不透明、别名炸弹、无法识别即抛错）、`permission.test.ts`（关联、部分参数 → 更新 → 请求的冻结值、冻结后变化、淘汰后的墓碑、`allow_once`、处理器抛错、会话关闭中止）；
  - 再实现 `KernelCapabilities` 新字段、`InstanceRequest.composition`、`ProfilePreparation` 端口（含 `bootstrapCommand`、`emptyProfileEntries`、`skillRoots`，取 T001 E9 结论）、`permissionTools`、`KernelDriver.setPermissionHandler`、方言个人层、`compile.ts` 的个人层、驱动的权限处理。
  - 关联：REQ-KER-010、REQ-KER-011、REQ-APR-005；验证：`pnpm lint`、`pnpm test -- packages/kernel-dsh packages/kernel-port`。
- [ ] **T005** 契约测试（每个支持的内核版本，真实 DSH）：
  - `packages/kernel-contract/src/suite.ts` 增加 AC1（含 `personalRows ∪ personalDisabledRows` 覆盖 `disabledRows`、HOME 跨重启保留）、AC2、AC10（共享实例一律拒绝；工作区外写入经处理器询问、允许后执行、拒绝后不执行）、AC12（关闭本地工具时 skill 脚本不可执行）、AC14（模型回合门控下完成回合、子 agent 与工作流）、AC15（只读 preset 说明 + 可写 `work/`）的用例；`baseRows` 常量由空 profile 的 `--dump-config` 断言；
  - 生成 `dump-config.test.ts` 用的真实输出样本（合成数据）。
  - 关联：REQ-KER-010、REQ-APR-005、REQ-PLG-007、REQ-SES-010；验证：`pnpm test:contract`。
- [ ] **T006** relay-stamp 与中继：
  - 先写 `packages/relay-stamp/test/verify.test.ts` 的 `vw` / `gen` 用例（模型网关与数据平面拒绝；包源要求）与 `apps/runtime-host/test/relay-parse.test.ts`、`relay.test.ts` 的 `pkg` 用例（注册表路径正则、基名不等于包名、百分号编码只允许 `%2f`、凭据头即 400、请求体即 400、取得的包记录）；
  - 再实现标注的 `vw` / `gen`、`PKG_UPSTREAM` 与取得的包记录。
  - 关联：REQ-EGR-005；验证：`pnpm test -- packages/relay-stamp apps/runtime-host/test/relay`。
- [ ] **T007** 夹具与 `pnpm plugin-fixtures:build`：
  - 先写 `tools/plugin-fixtures/test/build.test.ts`（确定性；清单不符即 `--check` 失败；静态分类：`skills-md` 不可执行、其余可执行；`build-script` 与 `native-gyp` 的 `hasInstallScript` 按包文件内容；`file:` / `link:` / `workspace:` / git / tarball / `npm:` 依赖说明被拒；基名不等于包名被拒；`bundleDependencies` 被扫描并列出）与 `tools/stack/test/plugin-fixtures.test.ts`（红队夹具只在 isolation 产物与指派中）；
  - 再写 `e2e/fixtures/dsh-plugins/` 的全部夹具源码、`tools/plugin-fixtures`（打包、归档、分类、参考准备）、`packages/core/src/dsh-plugins/classify.ts`，运行 `--write` 生成清单并提交。
  - 关联：REQ-PLG-001、REQ-KER-011；验证：`pnpm plugin-fixtures:build --check`、`pnpm test -- tools/plugin-fixtures tools/stack`。
- [ ] **T008** `apps/package-source`：
  - 先写 `test/package-source.isolation.test.ts`（AC4 全部用例：授权视图子集、非 `preparing`、他宿主、超时、视图外、他租户宿主签名、伪造视图头、重放、无标注、完整性不符、`name@version` 冲突、非普通依赖说明）与 `test/config.test.ts`（未设 `PLUGIN_FIXTURES_ENABLED` 或生产配置拒绝、清单无法解析或不符启动失败、缺配置启动失败、只绑定 `kernel-p*` 地址）；
  - 再实现服务、`ArchiveStore` 端口与 `FixtureArchiveStore`、组合根；在 `.dependency-cruiser.cjs` 中加入本服务的规则。
  - 关联：REQ-EGR-005、REQ-KER-011；验证：`pnpm lint`、`pnpm test:isolation -- apps/package-source`。
- [ ] **T009** 核心领域（`packages/core`）：
  - 先写 `test/dsh-plugins.test.ts`（夹具指派的合并、来源出错抛 `plugin-set-unavailable`、`executableNow`、粘滞的 `executableSinceRebuild`（开 → 关 → 离开）、`needsPreparation`、`needsRebuild` 全部真假格、`expectedRows`、`compareRows` 四格、`checkServed`、能力组合判定（`externalProfileDir: 'none'` 沿用基线、`profilePreparation: 'none'` 拒绝非空集））、`test/kernel-permissions.test.ts`（自动规则经 `permissionTools`、非个人实例拒绝、字符清理与截断标记）、`test/runtime-pool.test.ts` 的启动流水线用例（先写 `preparing` 记录、准备失败重试一次、核对失败重建后重试、判定只依据宿主侧事实、准备失败即 `failed` 且 5 分钟内不再尝试、超时把记录置为 `timeout`、`attempt` 重建后重新计数、只核对时记录当前代号、待生效组合移除可执行归档后的崩溃恢复先重建再启动、崩溃恢复只用当前挂载的组合与代）、`test/workspace.test.ts` 的个人 preset 渲染与预算；
  - 再实现 `src/dsh-plugins/`、组合 v2（含 preset 集合）、`startPersonal` 流水线、`KernelPermissionService`、`WorkspaceService` 的个人 preset 渲染、`SessionService` 的处理器设置、preset 工作目录与 skill 清单（只对本人）。
  - 关联：REQ-KER-011、REQ-APR-005、REQ-PLG-007、REQ-EGR-005、REQ-SES-010；验证：`pnpm test -- packages/core`。
- [ ] **T010** 启动器、宿主与沙箱脚本（`apps/runtime-host`）：
  - 先写 `test/launcher.test.ts` 的新用例（各新操作的固定形式与多余字段拒绝；`runs` 形状核对：范围、标签、`file:`、git、URL、路径、缺 `--ignore-scripts`、多余参数、错误的 `--registry`；`prepare` / `drop-generations` / `quarantine` / `reset` / `rebuild` 对运行中的实例拒绝且从不删除挂载中的代；`verify` 60 s 硬时限杀掉沙箱；准备与核对沙箱不注入实例密钥；每次启动重建 `profiles/acp`、挂载点占位、类型不符即 `mount-type-mismatch`；缺失条目以只读空占位挂载；只为组合中的 preset 写说明与建 `work` 挂载；`index-skills` 只读挂载 `data/dsh-home` 与 `data/agents-home` 根目录、不挂子目录；拒绝 `profile.generation` 不是当前挂载代且不是刚完成准备的代的 `restart`；每代新建目录；工作区操作并发上限）、`test/fs-boundary.test.ts`（fsops 不调用读取内容的接口）与 `test/wsops.test.ts`（AC8 全部规则：迭代遍历与超深目录、`.git/config` 允许清单、`config.worktree` 与 `worktrees/*/config*`、`.git` 文件形式、伪装的隔离目录、扩充的根文件清单、无法处理即整块隔离；链接、硬链接、FIFO、恶意文件名；`index-skills` 的工作区与个人 skill 只读前言、preset 工作目录的项目根止于 `/presets/<h>`、索引期间把 `skills` 换成符号链接时来自实例以外的结果为 0；`export` 拒绝链接；`reset` 不跟随链接；输出上限）；
  - 再实现启动器新操作、`personalOciSpec` 的 `kind`、`sandbox/prep-runner.ts`（管道收集子进程输出）、`sandbox/wsops.ts`、转发器的 `pkg`、宿主控制接口新路由；`.dependency-cruiser.cjs` 增加"`apps/runtime-host/src` 中只有启动器与 fsops 导入 `node:fs*`"。
  - 关联：REQ-KER-011、NFR-SEC-008、REQ-PLG-007；验证：`pnpm lint`、`pnpm test -- apps/runtime-host`。
- [ ] **T011** 镜像：
  - 沙箱根加入 `prep-runner.ts` 与 `wsops.ts`；
  - `pnpm runtime-personal:image:check` 增加：核对沙箱没有网络与模型凭据且 profile 只读；空插件集的基础 profile 与只读空占位；profile 条目逐项只读挂载后实例可启动、会话可恢复；实例中写 profile 条目与 home patch 得 EROFS；准备沙箱只能连到 `pkg.sock`；宿主进程 uid 不能打开 `p/*/data`；
  - 新增 `apps/package-source` 的镜像（非 root、只读根）。
  - 关联：REQ-KER-011、NFR-SEC-008；验证：`pnpm runtime-personal:image:check`。
- [ ] **T012** 模型网关回合门控：
  - 先写 `apps/model-gateway/test/personal-listener.isolation.test.ts` 的新用例（回合外 409 而 `GET /v1/models` 放行；宽限期内放行、之后被拒；`turn_seen_at` 超过 120 s 即不在回合中；未列出的方法与路径拒绝；数据库不可用 503；审计限频与定时补写 `suppressed`）；
  - 再实现。宽限期缺省值取 T001 E1 的结论。
  - 关联：R103、NFR-SEC-008、REQ-SES-010；验证：`pnpm test:isolation -- apps/model-gateway`。
- [ ] **T013** 数据平面：`apps/data-plane/test/personal-tool-bus.isolation.test.ts` 增加 AC11 与 AC13 的用例；组合根接入 `PluginSetExecutable`。
  - 关联：REQ-APR-005、REQ-EGR-005、NFR-SEC-008；验证：`pnpm test:isolation -- apps/data-plane`。
- [ ] **T014** server：
  - 先写 `apps/server/test/personal-capabilities.isolation.test.ts`（AC2 含可执行插件成员数、AC5 的重建与失败路径、AC7 的粘滞重建、会话中断与 `pendingRebuild`、AC8 的通知、成员导出与重置、管理员只能重置并通知成员、管理员导出被拒、AC12 含只对本人、AC13 含来源出错 503、AC15 的 preset 组合、AC20 的生产形态宿主拒绝）、`kernel-permissions.isolation.test.ts`（AC10 的 server 部分，含应答与过期竞争）、`instructions.test.ts` 的个人 preset 用例、`config.test.ts` 的夹具守卫；
  - 再实现组合根（`NoPlugins` / `FixturePluginSet`、`KernelPermissionService`）、空间配置 `localTools` 与 `executablePluginMembers`、审批类别与条件更新的决定接口、skill 清单接口、工作区导出 / 重置接口、实例接口新字段、回合中刷新 `turn_seen_at`、建会话的准备等待与错误码、宿主客户端的新路由。
  - 关联：REQ-KER-010、REQ-KER-011、REQ-APR-005、REQ-PLG-007、REQ-TEN-004、REQ-AUD-001；验证：`pnpm test:isolation -- apps/server`、`pnpm test -- apps/server`。
- [ ] **T015** 工作台：
  - 先写 `ApprovalList.test.tsx`（`REQ-APR-005 内核权限卡片显示由实例报告与允许一次 / 拒绝`）与 `SpacesPage.test.tsx`（`REQ-KER-010 空间配置页显示本地工具开关与范围说明`、`REQ-KER-010 控制台在关闭本地工具时显示装有可执行插件的成员数`）；
  - 再实现卡片、时间线事件与控制台开关。
  - 关联：REQ-APR-005、REQ-KER-010；验证：`pnpm test -- apps/workbench`。
- [ ] **T016** compose 与 `tools/stack`：
  - 服务 `package-source`（始终在 `app`，8095 只绑 `kernel-p*` 地址）、证书、`guling_pkgsrc` 角色与 Valkey `pkgstamp` 用户的密钥生成与播种、个人宿主的 `RELAY_UPSTREAM_PKG` 与 `extra_hosts`、server 与网关的新环境变量（`PLUGIN_FIXTURES_ENABLED=1` 只在开发 compose）、按 profile 的夹具产物与指派文件挂载；
  - `stack:up` 前 `pnpm plugin-fixtures:build --check`；
  - 冒烟 `packageSourceProbe`、`personalComposition`、`pluginFixturesGuard`；`tools/stack/test/compose-mounts.test.ts`（server 与数据平面不挂载实例数据、包源不在 `app` 上监听 8095）。
  - 关联：REQ-EGR-005、REQ-KER-010；验证：`pnpm stack:reset && pnpm stack:up && pnpm stack:smoke`。
- [ ] **T017** 红队、准备与兼容性（完整栈）：
  - `e2e/personal/redteam.isolation.test.ts` 增加按入口命名的用例 1–6、8、8a、9、10、10a（用例 10 的本地 bash 入口经 `allow_once` 升级写入 `DSH_HOME`），AC3（本地工具开 / 关）、AC2 的范围测试、AC6 的红队项、核对沙箱 `!!js` 探针、准备期金丝雀、`NFR-SEC-008 索引期间 skills 被换成符号链接时不读到实例以外的内容` 与 `REQ-PLG-007 他人的 skill 不可见`；每项带阳性对照；
  - `e2e/personal/preparation.isolation.test.ts`（`build-script`、`engines-mismatch`、核对失败重建）；
  - `e2e/personal/compat.isolation.test.ts` 与 `e2e/personal/harness/`（基准为运行时镜像的一次性容器）；
  - 关联：NFR-SEC-008、REQ-PLG-001、REQ-KER-011；验证：`COMPOSE_PROFILES=isolation pnpm stack:up && pnpm test:isolation`、`pnpm docs:check`（红队文件引用的测试名存在）。
- [ ] **T018** 工作台 e2e 与基准：
  - `e2e/browser/kernel-permission.spec.ts`；
  - `pnpm bench:personal` 增加组合变化需要重新准备 profile 的 P95（输出键 `prepareChangeP95Ms`）与分阶段耗时，结果写入设计"实测"。
  - 关联：REQ-APR-005、NFR-PERF-006；验证：`pnpm e2e`、`pnpm bench:personal`。
- [ ] **T019** 静态检查：`tools/docs-gate` 增加"`dsh plugin` 命令片段只在 `packages/kernel-dsh` 方言中"的检查与单元测试 `tools/docs-gate/test/dsh-internals.test.ts`（文件系统边界由 T010 的依赖规则与 fsops 测试、T011 的镜像检查、T016 的 compose 测试承担）。
  - 关联：REQ-KER-011；验证：`pnpm docs:check`、`pnpm test -- tools/docs-gate`。
- [ ] **T020** 文档同步（设计"需要同步的文档"中"实施时同步"的部分）：arc42 第 5、7 章、ADR-0041 修订注记、kernel-surface 的 E9 结论与 `skillRoots`、运维文档、CLAUDE.md 常用命令（风险、硬规则例外与 REQ / ADR 注记已在规格修订时写入）。
  - 关联：—；验证：`pnpm docs:check`。
- [ ] **T021** 运行完成的定义中的全部检查：
  - `pnpm check`、`pnpm test:contract`、`pnpm test:isolation`（含 `isolation` profile）；
  - `pnpm runtime-personal:image:check`、`pnpm plugin-runner:image:check`、`pnpm plugin-fixtures:build --check`；
  - `pnpm stack:up && pnpm stack:smoke`、`pnpm e2e`、`pnpm bench:personal`；
  - 安全、内核边界与文档一致性三项审查；
  - 更新路线图 9.2 状态与进展日志，跳过的检查写明原因与风险。
  - 关联：全部；验证：上述命令。

## 实施状态（实施代理维护，中断后从这里接续）

- （尚未开始。）

## 修订记录

- 2026-11-18 初稿（draft）。
- 2026-11-18 按文档审查与安全审查修订：T001 增加 E9、E9b 并重做 E4、扩充 E7；T003、T004、T006–T012、T014–T020 按设计修订记录更新。
- 2026-11-18 按复审修订（N1、N2、N3 与低项，见设计修订记录）；批准（autonomous, 2026-11-18）。
