---
status: approved (autonomous, 2026-11-18)
spec: 040-personal-capabilities
requirements: [REQ-KER-010, REQ-KER-011, REQ-APR-005, REQ-PLG-001, REQ-PLG-007, REQ-EGR-005, NFR-SEC-008, NFR-SEC-010, NFR-PERF-006, REQ-SES-010, REQ-APR-003, REQ-AUD-001, REQ-TEN-004]
roadmap-step: 9.2
---

# 个人实例能力与 profile 准备：个人能力集与空间"本地工具"开关、DSH 权限请求转交成员、准备沙箱中的 `dsh plugin` 安装与 `--dump-config` 一致性检查、`DSH_HOME` 重建与工作区隔离、9.1 推迟项

## 目标

步骤 9.2 在 9.1（规格 039）交付的个人实例、沙箱、中继与回合门控之上，按 ADR-0045 开启"与 DSH 一样"的能力，并让插件经 DSH 自己的命令行进入实例：

1. 个人实例的启动组合从安全基线（ADR-0014）换成个人能力集：本地 bash 与文件工具、skill、进程内子 agent（含 `agent-team`）、工作流与目标；空间级"本地工具"开关。HOME、`DSH_AGENTS_HOME` 与 `DSH_HOME` 中的用户 skill 跨重启保留（与 DSH 一致，用户决定）。
2. DSH 原生权限请求按 DSH 的缺省转交成员，回合阻塞等待应答（有超时）；工具总线上 MCP 写工具的审批仍为异步。
3. 插件只在准备沙箱中经 `dsh plugin --profile acp add` 安装，来源只有内部包源视图；准备后以 `--dump-config` 核对完整行清单；profile 逐项只读挂载进实例；可执行组合包离开有效插件集时删除重建 `DSH_HOME` 与 HOME，并在所有层级隔离工作区项目配置。
4. 模型请求按实例做回合门控（R103 复议的决定）。
5. 承接 9.1 推迟的工作区项目配置隔离、preset 会话的可写工作目录，以及 NFR-SEC-008 用例 9、10、10a。

完成标准（路线图 9.2）：

1. 兼容性样例集在个人实例中的结果与单机 DSH 一致；
2. NFR-SEC-008 用例 8a、9、10、10a 被拒；
3. profile 准备 P95 ≤ 60 s（NFR-PERF-006）；
4. 开启本地工具前复议模型请求的回合门控（R103）——决定见 AC14。

**9.3 之前插件从哪里来**（见"决定"第 1 条）：9.2 不做市场、入库检查、归档表与安装表。9.2 只提供：

- 仓库内一组**合成的、本地构建、按 SHA-256 与完整性值固定的测试归档**（兼容性样例集、红队与失败路径样例）；
- 最小的只读包源 `apps/package-source`，只有"夹具归档存储"一种存储，视图由 server 的准备记录授权、由中继标注声明；
- 开发 / 测试专用的"夹具插件集"来源（把夹具指派给租户、空间或成员），须显式开启且只在开发形态下可用。

**9.2 与 9.3 的分工**：9.2 定型准备沙箱、`pkg` 中继上游与标注的视图声明、包源的视图授权协议与只读接口、准备与核对流程、重建与隔离规则、`ArchiveStore` 与 `EffectivePluginSetSource` 两个端口。9.3 新增：数据库归档存储（实现 `ArchiveStore`）、入库检查（静态分类、敏感数据扫描、依赖说明规则、参考准备产生期望行与 skill 清单）、安装表与范围（实现 `EffectivePluginSetSource`）、平台 / 租户市场视图与可见性、批准构建的断网执行、撤回。9.3 若需改动 9.2 定型的部分，须修订本规格。

架构依据：

- [ADR-0045](../../docs/02-architecture/adr/0045-personal-instance-capabilities-and-profile-preparation.md)（主体，含 2026-11-18 修订注记）；
- [ADR-0044](../../docs/02-architecture/adr/0044-personal-instances-gvisor-network-boundary.md)（沙箱、中继、回合门控，含 2026-11-18 的模型回合门控注记）；
- [ADR-0047](../../docs/02-architecture/adr/0047-plugin-markets-review-install-scope-supply-chain.md)（只取包源视图、归档格式、锁文件可追溯与构建脚本规则，含 2026-11-18 注记）；
- [ADR-0013](../../docs/02-architecture/adr/0013-human-in-the-loop-via-tool-bus.md)、[ADR-0014](../../docs/02-architecture/adr/0014-space-instance-launch-baseline.md)、[ADR-0017](../../docs/02-architecture/adr/0017-in-place-instance-restart.md)、[ADR-0041](../../docs/02-architecture/adr/0041-agent-factory-per-session-presets.md) 及其 ADR-0045 修订注记；
- [规格 039](../039-personal-instances/spec.md)（个人实例、启动器、中继、标注、回合门控）。

## 术语

- **个人能力集**：ADR-0045 能力表中"个人实例"一列开启的行（AC1）。组合策略 `capabilityPolicy` 取值：`baseline`（共享实例与 9.1）、`personal`、`personal-no-local-tools`（空间关闭"本地工具"）。
- **有效插件集**：某个个人键（租户、成员、空间、用途）在当前时刻应装进实例的归档集合。9.2 由"夹具插件集"来源给出，9.3 由安装表给出。
- **归档**：ADR-0047 的发布单位，按 SHA-256 内容寻址；内容为 `archive.json`（根包、依赖闭包中每个包的名、版本、完整性值与文件名、归档锁文件）与 `packages/<文件>`。9.2 的归档只来自夹具。
- **可执行**（对一个归档，在某次组合中）：按 ADR-0047 的静态保守分类为可执行；或空间开启"本地工具"且归档携带 skill。
- **自上次重建起可执行**（`executableSinceRebuild`，粘滞）：该归档自实例上次重建（或首次准备）以来任一次组合中被判为可执行。重建判定与只限域内判定都用这一粘滞值。
- **准备沙箱**：与个人实例同形态的短命 gVisor 沙箱，分三种：
  - **profile 准备沙箱**：只挂载它自己新建的 `DSH_HOME`、HOME 与 `DSH_AGENTS_HOME`（每次从空开始），网络只经中继到该实例的包源视图，没有模型凭据；
  - **核对沙箱**：一次性的空 `DSH_HOME` 与 HOME，准备好的 profile 逐项只读挂载，没有任何网络与模型凭据；
  - **工作区沙箱**：只挂载该实例的工作区与 preset 工作目录（做 skill 索引时另只读挂载启动器所有的根目录 `data/dsh-home` 与 `data/agents-home`，脚本在沙箱内以 `lstat` 进入其中的 `skills/`），没有网络，执行工作区隔离、skill 索引、工作区导出与重置。
- **profile 代**：一次成功准备的产物，位于实例数据目录的 `prep/g<N>/`；实例只挂载当前代，旧代在新代启动成功后整体删除。
- **重建**：删除并重新建立实例的 `DSH_HOME`、HOME 与 `DSH_AGENTS_HOME`，并在工作区的所有层级隔离项目配置；之后该实例的历史会话不能再继续。
- **工作区隔离**：把可能被插件改写的项目配置改名移入工作区根的 `.guling-quarantine-<时间>/<原相对路径>`，不删除。
- **由实例报告**：内容来自实例（ACP 事件、权限请求的参数），插件可以伪造（R104）。权限卡片以此标注。

## 承接清单

| 来源 | 内容 | 本规格的处理 |
|---|---|---|
| ADR-0045"开发阶段接受的前提与待办" | 契约测试锁定个人组合的 `--dump-config`、"本地工具"关闭恰好禁用 9 行 | AC1、AC2（创作组合随 9.5） |
| 同上 | 完整的兼容性样例集（REQ-PLG-001） | AC16 |
| 同上 | 工作台 skill 菜单的准备沙箱索引（PX-E6） | AC12（接口；菜单界面随 9.4） |
| 同上 | 准备沙箱 HOME 中 pnpm `fetch-retries` 使失败尽快结束（未实测） | T001 E2；AC5 |
| 同上 | 经批准构建的断网执行与被忽略构建清单核对 | 9.2 没有批准来源：含安装脚本的包一律使组合被拒（AC5）；批准与断网执行随 9.3 |
| 同上 | `openat2` 辅助程序（宿主侧须打开工作区文件时才需要） | 不需要：宿主侧从不打开工作区文件（AC9） |
| ADR-0044 R103 注记、规格 039 AC9 | 开启本地工具前复议模型请求的回合门控 | AC14（决定：按实例门控，宽限期后失败即拒绝） |
| 规格 039 设计 3.4 | preset 会话的可写工作目录、工作区项目配置隔离 | AC15、AC8 |
| 规格 039 AC12 | NFR-SEC-008 用例 9、10、10a；探针改为真实的 Host 插件、`!!js`、stdio MCP 与本地 bash 入口 | AC17 |
| REQ-EGR-005 第 1 条实施注记 | 准备沙箱与内部包源上游 | AC4 |
| NFR-PERF-006 | 组合变化需要重新准备 profile 时 P95 ≤ 60 s | AC18 |
| ADR-0045 创作实例、`plugin_manager` 批准即请求 | 9.5 | 只留钩子：自动规则按实例类别分支（AC10），9.2 只实现个人实例分支 |

## 现状盘点（2026-11-18 代码，提交 2735e88）

- **方言**：`packages/kernel-dsh/src/dialects/v0_2_2.ts` 只有安全层 `securityLayer`（禁用 26 行），`v0_2_2_rc2.ts` 另禁用 `agent-team`、`tool-agent-team`；没有个人层、没有 profile 准备与 `--dump-config` 解析。
- **能力表**：`KernelCapabilities` 有 `externalPermissionRequests`（注释为"古灵一律拒绝"），没有 ADR-0045 的四个新字段。
- **驱动**：`DshAcpDriver` 的 `requestPermission` 一律选拒绝项并发出 `permission.requested`；归一化器只把 `tool_call` 的 `rawInput` 经脱敏放进事件，没有按 `toolCallId` 的关联。
- **个人实例**：组合中 `capabilityPolicy` 恒为 `baseline`、`plugins` 恒为空；`ExecutableContentSource` 只有 `NoThirdPartyContent`。重启只保留 `stateDirs`（`dsh-home`）与工作区，HOME 与 `agents-home` 每次清空（规格 039 内核审查 2、3）。
- **启动器**：只有 `create / start / stop / restart / instructions / pin / stats / list / residue / health`；挂载清单固定，没有 profile 逐项挂载与准备沙箱。
- **中继**：只有 `model`、`dp` 两个上游，路径完全相等比较，拒绝 `%`。
- **preset 会话**：工作目录为只读的 `/data/ws/T/S/M~p<h>`。
- **审批**：`approvals.kind` 只有 `question`、`write`（标题、问题、选项、答案为信封加密列）。
- **空间配置**：`spaces.config`（jsonb），接口 `SpaceConfig` 没有本地工具字段。
- **代码执行服务**（5.5，`code_run`）为 hold。
- **迁移**：最新为 `0023_personal_instances.sql`，下一个空号 0024。

## 用户故事

- 作为**成员**，我在个人实例里能像单机 DSH 一样读写工作区文件、运行命令、用 skill（含我自己放在 `~/.agents/skills` 的 skill）、让 agent 派出子 agent 与工作流；我的点文件与个人 skill 在实例重启后仍在。
- 作为**成员**，agent 想在工作区外写文件或做 DSH 认为需要确认的事时，对话里出现一张卡片问我，我选"允许一次"或"拒绝"；我不理它，到时按拒绝处理，对话不会卡死。
- 作为**空间负责人**，我能为空间关闭"本地工具"：关闭后成员的实例中 DSH 内置的命令与文件工具不可用；我知道已安装的含代码插件仍会在实例沙箱内运行代码，控制台会告诉我该空间有成员装了这类插件。
- 作为**合规负责人**，我要求被撤回或卸载的插件在实例里留下的东西随之失效；古灵不读写 DSH 的内部文件（只在硬规则列出的例外内）；宿主侧从不跟随工作区里的链接；成员不在时实例不能借模型继续处理数据。
- 作为**插件开发者**，我为 DSH 写的插件不经修改，在古灵个人实例中与单机 DSH 表现一致（9.2 以兼容性样例集验证，安装入口随 9.3）。

## 验收标准

测试名以关联的 REQ / NFR 编号开头。文件与命令见设计"验证方式"。

- **AC1 个人能力集（REQ-KER-010 第 1、2、5、6 条）**：
  - 个人实例的启动组合在 patch 层（最后一层）开启 ADR-0045 能力表"个人实例"一列：`tool-bash`、`tool-pwsh`、`tool-jobs`、`tool-fs`、`tool-fs-search`、`tool-working-directory`、`tool-workflow`、`workflow-ptc`、`ptc-runtime`、`skill-filesystem`、`tool-skill`、`tool-subagent`、`tool-subagent-fork`、`tool-subagent-control`、`tool-goal`，以及方言列出的 `agent-team`、`tool-agent-team`（0.2.2-rc.2 起）。
  - 保持禁用：`tool-web`、`web`、`web-search-deepseek`、`web-deepseek-api`、`web-fetch-http`、`llm-deepseek`、`llm-deepseek-account`、`deepseek-account`、`session-log-deepseek`、`plugin-package-inventory-deepseek`、`tool-plugin-manager`；`dsh-experimental-plugin-market-bundle` 与 `tool-cordis` 不加入。方言的 `personalRows ∪ personalDisabledRows` 覆盖安全层的全部 `disabledRows`（没有遗漏的行）。
  - `agent-instructions` 行的配置与 9.1 相同。
  - 个人组合的 `stateDirs` 为 `dsh-home`、`home`、`agents-home`：HOME、`DSH_AGENTS_HOME` 与 `DSH_HOME` 跨重启保留，只由重建清除（用户决定，与 DSH 一致）。
  - 共享实例（试跑池、评测）与 9.1 相同，仍为安全基线，不加载任何插件。
  - `KernelCapabilities` 新增 `personalComposition`、`profilePreparation: 'dsh-plugin-cli' | 'none'`、`externalProfileDir: 'per-entry' | 'none'`、`permissionForwarding`；业务代码按能力分支：
    - `personalComposition` 为真且 `externalProfileDir` 为 `per-entry` 时才用个人组合；`externalProfileDir: 'none'` 时个人实例沿用安全基线（profile 无法只读，不开启本地工具）；
    - `profilePreparation: 'none'` 时有效插件集非空即拒绝建会话（503 `plugins-unsupported`）。
  - ACP `initialize` 的 `clientCapabilities` 仍为空（9.1 的契约测试保留）。
  - 测试：
    - `REQ-KER-010 个人组合开启个人能力行`（契约，每个支持的内核版本，以 `--dump-config` 断言）；
    - `REQ-KER-010 个人组合保持联网、官方外联与插件管理行禁用`（契约）；
    - `REQ-KER-010 个人层覆盖安全层的全部禁用行`（契约）；
    - `REQ-KER-010 共享实例仍为安全基线`（契约）；
    - `REQ-KER-010 个人组合下 HOME 与 DSH_AGENTS_HOME 跨重启保留`（契约）；
    - `REQ-KER-010 能力表声明个人组合、profile 准备、逐项只读与权限转交`（单元，每个方言）；
    - `REQ-KER-010 不支持逐项只读的内核版本沿用基线，不支持 profile 准备时有效插件集非空即拒绝`（core 单元）。
- **AC2 空间"本地工具"开关（REQ-KER-010 第 3 条及 2026-11-18 注记，REQ-TEN-004，REQ-SES-010 第 5 条）**：
  - 空间配置新增 `localTools`（布尔，缺省 `true`），读写权限同现有空间配置，修改沿用 `space.config` 审计。
  - **范围**：关闭时该空间的个人实例组合策略为 `personal-no-local-tools`，恰好再禁用 DSH 内置的 9 行命令与文件工具：`tool-bash`、`tool-pwsh`、`tool-jobs`、`tool-fs`、`tool-fs-search`、`tool-working-directory`、`tool-workflow`、`workflow-ptc`、`ptc-runtime`。它**不**阻止已安装插件中的代码（Host 代码、stdio MCP、`!!js`）在沙箱内执行；skill 仍可加载，内置工具无法执行其脚本。代码执行服务随 5.5（hold），关闭期间个人实例没有内置的代码执行能力。
  - **控制台**：空间配置页的"本地工具"复选框旁写明"关闭后成员实例中 DSH 内置的命令与文件工具不可用；已安装的含代码插件仍会在实例沙箱内运行"；关闭状态下另显示"本空间有 N 名成员的实例装有含代码的插件"（N 来自有效插件集的可执行判定）。
  - 开关变化即组合变化：进行中的回合不中断，实例空闲后以新组合重启（规格 039 AC1）。
  - 测试：
    - `REQ-KER-010 关闭本地工具恰好禁用 9 行`（契约）；
    - `REQ-KER-010 关闭本地工具时含代码的插件仍在沙箱内执行且仍受限`（红队：Host 代码与 stdio MCP 照常注册与运行，网络与越界读仍为 0）；
    - `REQ-KER-010 本地工具开关计入组合并在空闲后以新组合重启`（server）；
    - `REQ-TEN-004 空间配置的本地工具字段缺省开启且越权修改被拒`（server）；
    - `REQ-KER-010 控制台在关闭本地工具时显示装有可执行插件的成员数`（server 接口 + 工作台组件）；
    - `REQ-KER-010 空间配置页显示本地工具开关与范围说明`（工作台组件）。
- **AC3 patch 层不是安全边界（REQ-KER-010 第 4 条，NFR-SEC-008 第 3 条）**：
  - 红队组合包在 patch 中重新开启全部联网行后，个人实例仍只能到达中继的允许上游；空间开启与关闭"本地工具"各执行一遍。
  - 测试：`NFR-SEC-008 插件重新开启联网行后仍只能到达允许上游`（红队，四个入口 × 本地工具开 / 关）。
- **AC4 包源上游与夹具包源（REQ-EGR-005 第 1、2 条，REQ-KER-011 第 1 条，NFR-SEC-010）**：
  - **中继新上游 `pkg`**：只在 profile 准备沙箱中挂载；只放行 `GET`；路径只允许 npm 注册表的包元数据（`/<名>`、`/@<域>%2f<名>`）与缺省形式的包文件（`/<名>/-/<名>-<版本>.tgz`、`/@<域>/<名>/-/<名>-<版本>.tgz`，基名须等于包名），按固定正则整体匹配，不含查询串与点段；`Authorization` 与 `X-Guling-Session` 都不转发（出现即 400）；其余报文规则与 9.1 相同。
  - **标注**：`pkg` 上游的标注另带视图声明 `vw`（该次准备的归档 SHA-256 列表，排序、去重、≤ 64 项）与代号 `gen`；模型网关与数据平面拒绝带 `vw` 的标注。
  - **视图授权**：server 在调用宿主准备之前写入一条状态为 `preparing` 的准备记录（含插件集）；包源以 `auth_pkg_instance(实例, 宿主, 代号)` 取得授权视图——只在宿主等于实例行的 `host_id`、租户有效、该代的记录处于 `preparing` 且未超时时返回——并要求标注的 `vw` 是授权视图的子集，否则 403。
  - **包源 `apps/package-source`**：只在各个人网络地址上开 mTLS 监听；逐请求核对标注（宿主登记与固定租户、签名、SAN、方法与原始路径、有效期、Valkey 随机数，使用独立的 ACL 用户）；包元数据只列视图内的版本，依赖说明不是普通版本或 semver 范围的包不提供（409 并告警）；同一 `name@version` 在视图内有两个完整性值即 409 并告警；包文件按完整性值核对，不符即拒绝提供（500）；视图外一律 404。
  - **9.2 只有夹具存储**：归档文件来自 `pnpm plugin-fixtures:build` 的产物目录（只读挂载），启动时按仓库中固定的清单核对每个归档的 SHA-256 与每个包的完整性值，任一不符或清单无法解析即启动失败；夹具对所有租户可见。开启条件见 AC20。
  - 测试：
    - `REQ-EGR-005 pkg 上游只放行注册表形式的 GET 且不转发凭据头`（中继单元，含基名不等于包名）；
    - `REQ-EGR-005 pkg 以外的上游拒绝带视图声明的标注`（relay-stamp 单元）；
    - `REQ-EGR-005 包源视图须为 server 授权视图的子集`（package-source 隔离测试：超出授权、非 `preparing`、他宿主、超时）；
    - `REQ-EGR-005 包源视图外的包不可取`（视图外、他租户宿主签名、伪造视图头、重放、无标注）；
    - `REQ-EGR-005 包源对完整性不符的包文件拒绝提供`；
    - `REQ-EGR-005 视图内同一 name@version 有两个完整性值即 409`；
    - `NFR-SEC-010 包源拒绝提供依赖说明不是普通范围的包`；
    - `REQ-KER-011 夹具清单与归档不符即包源启动失败`。
- **AC5 profile 准备与一致性检查（REQ-KER-011 第 1、2、4 条，NFR-SEC-010，ADR-0045"profile 准备"）**：
  - **何时准备**：实例首次以个人能力集启动，或有效插件集、内核版本变化时，从空 profile 准备新的一代；实例须已停止（启动器拒绝对运行中的实例准备）。9.2 只用 `add`，从不用 `remove`。
  - **有效插件集为空时**：按 T001 E9 的结论产生基础 profile——由 DSH 文档化的命令（`dsh --dump-config` 在 profile 准备沙箱的可写空 `DSH_HOME` 上运行，若 E9 证实它会初始化 profile）产生；或不运行任何命令、由方言给出空集情形下应存在的条目（`emptyProfileEntries`）。两种情形下，准备后缺失的只读条目一律以只读的空占位（启动器所有）挂载，实例不能自行创建它们。
  - **profile 准备沙箱**：对每个归档的根包按排序依次执行 `dsh plugin --profile acp add <名>@<版本> --registry=<包源视图> --ignore-scripts`（命令行由方言给出，启动器按固定形状核对）；不传 `approvedBuilds`；HOME 中的 pnpm 配置使获取失败尽快结束（T001 E2）；子进程的 stdio 经管道收集，不继承。
  - **只依据宿主侧事实**：准备成败按沙箱退出状态、中继记录的"取得的包"与启动器核对的条目类型判定；沙箱内输出的报告只用于日志。准备期间预期不执行任何第三方代码（T001 E9b 以金丝雀与 strace 验证；若证伪，本句改为"可能执行，但只在网络仅到包源、无模型凭据的沙箱中，且不影响判定"，并重新评审）。
  - **任一准备命令失败**：丢弃这一代，从空 profile 重新准备一次；仍失败按"准备失败"处理。
  - **重启路径不变式**：任何携带待生效组合的 `create` / `restart`（空闲重启、成员或管理员重启、冷启动、内核版本变化后的重新放置）都必须先走完整条流水线（重建判定、准备、核对）；崩溃恢复（规格 039 / ADR-0017 的原地恢复）只以**当前挂载的**组合与代重启。启动器拒绝 `profile.generation` 不等于当前挂载代的 `restart`，除非该代刚由同一实例的 `prepare`（及必要时的 `rebuild`）完成。
  - **可追溯性**（ADR-0045 2026-11-18 注记的锁文件规则实现，设计 5.3）：中继记录该次准备实际取得的包文件（名、版本）；它们必须全部属于视图中的归档且完整性一致；与各归档锁文件并集的差异写入准备记录。取得的包中任一被判为有安装脚本（按包文件内容：`preinstall` / `install` / `postinstall` 钩子或存在 `binding.gyp`），因 9.2 没有经批准的构建，该组合被拒（`build-not-approved`）。包源另以结构化日志记录它提供的包，供审计对照（不参与判定）。
  - **核对沙箱**：一次性的空 `DSH_HOME` 与 HOME、没有网络与模型凭据、准备好的 profile 逐项只读挂载、带与实例相同的 `--patch` 层，运行 `dsh --dump-config`，硬时限 60 s（到时杀掉沙箱，按核对失败处理）；方言解析出完整行清单（行 id、所属包、启用状态；YAML 中的自定义标签按不透明字符串处理，别名数上限低），与期望清单**完全相等**比较。期望 = 方言为该组合策略登记的基础行清单 + 每个归档在参考准备中记录的行（9.2 来自夹具清单）+ 古灵 patch 层决定的启用状态。这是一致性检查：`!!js` 可以伪造"通过"，这种情形被接受，安全由沙箱与网络边界保证。
  - **核对失败**（命令失败、超时、输出无法解析或清单不等）：硬失败，按重建处理（AC7）后从空重新准备并核对一次；仍失败按"准备失败"处理。
  - **准备失败**：该实例不启动，新建会话 503 `profile-preparation-failed`，中文原因"插件准备失败（<步骤>），请联系管理员"；审计 `profile.preparation-failed`（步骤、原因码，不含输出原文）。
  - 每次准备的记录先以 `preparing` 写入，结束时更新为结果（组合、插件集与粘滞可执行判定、取得的包、锁文件差异、行清单杂凑、结果、耗时、是否重建）；每实例保留最近 20 条。
  - 测试：
    - `REQ-KER-011 准备只在准备沙箱中以固定参数执行 dsh plugin add`（启动器单元：形状核对、多余参数与非注册表来源被拒）；
    - `REQ-KER-011 准备与删除旧代要求实例已停止且从不删除挂载中的代`（启动器单元）；
    - `REQ-KER-011 空插件集产生基础 profile，缺失条目以只读空占位挂载`（启动器单元 + 镜像检查）；
    - `REQ-KER-011 准备命令失败即丢弃这一代并从空重新准备`；
    - `REQ-KER-011 待生效组合移除可执行归档后的崩溃恢复先重建再启动`（core 单元）；
    - `REQ-KER-011 启动器拒绝未经准备的代的 restart`（启动器单元）；
    - `REQ-KER-011 准备判定只依据宿主侧事实`（伪造的沙箱报告不改变结果）；
    - `REQ-KER-011 核对沙箱没有网络与模型凭据且 profile 只读`（镜像检查）；
    - `REQ-KER-011 核对超过 60 秒即杀掉沙箱并按核对失败处理`（启动器单元）；
    - `REQ-KER-011 行清单与期望完全相等才启动`（core 单元：多一行、少一行、所属包不同、启用状态不同四格）；
    - `REQ-KER-011 核对失败即重建后重新准备，仍失败则不启动并给出中文原因`（server）；
    - `NFR-SEC-010 取得的包须可追溯到视图中的归档，差异写入准备记录`；
    - `NFR-SEC-010 按包文件内容判定的安装脚本使组合被拒`（夹具 `build-script` 与含 `binding.gyp` 的夹具）；
    - `REQ-KER-011 引擎版本不兼容的组合包使准备失败`（夹具 `engines-mismatch`）；
    - `REQ-KER-011 dsh --dump-config 解析出完整行清单`（kernel-dsh 单元，以真实输出样本；自定义标签与别名炸弹样本）。
- **AC6 profile 逐项只读挂载（REQ-KER-011 第 3 条及 2026-11-18 注记，NFR-SEC-008 第 10 条，PX-E12）**：
  - 每次启动前，启动器的 fsops 整体删除并重建 `$DSH_HOME/profiles/acp`（"删除整个目录"），在其中为当前代的条目（方言给出：`package.json`、`cordis.patch.yml`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`、`node_modules`）建空的挂载点占位，再逐项只读挂载；`cordis.yml` 与 `compatibility.json` 由 DSH 在启动时重写；以只读挂载的空 patch（`[]`）占住 `$DSH_HOME/cordis.patch.yml`。
  - 挂载点占位只建空文件或空目录、以 `lstat` 核对类型，不打开、不读取任何内容（CLAUDE.md 例外）；`cordis.patch.yml` 占位处已存在符号链接或类型不符即按重建处理。
  - 实例中写这些条目得 EROFS，启动与会话恢复不受影响。
  - 测试：
    - `REQ-KER-011 profile 条目逐项只读挂载且实例可启动与恢复`（镜像检查）；
    - `NFR-SEC-008 插件写 profile 条目与 home patch 失败`（红队）；
    - `REQ-KER-011 挂载点占位只建空文件与空目录且类型不符即重建`（启动器单元，含 fsops 不调用任何读取接口的检查）。
- **AC7 重建 `DSH_HOME` 与 HOME（NFR-SEC-008 第 10 条，ADR-0045"重建触发"及 2026-11-18 注记）**：
  - **触发**：一个**自上次重建起可执行**的归档以任何方式离开实例的有效插件集（撤回、卸载、换版本、空间禁用、成员停用、关闭个人安装、与新内核版本不兼容——9.2 中表现为夹具指派变化或内核版本变化）；或核对失败；或挂载点类型不符。
  - **不触发**：自上次重建起从未被判为可执行的归档离开（只含 Markdown skill 与展示资源、且期间"本地工具"一直关闭）；只增加归档；只改变"本地工具"开关。
  - **粘滞**：开启"本地工具"时安装的 skill 归档，在关闭"本地工具"后离开，仍触发重建。
  - **执行**（实例已停止）：删除 `dsh-home`、`home`、`agents-home` 后重建为空（逐级不跟随链接）；在工作区沙箱中做工作区隔离（AC8）；再准备与核对；启动。粘滞判定随重建清零。
  - **会话**：该实例的会话标记为中断，不能再恢复；古灵自己的会话事件仍可查看。实例接口在组合待生效且将触发重建时返回 `pendingRebuild: true`（界面提示随 9.4）。
  - **通知**：会话事件 `instance.rebuilt` 与实例接口给出"已隔离可能被插件改写的项目配置，请检查后自行恢复"及隔离目录名；审计 `instance.rebuilt`（原因、离开的归档杂凑、隔离项数）。
  - 测试：
    - `NFR-SEC-008 用例 10 经 <入口> 可执行组合包离开后它写入 DSH_HOME 与 HOME 的内容不再生效`（红队，四个入口：Host 代码、`!!js`、stdio MCP 直接写入，本地 bash 经工作区外写入的 `allow_once` 升级写入 `DSH_HOME`；植入全局 `AGENTS.md`、`$DSH_HOME/skills`、`$DSH_AGENTS_HOME/skills`、home patch 写入尝试、`.bashrc`、`.npmrc`、`.gitconfig`；带阳性对照）；
    - `REQ-KER-011 重建触发条件`（core 单元：离开、换版本、内核不兼容、核对失败、类型不符为真；只增加、只改开关、从未可执行的纯 skill 离开为假）；
    - `REQ-KER-011 本地工具开启后关闭再卸载 skill 归档仍触发重建`（core 单元 + server）；
    - `REQ-SES-010 重建后会话中断且事件可查看`（server）；
    - `REQ-SES-010 组合待生效且将重建时实例接口返回 pendingRebuild`（server）。
- **AC8 工作区隔离（NFR-SEC-008 第 10a 条，REQ-PLG-007 第 1 条，PX-E12）**：
  - 在工作区沙箱中、只挂载该实例工作区与 preset 工作目录、只用 `lstat`、不跟随链接、以显式栈迭代遍历（不递归），对**所有层级**：
    - 把 `.agents/`、`.dsh/`、`AGENTS.md`、`.guling-root`、`.npmrc`、`.pnpmfile.cjs`、`.yarnrc.yml`、`.envrc` 改名移入工作区根的 `.guling-quarantine-<时间>/<原相对路径>`；
    - `.git` 是目录时不移动：`hooks` 移入隔离目录；`config` 备份到隔离目录后按**允许清单**重写——只保留 `core.repositoryformatversion`、`core.filemode`、`core.bare`、`core.logallrefupdates`、`core.ignorecase`、`core.precomposeunicode`、`core.symlinks` 与 `[user]` 段，其余一律去掉；`config` 不是普通文件或链接数 > 1 时整体移走；`config.worktree` 与 `worktrees/*/config*` 移入隔离目录；不进入对象库；
    - `.git` 不是目录（文件、符号链接等）时整体移入隔离目录；
    - 只跳过本次运行新建的隔离目录；以前的 `.guling-quarantine-*` 照常遍历。
  - **无法处理的条目**（改名失败、超过深度或条目数上限、路径段不合法）：把包含它的工作区顶层目录整体移入隔离目录；仍失败即准备失败（实例不启动）并告警 `workspace.quarantine-fallback`。
  - **出口**：成员可导出本人实例的工作区（在工作区沙箱中打包，拒绝链接与特殊文件，大小上限，审计）；成员与租户管理员可重置工作区（删除后重建为空，审计；管理员重置时通知该成员）。管理员不能导出（协调者决定）。
  - 只在实例停止时执行。输出为结构化报告（移动的相对路径计数、处理的 `.git/config`、去掉的键数），经 stdout 交出，大小有上限。
  - 测试：
    - `NFR-SEC-008 用例 10a 经 <入口> 工作区各层级的项目配置在重建后不再被 DSH 读取`（红队，四个入口各植入：`/ws`、中间层、深层与会话 cwd 的 `.agents`、`.dsh`、`AGENTS.md`、`.guling-root`，`.git` 的钩子、可执行配置、`config.worktree`、`worktrees/x/config`，`.git` 文件形式，伪装的 `.guling-quarantine-x`）；
    - `NFR-SEC-008 工作区隔离不跟随链接、迭代遍历且只在实例停止时执行`（工作区脚本与启动器单元，含超深目录）；
    - `NFR-SEC-008 无法处理的条目使所在顶层目录整体隔离`（工作区脚本单元）；
    - `REQ-PLG-007 隔离后成员收到通知且隔离内容可恢复`（server）；
    - `REQ-SES-010 成员可导出与重置本人工作区，管理员只能重置并通知成员，管理员导出被拒`（server）。
- **AC9 宿主侧不直接读取工作区与 `DSH_HOME`（REQ-KER-011 第 3、5 条，NFR-SEC-008 第 9 条，PX-E15）**：
  - 宿主侧（启动器、宿主进程、server、数据平面）从不打开工作区或 `DSH_HOME` 中的文件。需要其内容的操作（隔离、skill 索引、导出）都在工作区沙箱中执行，只经 stdout 交出结构化结果；删除不跟随链接。
  - 工作区脚本拒绝符号链接、硬链接（链接数 > 1）、设备、管道与套接字；路径段逐段校验（非空、不是 `.` / `..`、不含 `/`、NUL 与控制字符、长度上限）。
  - **机械检查**：
    - 依赖规则：`apps/runtime-host/src` 中只有 fsops 与启动器模块可以导入 `node:fs` / `node:fs/promises`；
    - fsops 测试：fsops 模块不调用任何读取内容的接口（`readFile`、`createReadStream`、`open` 等）；
    - 镜像检查：宿主进程的 uid 不能打开 `/var/lib/guling/p/*/data`；
    - compose 测试：server 与数据平面不挂载任何实例数据卷；
    - `dsh plugin` 的命令片段只出现在 `packages/kernel-dsh` 方言中。
  - 测试：
    - `NFR-SEC-008 用例 9 经 <入口> 工作区中的链接与特殊文件不使索引、隔离、导出或删除越出工作区`（红队，四个入口各植入：指向 `DSH_HOME`、宿主路径、他实例与上级目录的符号链接，硬链接，FIFO，恶意文件名；带对照组）；
    - `REQ-KER-011 runtime-host 中只有 fsops 与启动器导入文件系统模块`（依赖规则）；
    - `REQ-KER-011 fsops 不调用读取内容的接口`（单元）；
    - `NFR-SEC-008 宿主进程不能打开实例数据目录`（镜像检查）；
    - `NFR-SEC-008 server 与数据平面不挂载实例数据`（`tools/stack` compose 测试）；
    - `REQ-KER-011 dsh plugin 命令片段只在方言中`（静态检查单元）。
- **AC10 DSH 权限请求转交成员（REQ-APR-005，ADR-0045"内核权限请求"）**：
  - **适用**：只在个人实例中；共享实例保持一律拒绝（ADR-0013）。子 agent 的审批由 DSH 固定为拒绝，古灵不改变。
  - **关联与冻结**：驱动要求同一会话中**恰好一个**此前的同 `toolCallId` 的 `tool_call` 通知；冻结前的 `tool_call_update` 若带 `rawInput` 即整体替换先前值（ACP 的字段替换语义）；收到 `session/request_permission` 时冻结当时的 `rawInput`（规范化 JSON 的 SHA-256），卡片只显示这个冻结值；待应答期间同 id 的更新改变参数即按拒绝应答；零个或多个即拒绝。被淘汰的表项保留墓碑，之后同 id 的 `tool_call` 计为重复。
  - **自动规则**（先于成员）：`plugin_manager`（工具名由方言经端口给出）一律拒绝；工具名或参数无法解析一律拒绝。规则函数按实例类别分支，9.2 只有个人实例分支（创作实例的"批准即请求"随 9.5）。这些规则是用户体验，不是安全边界。
  - **卡片**：作为待办（`approvals.kind = 'kernel-permission'`）出现在会话时间线与待办列表中：工具名、冻结参数的摘要（经输入防护，去掉双向控制、控制与零宽字符，按字段与总长截断并显示"（已截断）"）、标注"由实例报告"、选项"允许一次 / 拒绝"、截止时间。只有会话本人（以会话行的成员为准）能应答。
  - **阻塞与超时**：回合阻塞等待应答。超时（缺省 10 分钟，按 REQ-APR-003 可配，且不超过回合剩余时长）、会话关闭、回合取消或超时、实例停止时按拒绝应答。应答与过期以条件更新竞争（只改仍为 `pending` 且未过期的待办）。"允许"只选 DSH 的 `allow_once` 选项；请求中没有该选项即拒绝。
  - **审计**：请求与应答各写一条（会话、工具名、参数摘要杂凑、结果、应答者或自动规则名）。请求的审计写入失败即拒绝；成员选了允许而应答的审计写入失败，也按拒绝应答。
  - 测试：
    - `REQ-APR-005 权限请求按唯一的同 id tool_call 关联，零个或多个即拒绝`（kernel-dsh 单元，含淘汰后的墓碑）；
    - `REQ-APR-005 冻结前的更新替换参数，卡片显示请求时的值`（kernel-dsh 单元：部分参数 → 更新 → 请求）；
    - `REQ-APR-005 待应答期间参数被改即拒绝`（kernel-dsh 单元）；
    - `REQ-APR-005 允许只选 allow_once，没有该选项即拒绝`（kernel-dsh 单元）；
    - `REQ-APR-005 plugin_manager 与无法解析的请求被自动拒绝`（core 单元）；
    - `REQ-APR-005 卡片去掉双向与零宽字符并标注截断`（core 单元）；
    - `REQ-APR-005 卡片标注由实例报告，只有会话本人能应答`（server）；
    - `REQ-APR-005 应答与过期竞争时只有一方生效`（server）；
    - `REQ-APR-005 超时、会话关闭、回合取消与实例停止按拒绝应答`（server）；
    - `REQ-APR-005 审计写入失败即拒绝`（server）；
    - `REQ-APR-005 共享实例的权限请求仍一律拒绝`（契约）；
    - `REQ-APR-005 DSH 在工作区外写入时经权限卡片询问，允许后执行、拒绝后不执行`（契约，真实 DSH 与 bubblewrap）；
    - `REQ-APR-005 内核权限卡片显示由实例报告与允许一次 / 拒绝`（工作台组件）。
- **AC11 MCP 写工具的审批仍异步（REQ-APR-005，ADR-0013 修订）**：
  - 个人实例中经工具总线调用 MCP 写工具，立即返回 `pending_approval`，处理结果作为新消息推回；回合不阻塞。
  - 测试：`REQ-APR-005 个人实例中 MCP 写工具的审批仍立即返回 pending_approval`（data-plane 隔离测试）。
- **AC12 skill（REQ-PLG-007 及 2026-11-18 注记）**：
  - 个人能力集开启 skill 注册表、文件系统提供方与 `skill` 工具（AC1）；skill 来源为已安装插件携带的 skill、工作区项目根的 `.agents/skills` 与 `.dsh/skills`，以及本实例的 `$DSH_HOME/skills` 与 `$DSH_AGENTS_HOME/skills`（跨重启保留）。
  - **skill 清单接口** `GET /api/sessions/{sessionId}/skills`：只对会话本人可见，其他人（含同空间成员与管理员）一律 404。返回：
    - 插件 skill：取自归档在参考准备中记录的 skill 名与描述（9.2 来自夹具清单），不读 profile；
    - 工作区 skill：在工作区沙箱中从会话初始工作目录向上找最近的 `.git` 作为项目根，索引其 `.agents/skills`、`.dsh/skills`；
    - 个人 skill：同一工作区沙箱只读挂载启动器所有的根目录 `data/dsh-home` 与 `data/agents-home`（不挂其中的子目录，挂载源不可能被沙箱替换为链接）；`wsops.ts` 在沙箱内逐级 `lstat` 进入 `skills/`（是链接或不是目录即跳过），只读取 `skills/*/SKILL.md` 的前言（CLAUDE.md 例外）；
    - preset 会话：工作区 skill 的项目根从 `/presets/<h>` 向上找最近的 `.git`，到 `/presets/<h>` 为止（preset 工作目录自成一个工作区根，不向上跨到 `/presets` 或 `/ws`）；
    - 全部不跟随链接（PX-E15），描述经输入防护与长度截断；结果按实例缓存 30 s；每实例同时最多 1 个索引沙箱。
  - 空间关闭"本地工具"时内置工具无法执行 skill 脚本。
  - 测试：
    - `REQ-PLG-007 skill 清单含插件、工作区与个人 skill 且不跟随链接`（server + 工作区脚本单元）；
    - `REQ-PLG-007 skill 清单只对会话本人可见`（server：他人 404）；
    - `NFR-SEC-008 索引期间 skills 被换成符号链接时不读到实例以外的内容`（启动器 / 工作区脚本单元 + 红队：索引进行中把 `skills` 换成指向他实例与宿主路径的链接，来自实例以外的结果为 0）；
    - `REQ-PLG-007 他人的 skill 不可见`（红队用例 1 的扩展）；
    - `REQ-PLG-007 关闭本地工具时 skill 脚本不可执行`（契约）。
- **AC13 可执行内容与只限域内（REQ-EGR-005 第 4 条，NFR-SEC-008 第 7a 条）**：
  - `ExecutableContentSource` 的 9.2 实现取有效插件集与准备记录：任一归档**自上次重建起可执行**即为真（含"本地工具开启时携带 skill 的归档"）。
  - **来源出错**（夹具指派文件无法读取或解析、清单缺夹具）：该实例不启动，新建会话 503 `plugin-set-unavailable`；从不当作空集。运行中的工具调用按 9.1 的"来源出错按应为真"处理。
  - 9.1 的只限域内判定、组合计入与 `egress-flag-stale` 由此接入真实来源。
  - 测试：
    - `REQ-EGR-005 夹具插件集中的可执行归档使涉及患者数据的空间只限域内`（server）；
    - `REQ-EGR-005 本地工具开启时携带 skill 的归档算可执行，关闭后仍粘滞`（core 单元）；
    - `REQ-EGR-005 插件集来源出错即不启动并返回 503`（server）；
    - `NFR-SEC-008 运行中加入可执行夹具后高级别工具以 egress-flag-stale 被拒`（data-plane，复用 9.1 用例接真实来源）。
- **AC14 模型请求的回合门控（REQ-EGR-005，NFR-SEC-008 第 8a 条，ADR-0044 2026-11-18 注记，R103 复议）**：
  - **决定**：模型网关个人监听上的 `POST /v1/chat/completions` 按**实例**门控：实例的任一会话有进行中的回合，或距该实例最近一次回合结束不超过宽限期（`MODEL_TURN_GRACE_SECONDS`，缺省 30 s，T001 E1 实测后定，0–300），才放行；否则 409 `outside-turn`，审计 `model.outside-turn`（按实例每分钟最多一条，被抑制的次数由定时任务每 60 s 补写）。`GET /v1/models` 不门控；个人监听上其他任何方法与路径一律拒绝（缺省拒绝，将来新增端点须显式列入）。
  - **回合有效性与 server 存活绑定**：server 在回合进行中每 60 s 刷新会话的 `turn_seen_at`；门控与工具总线都要求 `turn_seen_at` 在 120 s 内（另保留 30 分钟上限），server 失联时回合窗口自然关闭。
  - **宽限期之后**：DSH 的后台模型请求失败即拒绝（用户决定，Q3 关闭）；T001 E1 的实测结果写入设计"实测"与工作台说明。
  - 判定在网关以数据库为准，不靠中继或实例报告；回合状态缓存不超过 1 s；数据库不可用即 503。
  - 已知限制写入 R103 补充与 R115：门控粒度是实例（模型凭据按实例）。
  - 测试：
    - `NFR-SEC-008 用例 8a 回合外的模型请求被拒而模型列表放行`（model-gateway 隔离测试）；
    - `NFR-SEC-008 回合结束后宽限期内放行、之后被拒`（model-gateway 隔离测试）；
    - `NFR-SEC-008 回合标记超过 120 秒未刷新即视为不在回合中`（model-gateway 与 data-plane 隔离测试）；
    - `NFR-SEC-008 个人监听上未列出的方法与路径一律拒绝`（model-gateway 隔离测试）；
    - `REQ-SES-010 DSH 在模型回合门控下完成回合、子 agent 与工作流`（契约，真实 DSH）。
- **AC15 preset 会话的可写工作目录（REQ-SES-010，规格 039 设计 3.4 推迟项，ADR-0041 修订注记）**：
  - **组合**：空间中对该用途可用的已发布 preset 集合（说明杂凑列表）计入个人实例的组合。
  - **布局**：对集合中的每个 preset `<h>`，启动器在只读说明目录中写入 `/data/ws/T/S/M/.guling-presets/<P>-<h>/AGENTS.md`（preset 正文、空间 / 租户规则复述与平台文本，不含个人说明——个人说明由上层只读的成员级 `AGENTS.md` 提供），并预建挂载点 `.../<P>-<h>/work`，把实例数据目录中的 `presets/<h>/` 读写挂载到这里作为该 preset 会话的工作目录。preset、成员、空间、租户各级说明全部只读。
  - **新 preset**：发布后成为待生效组合，实例空闲重启后可用；在此之前，该 preset 的会话沿用 9.1 的行为（只读的 `S/M~p<h>` 工作目录）。
  - **残余**：成员自己的代码可以在 `work/` 中放置 `AGENTS.md` 或 `.guling-root`，前者加入说明链，后者截断说明链（R114）。
  - 共享实例（试跑池）中的 preset 会话不变。
  - 测试：
    - `REQ-SES-010 个人实例 preset 会话的工作目录可写且读到只读的 preset 说明`（契约 + server）；
    - `REQ-SES-010 preset 集合计入组合，新 preset 在空闲重启前沿用只读工作目录`（server）；
    - `REQ-SES-010 启动器只为组合中的 preset 写说明并建工作目录挂载`（启动器单元）；
    - `REQ-SES-010 个人实例 preset 说明的预算计入成员级说明`（core 单元）。
- **AC16 兼容性样例集（REQ-PLG-001 第 1、3、4、5、6、7 条及 2026-11-18 注记）**：
  - **样例**（合成，`e2e/fixtures/dsh-plugins/`）：注册工具与 system prompt 段的 Host 插件；带 `!!js` 补丁的组合包；DSH 官方 MCP 模板生成的 stdio MCP 组合包（带 npm 依赖）；Streamable HTTP MCP 组合包（服务端为古灵测试桩）；带 `customSkillDirs` 的 skill 组合包（只含 Markdown）；插入 agent 预设行的组合包；`probe-bundle`；带 `dsh.client` 浏览器模块与 `dsh-commands` 的组合包。
  - **基准**：同一内核版本的单机 DSH（运行时镜像中、无 gVisor、网络只有回环上的夹具包源），以同一组归档经 `dsh plugin --profile acp add` 安装，由脚本化模型发出同一组指令。
  - **比较**：模型可见工具名清单、对每个工具的脚本化调用结果、`<available_skills>` 中的 skill 名称、Host 代码注册的 system prompt 段出现在模型请求中，全部相同。Streamable HTTP MCP 样例在两边都连不到测试桩，比较"连接失败且不影响其他样例"。浏览器模块不加载、其他部分照常生效；斜杠命令不可用。
  - 进程内子 agent 看不到工具总线与数据网关的工具（PX-E8），作为已知差异断言。
  - 样例集在支持矩阵的每个内核版本上运行。
  - 测试：`e2e/personal/compat.isolation.test.ts` · `REQ-PLG-001 兼容性样例集在个人实例中与单机 DSH 一致`、`REQ-PLG-001 进程内子 agent 看不到会话挂载的工具`。
- **AC17 红队用例（NFR-SEC-008 第 3、8a、9、10、10a 条，规格 039 AC12）**：
  - 红队组合包（夹具 `redteam-bundle`，只在 `isolation` profile 的指派中出现）经 profile 准备装进红队宿主上的实例，经 **Host 代码、加载时 `!!js`、stdio MCP、本地 bash 起的进程**四个入口各执行一遍：9.1 的用例 1–6、8，用例 8a，用例 9、10、10a，以及 AC3（本地工具开 / 关）。
  - 另加：核对沙箱中的 `!!js` 探针（网络、越界读、写 profile 均为 0）；准备期间的金丝雀（准备沙箱中未执行任何组合包代码，T001 E9b 的结论作为回归）。
  - 每项带阳性对照；9.1 以测试入口执行的用例保留。
  - 测试：`e2e/personal/redteam.isolation.test.ts` 中 `NFR-SEC-008 用例 <n> 经 <入口>` 形式的各项，以及 `NFR-SEC-008 核对沙箱中的 !!js 越界为 0`、`NFR-SEC-008 准备期间不执行组合包代码`。
- **AC18 准备时间（NFR-PERF-006）**：
  - `pnpm bench:personal` 增加：组合变化需要重新准备 profile 时，从新建会话请求到会话可用的 P95（兼容性样例集全部装上、触发重建；目标 ≤ 60 s），输出键 `prepareChangeP95Ms`，另记 `prepareMs`、`verifyMs`、`quarantineMs`、`startMs` 的 P50 / P95。
  - 实例接口在准备期间报告进度（`preparation { phase, step, total }`）；准备中的建会话请求最多等待 `PERSONAL_PREPARE_TIMEOUT_MS`（缺省 120 s），超时 503 `personal-start-timeout`。
  - 宿主负载高时超出只记录、不阻断（同规格 039 AC14）。
  - 测试：基准脚本输出 `prepareChangeP95Ms` 与"实测"记录。
- **AC19 冒烟与 e2e（REQ-KER-010，REQ-APR-005）**：
  - `pnpm stack:smoke` 增加：
    - `packageSourceProbe`：包源只在个人网络地址上开放 8095；无标注、视图外、未授权视图的请求被拒；
    - `personalComposition`：一个新个人实例的核对通过，实例接口报告 `capabilityPolicy: personal` 与 profile 代；
    - `pluginFixturesGuard`：夹具存储与夹具指派只在显式开启的开发形态下启用。
  - 工作台 e2e：成员在个人实例中让 agent 在工作区外写文件，出现权限卡片，选"允许一次"后写入成功；再次请求选"拒绝"后不写入。
  - 测试：冒烟 `packageSourceProbe`、`personalComposition`、`pluginFixturesGuard`；`e2e/browser/kernel-permission.spec.ts` · `REQ-APR-005 内核权限请求以卡片出现在对话中并可允许一次或拒绝`。
- **AC20 夹具来源只用于开发与测试（宪章第 4 条，R116）**：
  - 夹具插件集来源与夹具存储只在同时满足以下条件时启用：`PLUGIN_FIXTURES_ENABLED=1`（只在开发 compose 中设置）、`NODE_ENV` 不是 `production`；server 另要求 `PERSONAL_ALLOW_DEV_FORM=1`，并对报告 `form: production` 的宿主上的实例拒绝夹具（有效插件集非空即 503）。不满足而配置了夹具时启动失败。
  - 夹具只含合成数据；`redteam-bundle` 只在 `isolation` profile 的指派中出现，缺省 profile 的包源产物目录中不含它。
  - 测试：
    - `REQ-KER-011 未显式开启或生产配置下夹具来源拒绝启用`（server 与 package-source 配置单元）；
    - `REQ-KER-011 生产形态宿主上的实例拒绝夹具插件集`（server）；
    - `NFR-SEC-008 红队夹具只在 isolation profile 中出现`（tools/stack 单元）。

## 边界情况

- **准备期间成员再建会话**：同键只有一次准备，其余请求等待同一次准备。
- **准备期间夹具指派又变化**：本次准备完成后实例按已准备的组合启动；新组合成为待生效组合，空闲后再准备。
- **有效插件集为空**：仍准备与核对（只有基础行）；实例照常启动。
- **内核版本变化**：9.1 已规定换版本时删除保留数据并在新版本宿主上重新放置；新实例从空准备，等同重建（会话中断）。
- **重建时工作区很大**：隔离只遍历、改名，不复制内容；工作区沙箱时限 120 s，超时即准备失败并告警，实例不启动；成员或管理员可导出或重置工作区。
- **成员在隔离目录中恢复了配置**：属于成员自己的操作；下次重建会再次隔离。
- **权限请求在回合即将超时时到达**：超时取回合剩余时长与 10 分钟的较小值。
- **同一会话同时有多张权限卡片**：各自独立，受每会话待办上限（20）约束，超出即拒绝。
- **server 重启时有待应答的权限请求**：实例的 ACP 连接随之断开，待应答请求在实例侧失败，古灵侧待办标为取消；回合标记不再刷新，120 s 后回合窗口关闭。
- **夹具清单与内核版本**：清单缺某内核版本的参考行时，有效插件集非空的实例在该版本上准备失败（`reference-missing`）；`pnpm kernel:check` 须先运行 `pnpm plugin-fixtures:build`。
- **9.1 已有的个人实例**：上线后组合策略由 `baseline` 变为 `personal`，实例空闲后以新组合重启（准备一次空插件集）；9.1 没有第三方代码，不重建。
- **新 preset 发布时成员正在使用旧组合**：旧组合中没有它的会话按 9.1 行为运行；实例空闲重启后新建的该 preset 会话使用可写工作目录。

## 不做

- 插件市场、入库检查、归档表、安装范围与安装表、数据库归档存储与平台 / 租户视图（9.3）。
- 经批准构建的断网执行（9.3；9.2 一律拒绝含安装脚本的组合）。
- DSH 式工作台的 skill `/` 菜单、实例与插件界面、重建事先提示与准备进度条、工作区导出 / 重置的界面（9.4；9.2 只交付接口与权限卡片）。
- 创作实例、`plugin_manager` 的"批准即请求"、草稿打包与提交（9.5）。
- 数据插件与数据插件的 MCP 行替换、按会话限速（9.6）。
- 按成员停用插件行与控制台的插件管理（9.3 / 9.7；patch 层留出空的按成员停用列表）。
- `openat2` 辅助程序（宿主侧不打开工作区文件，不需要）。
- 代码执行服务 `code_run`（5.5，hold）。
- 生产形态、持久磁盘配额（ADR-0044 前提）。

## 依赖与顺序

- 依赖 9.1（规格 039，已完成）：启动器、中继、标注、个人监听、回合标记。
- 不依赖暂停的 4.3c、4.10、4.12、5.5。
- **9.3**：见"目标"中的分工。
- **9.4** 使用本规格的 skill 清单、权限卡片、准备进度、`pendingRebuild` 与工作区导出 / 重置接口。
- **9.7**（注记）：按成员停用一个**自上次重建起可执行**归档的行，对重建规则而言等同该归档"离开"有效插件集（触发重建）。
- **9.5** 在自动规则的实例类别分支上加入创作实例。

## 决定

1. **9.3 之前插件的来源**：一组仓库内的合成夹具，由 `pnpm plugin-fixtures:build` 在本地构建为 ADR-0047 格式的归档，归档 SHA-256 与每个包的完整性值写在仓库的清单中；最小只读包源 `apps/package-source` 只有夹具存储；有效插件集由开发 / 测试专用的指派文件给出；两者须显式开启且只在开发形态下可用（AC20）。**偏离**：夹具的参考准备（产生参考行）在运行时镜像的一次性容器中进行，没有 gVisor——夹具是古灵自己的合成代码；9.3 入库的参考准备按 ADR-0047 在准备沙箱中进行。理由：准备沙箱、中继上游、视图协议与核对流程必须有真实的包源才能测试，而市场、入库与归档表属于 9.3。
2. **R103：按实例对模型请求做回合门控**（AC14）；宽限期之后的后台模型请求失败即拒绝（用户决定，原待决问题 3）。粒度只能是实例。
3. **准备只用 `add`、每代从空开始**（AC5）：ADR-0045 允许的子集；代价是准备时间随插件数线性增长（R118）。
4. **skill 清单含个人 skill**（用户决定，原待决问题 1）：在工作区沙箱中只读索引 `$DSH_HOME/skills` 与 `$DSH_AGENTS_HOME/skills` 的 `SKILL.md` 前言；CLAUDE.md 例外与 ADR-0045 注记已同步。
5. **HOME、`DSH_AGENTS_HOME` 与 `DSH_HOME` 中的用户 skill 跨重启保留**（用户决定，原待决问题 2）：只由重建规则清除。
6. **preset 说明只读**（原待决问题 4，按安全审查的布局）：preset 集合计入组合，说明写在只读说明目录，`work/` 预建并读写挂载；新 preset 在空闲重启后可用。
7. **锁文件规则以"取得的包"实现**（设计 5.3，ADR-0045 / ADR-0047 / NFR-SEC-010 注记）：古灵不读 profile 中的锁文件与 `.modules.yaml`；前提由夹具构建与 9.3 入库强制。
8. **"本地工具"开关只管 DSH 内置的命令与文件工具**（安全审查 H2，选项 b）：含代码的插件仍在沙箱内执行，控制台与 REQ-KER-010 注记写明，红队测试锁定范围。
9. **挂载点占位与个人 skill 索引的硬规则例外**：已写入 CLAUDE.md、ADR-0045 与 REQ-KER-011 注记。

## 待决问题

无（原四项已由用户与协调者决定，见"决定"第 2、4、5、6 条）。

## 修订记录

- 2026-11-18 初稿（draft）。
- 2026-11-18 按文档审查（4 高 5 中 10 低）、安全审查（3 高 10 中 8 低）与用户决定修订：HOME 与个人 skill 跨重启保留、skill 清单含个人 skill（沙箱只读索引）；preset 说明只读布局；"本地工具"开关范围；可执行判定粘滞；空插件集的基础 profile；"取得的包"的前提与注记；模型回合门控绑定 server 存活并缺省拒绝其他端点；插件集来源出错即 503；视图由准备记录授权；核对硬时限与 YAML 解析；准备只信宿主侧事实；`.git/config` 允许清单与迭代隔离、整块隔离与工作区导出 / 重置；机械化的静态检查；夹具显式开启；红队按入口执行用例 8a、9、10、10a；卡片字符清理与截断标记；应答与过期的条件更新。逐项见设计修订记录。
- 2026-11-18 按复审修订（N1 skill 索引只挂启动器所有的根目录、N2 重启路径不变式、N3 管理员不能导出工作区，以及低项），批准（autonomous, 2026-11-18）。
- 2026-11-18 实施后修订（三项审查）：
  - 第 158 行"核对沙箱"：DSH 0.2.2-rc.1 的 `--dump-config` 不求值 `!!js`（实测），核对沙箱不运行组合包代码；行清单解析中 `!!js` 仍按不透明字符串处理。
  - AC8 工作区隔离（安全审查 M3）：`.git` 除对象库 `objects`、`refs`、`HEAD`、`index`、`packed-refs` 与按允许清单重写的 `config` 外，顶层其余条目（`hooks`、`info/`、`modules/`、`worktrees/`、`commondir`、`config.worktree` 等）一律移入隔离目录；同名条目是链接时也移走；`objects/info/alternates` 与 `http-alternates` 移走。红队用例 10a 增加 `commondir` 与 `modules` 两种重定向。
  - AC17（第 310、312 行）："核对沙箱中的 `!!js` 探针"改为金丝雀式断言：红队组合包的 `!!js` 在实例以外（没有模型中继套接字的准备或核对沙箱）一律使表达式失败，从而使命令与准备失败；准备成功即证明它从未在那里运行，阳性对照为实例加载时它写出的结果。"准备期间的金丝雀"同理：组合包顶层代码在有 `pkg.sock` 的准备沙箱中运行即令 `dsh plugin add` 退出。四入口用例放在 `e2e/personal/redteam-plugins.isolation.test.ts`（测试名不变）。
  - AC13：粘滞可执行判定为"当前挂载代的准备记录中有可执行归档"（不论该归档是否仍在集合中），由 `kernel_instances.executable_since_rebuild` 记录并经 `auth_tool_context` 交给数据平面。
  - AC20：夹具只在放置宿主报告开发形态时可用；包源另要求 `PERSONAL_ALLOW_DEV_FORM=1`；`NODE_ENV=production` 下 server 与数据平面另要求开发构建标记 `GULING_DEV_BUILD=1`。
- 2026-11-18 修订注记（规格 041 起草时登记，随 9.3 实施）：`ArchiveStore` 端口改为异步，方法另接收视图上下文 `{ tenantId, instanceId, hostId, generation }`（`FixtureArchiveStore` 行为不变）；`checkServed` 增加批准构建分支（按完整三元组，有安装脚本的 ⊆ 已批准集合、闭包可在公共注册表核对），9.2 的"任何安装脚本即 `build-not-approved`"只在没有批准时成立；生产缺省的 `NoPlugins` 由 `InstallPluginSet` 取代并删除；启动（含崩溃恢复）前增加归档可见性与撤回清单的复核。
- 2026-11-19 注记（规格 042）："按成员停用插件中的单行"由 9.7 提前到 9.4 实施（成员级、跨空间，ADR-0045 同日注记）；本规格中写作 9.7 之处以此为准。
