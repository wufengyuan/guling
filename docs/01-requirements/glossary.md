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
| 试跑实例 | trial instance | 试跑池（`pool = trial`、`kernel_instances.trial`）中的实例，只承载试跑会话：草稿 preset 的试跑（6.2，不带插件代码，与空间实例同一启动基线）与带未评审插件代码的试跑（6.4）；空闲即停止并删除，坏了直接销毁 |
| 会话 | session | 用户在一个空间里与 agent 的一次连续交互；固定在创建它的实例上 |
| 会话代理 | session proxy | 记录会话归属、按空间路由到实例、代替用户与 DSH 通信的古灵组件 |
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

