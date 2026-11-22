---
status: approved (autonomous, 2026-11-13)
---

# 术语表

| 术语 | 英文 / 代码 | 定义 |
|---|---|---|
| 古灵 | Guling | 本平台的产品名，即"古珀 Harness" |
| DSH | DeepSeek Harness | 第三方智能体运行时内核，古灵原样使用、不修改 |
| 租户 | tenant / `tenant_id` | 一个客户组织，如一家医院、一个集团、一个委办局。租户之间数据与实例完全隔离 |
| 空间 | space / `space_id` | 租户内的工作单元：一组成员 + 共用的 agent、插件、模型、知识库配置 + 可访问的数据范围。会话总在一个空间里进行 |
| 成员 | member | 属于某租户的用户；可加入多个空间，在每个空间有角色 |
| 角色 | role | 成员在空间中的身份，如医生、护士、信息科、空间负责人、审计员 |
| 实例 | instance | 用一份 DSH 代码启动的一个进程，独占 DSH_HOME、profile 组合与端口 |
| 运行时池 | runtime pool | 实例集合 + 古灵的池管理（归属、健康、负载、版本） |
| 试跑实例 | trial instance | 试跑池（`pool = trial`、`kernel_instances.trial`）中的实例，只承载试跑会话：草稿 preset 的试跑（6.2，不带插件代码，与空间实例同一启动基线）与绑定草稿插件的试跑（6.4）；只在按租户固定的非生产运行时宿主 `runtime-dsh-np`（`kernel-np`）上运行，不回退到生产宿主；空闲即停止并删除，坏了直接销毁 |
| 连接器插件（规格 038 中简称"插件"） | connector plugin | 开发者在空间内提交、经非作者负责人审核发布的连接器（名称 `p-<slug>`），只提供只读、≤ L2、不含标识的工具；代码在插件运行容器的 gVisor 沙箱中执行（规格 038） |
| 源码包 | source bundle | 插件的发布单位 `.gplugin.json`（`pnpm plugin:pack` 生成）：`{ format: 1, name, files }`，只含 `src/**/*.ts`；按杂凑（SHA-256）检查、审核与发布，版本不可变 |
| 插件运行容器 | plugin runner container | 受信的运行器容器（`plugin-runner-*`），按租户固定、每次调用启动一个新的无网络 gVisor 沙箱执行插件代码；重启、残留与租户解除只以外部监督进程的观察为准 |
| 会话 | session | 用户在一个空间里与 agent 的一次连续交互；固定在创建它的实例上 |
| 会话代理 | session proxy | 记录会话归属、按空间路由到实例、代替用户与 DSH 通信的古灵组件。（ADR-0044）成员交互会话的路由键改为（租户、成员、空间、用途）+ 组合哈希，路由到个人实例；共享实例仍按原方式路由 |
| 会话凭据（上下文令牌） | session credential / context token | 会话代理在建会话时生成的不透明随机凭据（前缀 `gls_`），作为工具总线挂载的请求头随每次工具调用到达 PEP；数据平面只存哈希，按凭据查出会话当前的租户、空间、用户、角色、用途、数据范围；模型看不到也改不了；会话关闭或吊销即失效（ADR-0010）；步骤 3.1 起由数据平面工具总线的 PEP 校验（此前由 server 的临时 `guling` 端点校验） |
| runtime-host 密钥 | runtime host secret | server 访问 runtime-host 的共享密钥；另有每实例一次性 attach 令牌 |
| 实例模型凭据 | instance model credential（`glm_`） | server 为每个内核实例铸造的模型网关凭据 `glm_<实例 id>.<MAC>`，经启动计划注入实例环境变量；网关据此识别租户，实例停止即失效（规格 013，ADR-0020） |
| 实际出域 | effective egress | 模型请求是否离开私有域，按"网关后端声明为域外 或 目录标为出域"判定，不信任租户填写的一方（规格 013） |
| 全域内模式 | all-in-domain | 租户（或整个部署）不允许出域：实际出域的模型请求改投本地默认模型；租户默认处于该模式（REQ-EGR-004） |
| 服务令牌 | service token | 平台内服务之间使用的短期签名令牌，不进入内核 |
| PEP | policy enforcement point | 策略执行点：每次工具调用判定允许 / 裁剪 / 拒绝 / 转审批 |
| PDP | policy decision point | 策略决策点：给出判定结果与义务（裁剪字段、行过滤、审批） |
| 工具总线 | tool bus | 统一的 MCP 入口，所有工具调用经此并经 PEP |
| 连接器 | connector | 把一个业务系统（HIS、LIS、合成数据等）的工具以 MCP 提供给工具总线的服务，用 `packages/mcp-kit` 开发；只接受数据平面签发的服务令牌，按令牌中的会话 claims（租户、成员、用途、数据范围）过滤行（规格 010） |
| 总线工具名 | bus tool name | 模型看到的工具名 `<连接器>_<工具>`（内置工具如 `ask_user` 除外），空间工具白名单按此配置 |
| 平台禁止清单 | platform-forbidden tools | 任何空间都不能开放的工具名（如 `bash`、`run_code`、文件写入类），按完整名、末段与总线名中的工具段匹配（规格 007 / 010） |
| 服务令牌 | service token | 平台服务之间的 Ed25519 短期令牌（≤ 300 秒，实际 60 秒），同时校验受众 `aud`、签发方 `sub` 与类型 `typ`：`connector`（数据平面 → 连接器的工具调用，带会话 claims）、`catalog`（数据平面读取连接器工具目录）、`internal`（数据平面 ↔ server 内部接口）；从不进入内核（ADR-0010 / ADR-0018） |
| 模型网关 | model gateway | OpenAI 兼容的统一模型入口，按虚拟模型名路由到本地或云端 |
| 出域网关 | egress gateway / EgressGuard | 模型网关中唯一允许访问域外模型的部分：规则 + 监督模型判定 |
| 句柄 | handle（`h_…`） | 真实实体 id 的不可逆替身，只在域内的实体句柄服务里能解析。格式 `h_` + 20 位 base32；按租户密钥与命名空间 `<连接器>:<实体类型>` 确定性生成，同一租户、同一连接器与实体类型下同一 id 恒得同一句柄；按 L2 处理（规格 012，ADR-0019） |
| 披露记录 | handle disclosure（`handle_disclosures`） | 数据平面登记的"某句柄已按某会话当时的权限交给该会话"：只为读调用从结果中新生成、并实际交给会话的句柄登记，在映射写入、该次调用审计成功之后登记；显示时只认本会话近 24 小时的记录（规格 023，ADR-0028） |
| 显示 | reveal | 域内会话本人经数据平面查看句柄对应的真实值：按披露记录与当前权限授权，先审计后返回，明文只经 server 内存转发到浏览器、120 秒后隐藏，不进入内核与模型（规格 023，ADR-0028） |
| 敏感实体 | sensitive entity | 患者、客户、员工、办事人等，取决于行业 |
| 用途 | purpose | 会话声明的数据使用目的：`clinical` 日常业务、`qc_audit` 质控审计、`research` 分析研究 |
| 数据范围 | scope | `own` 本人负责的对象、`space` 整个空间 |
| 数据级别 | L0–L3 | L0 公开、L1 内部、L2 敏感已脱敏、L3 直接标识与高敏（见数据分级规范） |
| orchestrator | — | 负责意图与编排的主 agent，可使用云端模型，只见句柄与脱敏事实 |
| executor | — | 在域内取数和处理的子 agent，使用本地模型 |
| preset | — | 会话的属性（规格 036）：角色说明（server 合并渲染进一个 AGENTS.md，平台文本收尾，不是安全边界）、工具收窄（只能收紧）、按会话模型；知识库即勾选 `kb_search`；草稿只允许作者使用，发布须非作者审核 |
| patch | — | DSH profile 的配置叠加层；古灵只下发 provider 与安全层，preset 不产生 patch（规格 036） |
| 方言 | dialect | kernel-dsh 中描述某个 DSH 版本差异的唯一文件 |
| 能力表 | KernelCapabilities | 内核适配器声明的能力；业务按能力分支，不按版本号 |
| 偏好类记忆 | preference memory | 租户 / 空间 / 用户三级的偏好与约定，不含敏感数据，渲染为 AGENTS.md |
| 对象记忆 | object memory | 关于某个敏感实体的历史结论，按句柄加密存储，只能经 MCP + PEP 读取 |
| 产物 | artifact | agent 产生的报告、结论、技能等，经审核后发布 |
| 紧急访问 | break-glass | 声明理由后，在限定时间内把本会话读操作的数据范围由"本人负责"提升为"全空间"；只读，不提升数据级别与写；结束后由审计员审查整个会话（规格 017） |
| 临时授权 | temporary space grant | 跨空间限时访问：申请 → 目标空间负责人审批（授予业务角色）→ 按数据库时间到期自动失效，全程审计（规格 017） |
| 受控写回 | controlled write-back | 写业务系统：草稿 → 审批 → 执行 → 快照 → 可回滚 |
| 检查点 | audit checkpoint | archiver 为每个租户每个 UTC 日生成的签名记录：截止时的审计链头（序号 + 哈希）、本期 `session_events` 摘要根与会话异常、状态（`ok` / `broken`）、断点与确认、累计历史；规范 JSON，Ed25519 签名，以 `prevHash` 成链；存于只追加的 `audit_checkpoints` 并归档到 WORM（规格 018，ADR-0023） |
| 断点确认 | break acknowledgement | 数据库所有者以 `pnpm audit:ack` 登记的只追加记录，处置断链（`--checkpoint`）、会话异常（`--session`）或归档不一致（`--archive`），同事务写审计 `audit.break-acked`；下一检查点纳入后恢复，但异常检查点仍在 WORM 中，跨越它的取证包校验仍返回非零（规格 018） |
| 归档对象 | archive object | 写入 S3 对象锁（COMPLIANCE）归档桶的对象 `audit/v1/<租户>/<检查点序号>-<部分号>.ndjson`：检查点与签名、本期叶子列表、本期审计行，每部分 ≤ 16 MiB，字节由数据库行确定性生成；不含会话事件内容；另有公钥对象 `audit/v1/keys/<kid>.pem`（规格 018） |
| 取证包 | forensic package（`.glpkg`） | 审计员为一段检查点区间导出的加密文件：明文头（scrypt 参数、盐、IV）+ AES-256-GCM 密文，内含清单、公钥、检查点、审计行（可附未签名尾部）；口令由浏览器生成、只显示一次；外部鉴定方用单文件校验工具与合规登记中的公钥指纹离线校验。本步只有审计范围（规格 018） |
| 会话保留期 / 冷静期 | session retention / cooling period | 租户配置的会话数据保留天数（186–3650，null 为永不清理，默认 null），从会话首次结束或中断时起算，到期后会话内容被清理、审计与摘要保留；首次设置与每次缩短须过 7 天冷静期才生效，冷静期内该租户不清理任何会话（规格 018） |
| AppRole | OpenBao AppRole | 服务向 OpenBao 认证的方式：`role_id` + `secret_id` 换取短期令牌；古灵中两者都绑定服务的固定地址（/32），令牌不带默认策略（规格 019） |
| 解封 | unseal | OpenBao 启动或封存后处于封存状态，须以解封密钥份额（生产 3/5）解封才能读写；封存（`bao operator seal`）是应急总闸 |
| 静态角色 | static role | OpenBao 数据库引擎管理的固定数据库角色：角色名不变，口令由 OpenBao 生成并定期轮换（生产 24 小时） |
| Transit | OpenBao Transit | OpenBao 的"加解密 / 签名即服务"：密钥不出 OpenBao、带版本；古灵用于实例模型凭据与检查点签名（Ed25519）及租户 KEK |
| KV v2 | OpenBao KV v2 | 带版本的键值密钥存储；古灵有 `platform/`（平台密钥）与 `kv/`（租户模型密钥）两个挂载 |
| 托管副本 | custody copy | 本地开发环境 `deploy/compose/.env` 与 `.generated/` 中的明文密钥副本：仅本地、已忽略、不挂载给任何服务，是首次播种 OpenBao 的来源（规格 019 AC4） |
| 插件（泛称） | plugin | 有歧义的词：2026-11-17 之后的文档中，单说"插件"指 DSH 插件；规格 038 及其实现中的"插件"指连接器插件。新文档一律写全称 |
| DSH 插件（组合包） | DSH plugin / bundle | （ADR-0044–0047）DSH 的插件：一个 npm 包，`package.json` 声明 `dsh.bundle`（Cordis 补丁），可携带 Host 插件代码、`!!js` 表达式、MCP 服务器、skill、agent 预设、浏览器模块与原生依赖。在古灵中只在个人实例与创作实例中运行（数据 MCP 服务器除外，见"数据插件运行器"） |
| Host 插件代码 | host plugin code | DSH 插件中在 DSH 主进程内执行的 Node 代码，与 DSH 同进程同权限 |
| 可执行的第三方内容 | executable third-party content | （ADR-0044 / 0047）入库时只按归档内容静态、保守地判定：补丁中有 `!!js`、含 JS 或原生文件、有 `bin` 条目、有 stdio MCP 行、skill 目录下有非 Markdown 文件，任一即是，拿不准即是；从不取自 `--dump-config`。空间开启"本地工具"时第三方 skill 也算。决定出域限制与 `DSH_HOME` 重建 |
| skill | skill | DSH 的说明包：`<名称>/SKILL.md`（frontmatter 含 `name`、`description`）及可选的脚本与资源；模型经 `skill` 工具加载，用户以 `/名称` 调用 |
| 个人实例 | personal instance | （ADR-0044）每（租户、成员、空间、用途）一个 DSH 进程，以组合哈希区分组合，在按租户固定的个人运行时宿主 `runtime-dsh-p-*` 中以 gVisor 长驻沙箱运行，没有网络，只经中继到达古灵网关；成员的交互会话只在本人的个人实例上运行 |
| 创作实例 | authoring instance | （ADR-0045）键为（租户、成员、空间、`authoring`）的实例，运行在非生产个人宿主 `runtime-dsh-pn-*`，另显式启用 `plugin_manager` 并挂上 Creator 随包 skill（PX-E7：ACP 下没有 Creator 预设，`tool-cordis` 暂不提供）；数据 ≤ L2、不含标识、写不执行 |
| 执行者池 | executor pool | （ADR-0044；规格 024 审查修订）只运行执行者会话的共享实例，键为（租户、空间、内核版本、执行模型路由；评测运行另加 `eval:<runId>`），只在按租户固定的执行者宿主 `runtime-dsh-exec` 上，使用 ADR-0014 基线、从不加载第三方插件；L3 值只交给其中执行模型在域内的会话 |
| 共享实例 | shared instance | 多个会话（可能属于不同成员）共用的 DSH 进程，使用 ADR-0014 的安全基线、不加载第三方插件；ADR-0044 之后只有执行者池、评测实例与试跑池（连接器插件试跑、草稿 preset 试跑） |
| 出域限制标志 | in-domain-only flag | （ADR-0044）在涉及患者数据的空间（任何数据源或允许级别超出 L0 合成或公开数据）中，个人实例的有效插件集含可执行的第三方内容时，该实例的模型凭据只能使用域内模型；标志过期时工具总线与数据网关以 `egress-flag-stale` 拒绝 ≥ L2 与带标识的工具 |
| 中继 | instance relay | （ADR-0044）沙箱外、运行时宿主内的受信 HTTP 转发：每实例每上游一个 Unix 套接字，只转发到固定上游的允许方法与路径，经 mTLS 到上游 |
| 中继标注 | relay stamp | （ADR-0044）中继附加在每个请求上的签名声明：实例、租户、方法、路径、请求体或凭据摘要、随机数、签发时间（有效期 ≤ 30 s）；以宿主密钥签名，宿主每次按租户重新固定时轮换 |
| 准备沙箱 | preparation sandbox | （ADR-0045）与个人实例同形态的 gVisor 沙箱，只用于 `dsh plugin add\|remove`、`dsh --dump-config`、打包与索引；网络只到内部包源视图，`--dump-config` 与批准的构建在断网后执行 |
| profile 准备 | profile preparation | （ADR-0045）在准备沙箱中经 `dsh plugin --profile acp add\|remove` 安装或卸载插件，并以 `--dump-config` 的完整行清单做一致性核对；古灵代码不读写 `DSH_HOME` 内文件 |
| `DSH_HOME` 重建 | DSH_HOME rebuild | （ADR-0045）含可执行内容的组合包被撤回、卸载或换版本，或准备时发现漂移时，删除并重新创建实例的 `DSH_HOME`；该实例的会话不能再恢复 |
| 有效插件集 | effective plugin set | （ADR-0047）某成员在某空间中生效的插件及版本：租户安装 ∪ 空间安装 ∪ 本人个人安装 − 空间禁用 − 本人停用 − 不兼容版本 |
| 安装范围 | install scope | 插件安装的作用范围：个人（缺省允许）、空间、租户；数据插件只能由租户管理员装到租户或空间（规格 044） |
| 平台市场 / 租户市场 | platform market / tenant market | （ADR-0047）平台市场由平台管理员审核，条目须租户管理员逐条开放才可见；租户市场由本租户的租户管理员审核，其他租户不可见 |
| 插件归档 | plugin archive | （ADR-0047）市场的发布单位：插件包与全部传递依赖的 npm 包文件、锁文件与清单，按 SHA-256 内容寻址，存于平台数据库，版本不可变 |
| 参考准备 | reference preparation | （ADR-0047）入库时在全新的无网络准备沙箱中为每个受支持内核版本安装归档并记录完整行清单、MCP 服务器定义与可执行内容 |
| 内部包源 / 包源视图 | package source / view（`package-source`） | （ADR-0047）只读的域内 npm 注册表接口，没有上游与写接口；每个请求只看到中继标注给出的一组归档杂凑中的包（视图），租户取自标注；待审归档只在作者与审核人视图中 |
| 数据插件 | data plugin | （ADR-0046，规格 044）封装受治理数据、带数据声明 `guling-data.json` 的 DSH 插件（条目类别 `data`，创建后不可修改）；提供方声明逐工具定级，租户管理员按安装确认（只能收紧）；只有租户管理员能以租户或空间范围安装；9.6 只支持 stdio 数据服务器 |
| 数据源允许清单 | data source allowlist | （ADR-0046）平台运营方按租户维护的数据源主机名 / CIDR 与端口；租户登记的数据源须在其中，解析后钉住地址，古灵服务网段、回环、链路本地与元数据地址永远拒绝 |
| 数据插件运行器 | data plugin runner（`data-runner-*`） | （ADR-0046，规格 044）插件运行容器的 `data` 类别，静态固定一个租户（配置、证书身份、OpenBao 策略、数据源网络）；为每（安装、归档杂凑、服务器）以长驻 gVisor 数据沙箱托管数据 MCP 服务器，凭据只在内存中、经管道交给沙箱，只经沙箱外中继连到钉住的数据源地址 |
| 数据网关 | data gateway | （ADR-0046，规格 044）对登记数据源的唯一访问路径：工具总线的扩展，按会话以与原服务器同名的 MCP 挂载数据插件（个人监听 `/mcp/i/<实例>/d/<挂载 id>`）；只在进行中的回合内接受调用（回合外 `outside-turn`），按会话限速，逐次执行凭据与标注核对、白名单、PDP、意图行、句柄、裁剪、输入防护与审计 |
| 实验闸门 PX-E1–PX-E15 | — | ADR-0044–0047 接受前完成的实验（步骤 9.0，2026-11-17；脚本与结论见 `experiments/px-gates/README.md`、`experiments/px-gates-b/README.md`），编号前缀 `PX-`，与规格内的 E1 等编号区分；未覆盖与只能在 Linux 上验证的项作为各 ADR 的前提保留 |
| 数据 MCP 服务器 | data MCP server | （ADR-0046）数据插件中由数据声明列出、经租户管理员确认的 MCP 服务器；不在个人实例中运行，而由数据插件运行器托管，经数据网关以同名服务器按会话挂载 |
| 数据声明 | data declaration | （规格 044）数据插件根包中的 `guling-data.json`：每个数据服务器的启动定义、环境变量（只允许数据源占位）、逻辑数据源、凭据变量与逐工具的级别、用途、标识与句柄参数、结果格式；入库严格校验，运行器只按它启动、从不求值组合包中的行 |
| 数据沙箱 | data sandbox | （规格 044）数据插件运行器中一个（安装、归档杂凑、服务器）的长驻 gVisor 沙箱：只读包目录、每个登记数据源一个回环地址（经沙箱外中继到钉住地址）、无能力、凭据经管道注入 |
| 安装沙箱 | install sandbox | （规格 044）运行器为一个归档安装依赖的一次性无网络 gVisor 沙箱：只含该归档的回环视图，常量参数的 `pnpm install --ignore-scripts`，生成的锁文件须与归档包清单恰好相等 |
| 数据挂载 | data mount | （规格 044）会话级、与数据服务器同名的 MCP 挂载，挂载 id 按安装与服务器确定；记录于 `session_data_mounts`，会话恢复只沿用记录；中继只放行本实例确切的挂载路径 |
| 工具签名 | tool signature | （规格 044）运行中的数据服务器 `tools/list` 中某工具的名称、说明与输入模式的规范化 SHA-256；确认针对签名，签名变化即回到待确认 |
| 意图行 | intent row | （规格 044）每次数据调用前写入的审计行 `data.calling`（成员、实例、空间、用途、工具与判定）；写入失败即不调用，结果行 `data.called` 与之共用调用标识，对账任务找出没有结果行的意图行 |
| 角色上限 / 收窄 | role ceiling / narrowing | （规格 044）数据插件按空间可用的角色：租户管理员设上限，空间负责人只能在上限内收窄；`null` 不限，空集拒绝全部角色 |
| 本地工具（空间开关） | local tools switch | （ADR-0045）空间配置项，缺省开启；关闭时该空间的个人实例禁用 `tool-bash`、`tool-pwsh`、`tool-jobs`、`tool-fs`、`tool-fs-search`、`tool-working-directory`、`tool-workflow`、`workflow-ptc`、`ptc-runtime` 9 行，代码执行改用 `code_run` |
| 安全撤回 | security withdrawal | （ADR-0047）市场维护者撤回版本时的一种选项：包含该版本的个人实例与数据插件运行器沙箱在 5 分钟内停止，会话标记中断；可执行版本的受影响实例重建 `DSH_HOME` |
| 所属租户 | home tenant | （规格 049）平台管理员的成员行所在的租户（每个成员恰属一个租户）；平台审核试用只在所属租户中、本人的创作实例里进行 |
| 平台审核项 | platform review item | （规格 049）创作实例试用集中 `origin = review` 且引用平台版本的试用行；与引用本租户市场版本的租户审核项同为"审核项"，审核污染、组合移除与重建规则相同 |
| 平台审核试用名单 | platform review trial members | （规格 049）租户设置 `platformReviewTrialMembers`：本租户中被租户管理员同意在本人创作实例中试用待审平台版本的平台管理员，缺省为空；加入须确认代码可能经晋升来自其他单位，移出立即停止相关创作实例 |
| 执行者会话 | executor session | （规格 024，ADR-0012 / ADR-0029）由根会话委派、在执行者池中运行的只读取数子会话；深度 1，不写、不提问、不再委派，结束即失效 |
| 父会话 | parent session | （规格 024）发起委派的根会话；执行者的用途、成员与空间取自它，它结束时执行者一并结束 |
| 派生凭据 | derived credential | （规格 024）执行者子会话的 `gls_` 凭据：绑定执行者池实例与子会话，到期 = 执行者截止时间，每次调用由数据库闸门要求父会话活动、执行者运行中且可核验 |
| 域内执行模型 | in-domain execution model | （规格 024 AC6）目录条目 `egress = false` 且后端在 `MODEL_BACKENDS_FILE` 中声明 `egress: false` 的执行模型，或 `guling-default`；其余一律按可能出域处理 |
| L3 标记 | L3 marker | （规格 024）`⟦L3⟧…⟦/L3⟧`：只由数据平面写在交给域内执行者的 L3 值两侧；出域请求中出现即被模型网关拒绝（规则 `l3-marker`） |
| 结果封装 | result sealing | （规格 024 AC9）执行者结果交回父会话前在数据平面的处理：方式 A（自由文本）、B（替换后包在标记中）、B'（替换后不包标记，须安全审批）、C（结构化结果） |
| 结构化结果 | structured result | （规格 024 方式 C）`{"rows":[…]}`：键与值只能是执行者实际收到的、级别不超过父会话的字段值或句柄，由数据平面重新序列化 |
| 台账 / 台账纪元 | ledger / ledger epoch | （规格 024）数据平面内存中每个执行者收到的 L3 值与可交回值；纪元是数据平面进程启动时的随机值，首次交出 L3 时写入数据库，不一致即不可核验 |
| 执行者回合 | executor turn | （规格 024 AC23）执行者结果以 `origin: executor` 开启的父会话回合；其中不能委派、不能发起需要审批的操作 |
| 执行者宿主 | executor host | （规格 024 AC21 / AC33）运行时宿主类别 `executor`（`runtime-dsh-exec`）：按租户固定、只挂载 `executor-work` 卷 |
| "全域内"退化 | all-in-domain degradation | （规格 024 AC1）内核不能按会话选模型时，执行者以执行者池实例的缺省（执行）模型运行 |
