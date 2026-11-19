---
status: approved (autonomous, 2026-11-19)
spec: 044-data-plugins
---

# 任务

## 前置

- 规格 044 的 spec 与 design 已批准；协调者决定 1–6（2026-11-19）已写入规格"决定"，待决问题已清空。
- 规格 043（9.5）已提交：本规格对 `internal.yaml`、`runtime-host.yaml`、`session-events.yaml`、`model-gateway.yaml`、`plugin-supervisor.yaml`、`docs/04-api/README.md`、`mcp/guling-tools.md` 的改动与迁移 0028 都依赖 043 合入后的状态；被替换的函数（`auth_tool_context`、`auth_model_instance`）以替换时最新的定义为起点。
- 9.1–9.4（规格 039–042）已完成；ADR-0044–0047 已接受（开发阶段）。
- `data-gateway.yaml` 与 `data-plugin-runner.yaml` 的契约类型由协调者在规格提交时以 `pnpm gen:contracts` 生成并随规格提交；T002 修改共享 YAML 后再生成一次。

## 实现代理的简报

- 不读取 `deploy/compose/.env` 与 `deploy/compose/.generated/`，不递归搜索 `deploy/compose`；不打开 `packages/core/test/fixtures/injection/blind/*`。
- 不执行宿主级 Docker 清理，只操作 `guling` 项目的容器、卷与网络；临时文件与实测脚本放 `.tmp/p044/`。
- 测试、夹具、合成数据源与敏感数据样本只用合成数据（合成患者 `P0001`–`P0020`、合成身份证号、手机号与登记格式的合成病历号）；合成数据源的凭据由 `tools/stack` 生成，不进仓库、不进日志。
- 数据源凭据只由运行器从 OpenBao 读取、只进数据沙箱；server 只读 OpenBao 元数据；任何接口、日志、审计、事件与测试快照都不出现凭据值。
- 运行器进程与 server 从不解包归档；声明只在入库宿主的 `scan` 沙箱中读出；锁文件比较只在安装沙箱中进行。
- 古灵代码不读写 `DSH_HOME`；`mcpServersOf` 只解析入库沙箱中 `dsh --dump-config` 的输出、从不求值；MCP 客户端行的包名与配置键只写在 `packages/kernel-dsh/src/dialects/` 中；CLAUDE.md 的例外不扩大。
- 保护性动作（停用、停止沙箱、删除）不因审计失败而停止；授予性动作与每次数据调用审计失败即不生效。
- 任何环节不确定即拒绝：解析失败、限速存储不可用、运行器不可用、签名不一致、声明不合法——一律拒绝，从不降级。
- 每个任务先写测试（测试名以 REQ / NFR 编号开头，名称取自规格各 AC），看到失败后再实现。

## 任务

- [ ] **T001** 实测（设计"实测"E1–E8）：脚本在 `.tmp/p044/t001/`；先建合成样例 `e2e/fixtures/dsh-plugins/synth-data/`（无第三方依赖）、夹具 `dup-mcp-name`、合成数据源脚本与红队数据插件 `redteam-data` 的最小版本；E1 决定 `mcpServersOf` 的实现与传输拼写映射；E2 记录同名行、停用行是否启动进程与恢复时改变挂载集合的行为；E3 决定安装命令形状；E4 决定独立回环地址与凭据管道是否可行（不可行时按设计修订并请协调者重新评审）；E8 校准容量。结论写入设计"实测"。
  - 关联：REQ-DP-009、REQ-DP-010、NFR-SEC-008；验证：脚本输出与结论记录。
- [ ] **T002** 接口：核对 `data-gateway.yaml`、`data-plugin-runner.yaml` 与 T001 结论一致；按设计"需要同步的文档"第 1–5 项修改 `internal.yaml`、`runtime-host.yaml`、`session-events.yaml`、`model-gateway.yaml`、`plugin-supervisor.yaml`、`docs/04-api/README.md`、`mcp/guling-tools.md`（原因码 `outside-turn`）；运行 `pnpm gen:contracts`；工作台 `api/data-gateway.ts`。
  - 关联：REQ-DP-009、REQ-DP-010、REQ-CH-008、NFR-SEC-009；验证：`pnpm gen:contracts:check && pnpm lint:api && pnpm docs:check`。
- [ ] **T003** 迁移 `0028_data_plugins.sql`（编号被占用则顺延；注释标注级别与加密），运行 `pnpm db:docs`。先写 `packages/db/test/data-plugins.isolation.test.ts`：条目类别 `data` 与不可修改（`REQ-DP-009 条目类别创建后不可修改`）；`data_declaration` 与 `data_admitted_kernels` 的规则与不可修改；现有 `mcp_servers` 的 `[]` 被迁移为 `{}` 且检查约束拒绝数组；全部新表（含两张平台表）启用并强制 RLS，平台表无应用角色表权限、只经定义者函数且 `platform_data_allowlist_put` 核对平台管理员；`data_credential_refs` 的主键与"同一引用不跨安装"（`REQ-DP-009 同一凭据引用不能被两个安装共用`）；`data_plugin_bindings` 与引用表的一致性触发器；`data_tools` 按安装唯一（`REQ-DP-009 工具确认按安装记录，同一归档的两个安装互不沿用` 的数据库部分）；`data_catalog_generations`；`data_plugin_space_roles` 的上限触发器；`session_data_mounts` 不可修改与会话级联；`auth_data_mount` 的全部真假格（他会话、执行者会话、安装已卸载、空间禁用、范围不覆盖、版本安全撤回、数据源停用、沙箱非就绪、角色上限与收窄、返回 `runner_id` 与目录代号）；`data_tool_catalog(p_credential_hash, p_mount)` 只由挂载推出租户与杂凑；`data_called_for_session` 核对成员并只返回白名单字段；`data_calls_unmatched` 只返回 id 与时间；`data_plugin_space_roles` 的空数组与上限触发器；替换后的 `auth_tool_context` / `auth_model_instance` 新列；`guling_dataplane` 不能读绑定、引用与数据源表；新函数的 `search_path` 与授予对象。
  - 关联：REQ-DP-009、REQ-DP-010、NFR-SEC-009；验证：`pnpm test:isolation -- packages/db/test/data-plugins`、`pnpm docs:check`。
- [ ] **T004** core 纯函数：先写
  - `packages/core/test/data-declaration.test.ts`、`data-intake.test.ts`（AC1：严格模式、`text` 格式限制、占位、受保护变量、`data-kernel-import`、安装脚本、逐内核版本判定、同名与 `null` 名称、没有 `mcpServersOf` 的内核版本、合成样例通过）；
  - `data-addresses.test.ts`（AC3：PX-E10 的 19 个用例、扩充的每个前缀与 Docker Desktop 宿主网关段、运行器自身地址与控制网络子网前缀、逐个列出的部署网段、过宽前缀、混合结果、开发例外标记在 `GULING_DEPLOYMENT` 不是 `compose-dev` 时即拒绝启动的判定函数）；
  - `data-confirmation.test.ts`（AC5：逐字段只能收紧、签名、按安装沿用、绑定变化重开、超限元数据、`claims`；AC2：角色上限 ∩ 收窄、`null` 不限、空数组与空交集拒绝全部角色、空间负责人不能越过上限）；
  - `credential-echo.test.ts`（AC8：每种编码与三种对齐、错误对象与工具清单输入、无误报样本）；
  - `data-result.test.ts`（AC13：只有 `text` 格式处理文本部分，`structured` 与 `json-text` 下丢弃全部非 JSON 部分；有 JSON 部分或字段声明即丢弃全部非 JSON 部分——含"结构化结果加带非格式化标识与 L3 字段的重复文本部分"、`json-text` 中不可解析的部分、无损解析与尾数有效数字 ≥ 12 位或超出安全整数的数字（含小数与指数形式、前导零不计、11 位有效数字不命中）、键与数字的标识检测、错误码只给固定文本）；
  - `data-gateway.test.ts`（AC12：每种拒绝原因、L3 不调用、preset 非空 / 为空、PDP 输入只加入按角色放行的内部名；AC2：有数据挂载的组合计为可执行）；
  - `data-mounts.test.ts`（挂载 id 与沙箱键、`dataMountsOf` 的内核版本记录与冲突、`dataDisabledRowsOf` 包含不挂载的数据插件的行、`mountUrlOf` = `<toolBusUrl>/i/<实例>/d/<挂载 id>`）；
  再实现 `packages/core/src/data-plugins/{declaration,addresses,confirmation,credential-echo,result,mounts}.ts`。
  - 关联：REQ-DP-009、REQ-DP-010、REQ-DP-004、REQ-DP-005、REQ-EGR-005、NFR-SEC-008；验证：`pnpm test -- packages/core`、`pnpm lint`。
- [ ] **T005** 内核端口与方言：先写 `packages/kernel-dsh/test/mcp-servers.contract.test.ts`（每个受支持内核版本：合成样例与 `dup-mcp-name` 的 `--dump-config` 经 `mcpServersOf` 得到期望定义，`!!js` 字段为 `null`，传输映射到端口枚举，不求值）、`data-mounts.contract.test.ts`（数据行停用、同名会话级挂载与 `guling` 并存且工具名不变；E2 记录的同名行行为与停用行不启动进程的断言）与方言单元用例（`dataDisabledRows` 写入最后一层且计入组合杂凑、期望行清单中数据行为停用）；再按设计第 3 节实现仅有的两项端口改动（`InstanceComposition.dataDisabledRows`、可选的 `ProfilePreparation.mcpServersOf`；`KernelAdapter` 已有的 `mountedToolName` / `toolOrigin` 不改）；假内核同步。
  - 关联：REQ-DP-009、REQ-PLG-001；验证：`pnpm test:contract`、`pnpm test -- packages/kernel-dsh`。
- [ ] **T006** 市场与入库：先写 `apps/server/test/data-intake.isolation.test.ts`（AC1 的 server 用例）与 core 入库的数据分支；再实现：`scan` 沙箱读出根包 `guling-data.json`、`parseDataDeclaration` 复核、参考准备按内核版本写 `mcp_servers`、`dataIntakeProblems` 与 `decideDataIntake`、`data_admitted_kernels`、`MarketService` 接受 `kind: 'data'`、安装规则与服务器名冲突、`PluginArchiveRef.kind` / `dataServers` / `dataAdmittedKernels`、`RevocationListener` 接入；同步修改规格 041 AC11 中断言 `mcp_servers` 为数组的测试（改为按内核版本的对象）；docs-gate 第 8 项名单与"MCP 客户端行的包名只在方言中"。
  - 关联：REQ-DP-009、REQ-PLG-003、REQ-PLG-004；验证：`pnpm test -- packages/core apps/runtime-host`、`pnpm test:isolation -- apps/server/test/data-intake`、`pnpm docs:check`。
- [ ] **T007** 数据插件运行器：先写
  - `apps/plugin-runner/test/data-install.test.ts`（AC6：输入杂凑、不解包、安装沙箱无网络、命令形状常量、锁文件不等与非注册表来源即删除输出、pnpm 版本与杂凑独立固定）；
  - `data-sandbox.test.ts`（AC7、AC8、AC12：OCI 规格、`/etc/hosts` 与每个登记数据源一个回环地址与中继（两个逻辑数据源绑定同一登记数据源时共用）、沙箱端口映射、无能力、`runsc` 命令行无调试选项、凭据只经管道（OCI 配置与环境配置中没有）、OCI 包启动后删除、受保护变量、`rootPackage` 校验、`GULING_CLAIMS_KEYS`、stderr 丢弃、错误文本不转发只给固定错误码、原始 JSON-RPC 行（含数字原文）/ 工具清单 / 错误对象的回显检查、凭据只保存在运行器内存直到沙箱停止、并发 / 时限 / 大小上限、服务器发起的请求被拒）；
  - `data-relay.test.ts`（连接前以永远拒绝范围与自身接口地址复核、不解析主机名、并发与空闲断开、更新钉住）；
  - `data-api.test.ts`（只在 `DATA_RUNNER_LISTEN` 监听、客户端证书身份与控制密钥 / 一次性令牌的路径授权、`jti` 不可重放、只接受 `typ: data-call`（`data-claims` 令牌 401）、他租户 403、服务端证书含租户、`/v1/state.controlSubnets`、开发例外标记在 `GULING_DEPLOYMENT` 不是 `compose-dev` 时即拒绝启动）；
  - `data-verdict.test.ts`（设计 4.9 的 `Verdict` 字段定义与映射：`runnerInstance` 变化、未知沙箱子 cgroup、`limitsMatch=false`、不适用字段）；
  再实现 `src/data/*`、`sandbox/data-init.ts`、`sandbox/data-install.ts`、镜像（独立固定的 pnpm 与副本模块）；`plugin-runner:image:check` 加入数据类别（真实 runsc：安装与锁文件篡改、同端口不串线、无能力进程在沙箱端口监听、沙箱内直连各类地址失败、套接字创建失败、`runsc` 自检与逃逸样本、启动后扫描运行器文件系统中的哨兵凭据为 0、合成样例启动到就绪）；docs-gate 第 9 项扩展到 `apps/plugin-runner/src/data`。
  - 关联：REQ-DP-009、REQ-DP-010、NFR-SEC-008、NFR-SEC-010；验证：`pnpm test -- apps/plugin-runner`、`pnpm plugin-runner:image:check`。
- [ ] **T008** 中继与数据平面：先写 `apps/runtime-host/test/relay.test.ts` 的数据挂载用例（AC10：确切路径列表、他实例与未列出的 id、后缀与查询串被拒；每实例请求速率上限）；`apps/data-plane/test/data-gateway.isolation.test.ts`（AC2、AC5、AC9、AC11、AC12、AC13 的数据平面用例，以替身运行器：目录代号、preset、签名的声明、监督判定不可用）、`data-rate-limit.isolation.test.ts`（两个副本共享计数、每分钟与每回合、Valkey 不可用即拒绝、覆盖 `guling` 挂载与创作监听、拒绝节流与 `suppressed`、`REQ-DP-010 拒绝风暴之后归于沉寂时剩余计数以汇总审计写出且不丢失`（`GETDEL` 清扫、键过期））、`data-audit.isolation.test.ts`（AC14：意图行字段含成员 / 实例 / 空间 / 用途且失败即不调用、结果行字段齐全、不含参数 / 结果 / 错误文本、审计失败即作废、`tool.called` 新字段）、`data-runner-client.test.ts`（按 `runner_id` 选择、证书身份中的租户、`redirect: 'error'`、无损解析）与 `config.test.ts`（`REQ-DP-010 数据挂载的结果长度上限缺省 8000 且配置只能在 2000 到 16000 之间`：16000 为硬上限）；再实现中继路径列表与限速、个人监听的数据挂载路径、`ToolBusService.visibleDataTools` / `callData`、限速与拒绝节流注入个人与创作总线、`PgDataMountSource`、`DataRunnerClient`、创作监听的拒绝、`involvesPatientData` 与可执行判定加入数据挂载。
  - 关联：REQ-DP-010、REQ-DP-009、REQ-EGR-005、NFR-SEC-008、NFR-SEC-009；验证：`pnpm test -- apps/runtime-host apps/data-plane`、`pnpm test:isolation -- apps/data-plane`。
- [ ] **T009** server：先写 `apps/server/test/data-sources.isolation.test.ts`（AC3、AC4：角色、通用拒绝原因与审计中的具体原因、`source-exists`、重新钉住、刷新停用、允许清单删除即停用、绑定规则、凭据只读元数据）、`data-plugins.isolation.test.ts`（AC2、AC10、AC14：安装规则、会话挂载只来自当前组合且内核版本有记录、挂载地址为 `<toolBusUrl>/i/<实例>/d/<挂载 id>`、恢复沿用记录、名称冲突不挂载、确切路径列表下发、角色上限与收窄（调低上限时求交并审计、省略字段不变）、管理动作的审计分类）、`data-runtime.isolation.test.ts`（AC4、AC6、AC8、AC9：绑定变化重建并重开确认、安装前复核撤回、编排、退避与停用、版本切换与排空、安全撤回、运行器固定与证书不一致、**凭据回显第一次即停用且重新启动须轮换引用**、声明公钥下发与轮换时重建启用 `claims` 的沙箱、意图行对账（逐租户遍历））、`data-evidence.isolation.test.ts`（AC15：本人、按内核版本的适配器判定工具名、两个服务器同名工具不串、只有元数据）、`data-plugins-api.isolation.test.ts`（AC19：按 YAML 比对）与 `config.test.ts`（`DATA_RUNNERS` 格式、开发例外标记）；再实现 `DataPluginService`、仓储、路由、会话创建 / 恢复的挂载与 `dataDisabledRows`、定时任务、`pnpm secrets:data-source`。
  - 关联：REQ-DP-009、REQ-DP-010、REQ-CH-008、REQ-CH-009、REQ-AUD-001；验证：`pnpm test:isolation -- apps/server/test/data-`、市场与个人实例既有隔离测试回归。
- [ ] **T010** 模型网关（NFR-SEC-009）：先写 `apps/model-gateway/test/model-requested.isolation.test.ts`（个人与创作监听的每个请求写 `model.requested` 且字段齐全、不含请求内容、审计失败 503、共享实例不变）；再实现。
  - 关联：NFR-SEC-009；验证：`pnpm test:isolation -- apps/model-gateway`。
- [ ] **T011** 工作台：先写 `apps/workbench/test/evidence/gateway-evidence.test.tsx`（AC15：标签、对应方式与说明、去除双向与零宽字符并限长、接口失败显示"数据证据暂不可用"）、`tool-source.test.ts`（数据挂载计为古灵挂载；匹配只用 `tool.call` 的来源字段中 core 计算的 `server` 与 `pep.decision` 的可选 `server` / `tool`，不同服务器的同名工具不串；静态检查工作台不解析 `mcp__` / `__`）与 docs-gate 的 `mint(` 静态检查单元；再实现 `gatewayEvidence`、会话页接入、基于来源字段与 `pep.decision.server` 的匹配与工具来源归属。
  - 关联：REQ-CH-008；验证：`pnpm test -- apps/workbench tools/docs-gate`、`pnpm lint`。
- [ ] **T012** 合成样例与夹具：完成 `synth-data`（最小 PostgreSQL 客户端与 FHIR 客户端的单元测试，以替身服务器；占位与沙箱端口）、`dup-mcp-name`、`redteam-data`（AC17 第 1–3、5–8 条）、`redteam-bundle` 的回合外调用 Host 工具；运行 `pnpm plugin-fixtures:build --write`；合成数据源的生成脚本与 Dockerfile 片段。
  - 关联：REQ-DP-009、REQ-PLG-001、NFR-SEC-008；验证：`pnpm test -- e2e/fixtures/dsh-plugins/synth-data`、`pnpm plugin-fixtures:build --check`。
- [ ] **T013** compose 与 `tools/stack`：先写 compose 测试（`dsnet-*` 上只有运行器与数据源；运行器只在 `data-run-*` 与 `dsnet-*` 上且只在控制网络地址监听；server、data-plane 与个人宿主不在 `dsnet-*` 上；生成的 `DATA_ALWAYS_DENY` 逐个列出除 `dsnet-*` 外的全部网段；种子允许清单只有 `/32` 条目；生产模板无开发例外标记）与冒烟 `REQ-DP-009 synthDataPluginChain`、`REQ-DP-010 outsideTurnRefused`、`REQ-DP-010 dataSourceNetworkIsolated`；再实现网络（核对与 043 的网段不冲突）、`data-runner-t1` 与监督容器、合成数据源、OpenBao 策略、AppRole 与声明签名密钥、证书（含租户身份）、种子、isolation profile 的第二租户、诱饵与可控 DNS。
  - 关联：REQ-DP-009、REQ-DP-010、NFR-SEC-008；验证：`pnpm test -- tools/stack`、`pnpm stack:up && pnpm stack:smoke`。
- [ ] **T014** 隔离与红队：`e2e/data-plugins/data-runner.isolation.test.ts`（AC17 第 1–3、5–8 条与 AC8 的哨兵凭据全链路扫描）与 `data-gateway.isolation.test.ts`（AC17 第 4 条、AC11 回合外与限速、AC14 按实例比对网关侧计数与审计行数加 `suppressed`、AC9 安全撤回 5 分钟内停止）；每一项成功次数为 0。
  - 关联：NFR-SEC-008、NFR-SEC-009、REQ-DP-010；验证：`COMPOSE_PROFILES=isolation pnpm test:isolation`。
- [ ] **T015** 端到端与基准：`e2e/browser/data-plugin.spec.ts`（AC18：句柄、裁剪、证据面板、L3 拒绝；CSP 违规为 0、无 DSH Web 请求）；`pnpm bench:pep` 加数据挂载项（含意图行）并记入设计"实测" E8。
  - 关联：REQ-DP-009、REQ-CH-008；验证：`pnpm e2e`、`pnpm bench:pep`。
- [ ] **T016** kernel-surface、ADR 注记与审查：按设计"需要同步的文档"第 6、8 项起草 ADR-0046 / 0009 / 0018 / 0033 / 0024 / 0047 注记与 kernel-surface #5、#9、#13、#15、#20、已知行为与升级复核（交协调者批准后写入）；`security-reviewer`、`kernel-boundary-reviewer`、`docs-consistency-reviewer` 三项实现审查，意见逐项修订并记入规格与设计的修订记录。
  - 关联：全部；验证：三份审查通过、`pnpm docs:check`。
- [ ] **T017** 文档同步与完成的定义：arc42 第 5、7、8、11 章（R136–R142）、`docs/07-operations/data-plugins.md`、规格 041 / 042 / 043 修订记录（9.6 钩子已实现）；交协调者：PRD 与术语表注记、路线图（9.6、"9.6a"、4.10）与进展日志、CLAUDE.md 命令（"需要同步的文档"第 7、9、11 项）；运行 `pnpm check`、`pnpm test:contract`、`COMPOSE_PROFILES=isolation pnpm test:isolation`、`pnpm plugin-runner:image:check`、`pnpm plugin-fixtures:build --check`、`pnpm stack:up && pnpm stack:smoke`、`pnpm e2e`。
  - 关联：全部；验证：上述命令全部通过，跳过的检查在提交说明中写明原因与风险。

## 实施状态（实施代理维护，中断后从这里接续）

- 2026-11-19 规格、设计与任务起草（draft）；规格阶段新建 `docs/04-api/openapi/data-gateway.yaml` 与 `data-plugin-runner.yaml`（`pnpm lint:api` 通过）。未修改任何共享文件，全部列入设计"需要同步的文档"。迁移编号 0028 与风险编号 R136–R142 为暂定。
- 2026-11-19 按三份设计审查（内核：需修改；文档：修后批准；安全：未通过，1 高 7 中）与协调者决定 1–6 修订 spec / design / tasks / 两个 YAML（逐项见规格修订记录）；待决问题清空。
- 2026-11-19 按复审（"修后批准"）小修；spec、design、tasks 批准（autonomous, 2026-11-19）。`pnpm lint:api` 通过；`pnpm docs:check` 唯一的失败为规格 043 未更新的数据字典。契约类型由协调者在规格提交时生成。
- 下一步：批准、且规格 043 提交后从 T001 开始。
