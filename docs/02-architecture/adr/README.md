# ADR 索引

| 编号 | 标题 | 状态 |
|---|---|---|
| [ADR-0001](0001-record-architecture-decisions.md) | 用 ADR 记录架构决策 | accepted |
| [ADR-0002](0002-dsh-as-unmodified-kernel.md) | DSH 作为不修改的运行时内核，使用官方 npm 包并锁定版本 | accepted |
| [ADR-0003](0003-space-instance-pool.md) | 采用空间实例池（方案 B） | accepted |
| [ADR-0004](0004-kernel-port-and-dialects.md) | 内核端口 + 版本化方言适配器 | accepted |
| [ADR-0005](0005-typescript-node-type-stripping.md) | TypeScript 为主，Node 24 直接运行 TS 源码 | accepted |
| [ADR-0006](0006-modular-monolith-and-process-boundaries.md) | 模块化单体 + 三类独立进程边界 | accepted |
| [ADR-0007](0007-postgresql-core-storage.md) | PostgreSQL 为核心存储，应用侧中文分词 | accepted |
| [ADR-0008](0008-docs-as-code.md) | 文档即代码与机器门禁 | accepted |
| [ADR-0009](0009-local-compose-and-runtime-host.md) | 本地以 Docker Compose 部署；runtime-host 托管 DSH 进程 | accepted |
| [ADR-0010](0010-context-token-propagation.md) | 上下文令牌的传递方式 | accepted |
| [ADR-0011](0011-kernel-driver-protocol.md) | 内核驱动协议：ACP 还是 SDK | accepted |
| [ADR-0012](0012-guling-managed-executor.md) | 执行者由古灵托管的关联会话承担 | accepted |
| [ADR-0013](0013-human-in-the-loop-via-tool-bus.md) | 人在回路由工具总线异步处理 | accepted |
| [ADR-0014](0014-space-instance-launch-baseline.md) | 空间实例启动基线 | accepted |
| [ADR-0015](0015-sql-repositories-and-openapi-validation.md) | 手写 SQL 仓储 + 以 OpenAPI 文档直接驱动接口校验 | accepted |
| [ADR-0016](0016-audit-hash-chain-in-database.md) | 审计哈希链在数据库内计算，审计与业务变更经环境事务同提交 | accepted |
| [ADR-0017](0017-in-place-instance-restart.md) | 实例崩溃后原地重启并恢复会话：只保留内核声明的状态目录 | accepted |
| [ADR-0018](0018-data-plane-tool-bus.md) | 数据平面工具总线：连接器清单、服务令牌转调与监听隔离 | accepted |
| [ADR-0019](0019-entity-handles.md) | 实体句柄：按租户密钥的确定性 HMAC 句柄与加密映射表 | accepted |
| [ADR-0020](0020-model-gateway.md) | 模型网关：实例绑定的模型凭据、按目录路由与网关内出域判定 | accepted |
| [ADR-0021](0021-oidc-sso.md) | 单点登录：server 作为 OIDC 机密客户端（授权码 + PKCE），Keycloak 经 edge 同源暴露 | accepted |
| [ADR-0022](0022-declarative-access-policy.md) | 访问策略：进程内 PDP + 版本化的声明式策略数据，暂不引入 OPA；临时授权与紧急访问作为 PDP 的数据库输入 | accepted |
| [ADR-0023](0023-signed-checkpoints-worm-archive.md) | 审计签名检查点：专用归档进程按租户每日 Ed25519 签名（审计链头 + `session_events` 摘要）、隔离网络上的 S3 对象锁归档、离线可校验的审计取证包、按租户的会话保留期 | accepted |
| [ADR-0024](0024-openbao-production-secrets-db-roles.md) | OpenBao 生产形态：按服务 AppRole（来源地址绑定）、KV v2 存放启动密钥、Transit 只做带版本的低频签名、数据库静态角色口令轮换与按服务的最小授权角色 | accepted |
| [ADR-0025](0025-tenant-envelope-encryption.md) | 列级信封加密：每租户一个 Transit KEK、版本化的租户 DEK、绑定租户 / 表 / 列 / 行与密文头的附加数据，会话事件摘要改对密文计算 | accepted |
| [ADR-0026](0026-national-crypto-mode.md) | 国密模式：部署级、单向切换的算法套件 `GULING_CRYPTO=sm`；SM3 / SM4 用 Node 内置实现，SM2 在 `@noble/curves` 之上自行实现并以国标示例校验，SM4 密钥包装经密码机端口 | accepted |
| [ADR-0027](0027-supervisor-via-gateway-and-egress-aliases.md) | 本地监督模型经模型网关集中调用（app 网络复核接口、公平队列、哨兵、域内地址钉住）、按作用域的内容寻址增量缓存、出域句柄按会话改写为别名并出站复查 | accepted |
| [ADR-0028](0028-handle-reveal-by-disclosure.md) | 句柄解析显示：数据平面按本会话的披露记录与当前权限授权、先审计后返回，明文只经 server 中转到浏览器且不落盘；访问策略增加用途规则 `reveal` | accepted |
| [ADR-0029](0029-executor-sessions-l3-domain-gating.md) | 执行者会话：异步委派与按父会话路由的结果封装（结构化结果 / 带标记的自由文本）、按执行模型路由决定 L3 上限（策略 `executorMaxLevel` / `domainMaxLevel`）、L3 值带标记并由出域网关拒绝、"全域内"退化 | accepted |
| [ADR-0030](0030-kubernetes-and-single-host-production.md) | 生产部署形态：不带 operator 的 Helm chart、固定 ClusterIP 与 NetworkPolicy 分区（不依赖 DNS）、OpenBao Kubernetes 认证与初始化容器渲染、k3s 以容器在本机验证、单机生产 compose 以 `DOCKER-USER` 与 `INPUT` 规则封闭 edge 出站；4.12 之前只允许单节点 | accepted |
| [ADR-0031](0031-observability-alerting-model-attribution.md) | 可观测与计量：每服务认证的单一 Collector 只在 app 网络接收，写入域内的 VictoriaMetrics / VictoriaLogs / Jaeger；告警经 Alertmanager 只外发到登记的域内接收方；模型请求按内核声明的载体归属，工作目录改用别名 | accepted |
| [ADR-0032](0032-data-lake-connector-graded-roles-templates.md) | 数据湖连接器：PostgreSQL 协议的分级只读角色（按判定的允许级别选择、授权自检）、声明式视图目录与参数化查询模板、统计披露控制由连接器执行并由总线按 `statistical` / `aggregate` 复核与每日上限、口令经 OpenBao 专用监听 | accepted |
| [ADR-0033](0033-internal-transport-encryption.md) | 服务间传输加密：OpenBao `pki-internal/` 签发（无 IP SAN、B / C 类可吊销）、按名称身份授权的 TLS 1.3（两端都能出示客户端证书时为 mTLS，DSH 发起与第三方组件为服务端认证加应用层认证）、数据库客户端证书叠加 SCRAM、网桥 / `cni0` 抓包与覆盖判定；多节点须 `wireguard-native` | accepted |
| [ADR-0034](0034-pilot-security-acceptance.md) | 试点安全验收：内部自动化验收套件加独立代理执行的人工清单与证据包；盲测集加密存放、只由框架在一次性栈上运行并一次性设门槛（Wilson 区间）；用户签署以签名为准；ZAP / k6 / Trivy 以按摘要锁定的容器运行，SSE 类性能指标用 Node 基准 | accepted |
| [ADR-0035](0035-doc-parser-sandbox-and-encrypted-blobs.md) | 文档解析：docling + RapidOCR 的自建离线镜像，作为内部网络 `docparse` 上唯一监听者的无出口沙箱容器（每作业子进程、清场、定期换新），由 server 编排并经 mTLS 调用（多租户生产须 gVisor 或每租户解析器池）；原文与解析结果以租户 `columns` DEK 加密存平台数据库；L3 文档不句柄化、按有效级别只在域内 | accepted |
| [ADR-0036](0036-knowledge-base-encrypted-index-in-memory-search.md) | 知识库：每文档的加密索引块（`doc_blobs` 种类 `index`，租户 `columns` DEK）存平台数据库，data-plane 按空间在内存中做字二元组 BM25 + 精确向量 + RRF + 域内重排的混合检索，知识库不使用 tsvector / pgvector；L3 片段只给执行模型在域内的执行者（只以方式 C 封装）；嵌入与重排只经网关调用域内后端 | accepted |
| [ADR-0037](0037-memory-two-channels-and-erasure.md) | 记忆服务两条通道：偏好记忆整体渲染进 AGENTS.md、对象记忆按句柄精确查找且只给域内 clinical 执行者（按 L3），不做语义检索（不用 pgvector / 内存索引）；删除权：单条硬删除、句柄映射闲置到期与按实体擦除、成员墓碑化、租户按序下线（逐实例确认清除密钥）并以根令牌仪式删除 KEK、对已擦除租户的 KEK 显式拒绝；审计为明文，下线租户的审计按法定最低保留期封存后清除 | accepted |
| [ADR-0038](0038-artifact-center-builtin-submit-and-scoped-publication.md) | 产物中心：交付物经古灵内置工具 `artifact_submit` 提交（不用 DSH 的 `present` / `deliverables/presented`），标题、正文与意见以租户 `columns` DEK 行内加密存平台库；发布范围 private / space / tenant 带级别与句柄上限（`own` 空间 ≤ L1，紧急访问与临时授权来源只限本人），非作者审核（全租户两人、终审为租户管理员、审计员不参与，批准带内容杂凑），每次读取按当前成员关系与空间配置重新判定，已发布产物的每次读取都审计；本步不把产物交给内核 | accepted |
| [ADR-0039](0039-code-sandbox-gvisor-per-run.md) | 代码执行：执行服务在自身容器内直接以 gVisor（`runsc`，systrap，固定参数）为每次执行启动全新的无网络沙箱（每沙箱 cgroup、只读根、空能力、销毁后回收普通文件），外层容器以定制 seccomp 与（生产必需的）用户命名空间加固、按租户固定、由只观察的监督进程核对（Kubernetes 中为边车、不用 `hostPath`）；每副本一个零出口网络，由 server 经 mTLS 编排、以工具总线内置工具 `code_run` / `file_upload` / `file_download` 提供（执行者拒绝）；会话工作区文件以租户 `columns` DEK 加密存平台库；沙箱级别上限 min(L2, 用途)；Kubernetes 中独立的 `privileged` 级命名空间 | accepted |
| [ADR-0040](0040-evaluation-isolated-runs-in-domain-judge.md) | 评测体系：每个运行一个专用实例上的评测会话（PDP 不变、执行层回放夹具、写永不执行、内置工具登记表且未登记即拒绝、执行者在父会话实例上、按普通保留期由 `purge_session` 清理，运行与集先归档），评测内容以租户 `columns` DEK 加密存平台库、按空间所有、开放 / 留出两种可见性（反馈派生用例只进留出集），门控只用规则与人工标签、域内 LLM 评判只报告，网关按运行登记执行不出域；反馈只在成员逐次分享后对空间负责人可见；不触碰盲测集 | accepted |
| [ADR-0041](0041-agent-factory-per-session-presets.md) | Agent 工厂：preset 按会话映射（server 合并渲染、平台文本收尾的说明文件，工具总线收窄，按会话模型），不编译为 DSH patch；说明不是安全边界；草稿作者独享，只在试跑池实例上试跑且写不执行；发布须非作者的空间负责人审核 | accepted |
| [ADR-0042](0042-release-pipeline-gate-two-person-sticky-rollout.md) | 发布流水线：每空间一张发布单（preset 版本或空间模型路由），闸门 = 权限检查 + 平台安全集零回归 + 留出集判定（只用规则与人工标签、结论快照），两名非发起人批准，按成员粘滞且分实例的灰度，回滚恢复当前生效发布的基线（一人限退一级且不放宽暴露，否则双人） | proposed |
| [ADR-0043](0043-connector-plugins-runner-and-trial-host.md) | 连接器插件：开发者上传只含 `.ts` 的源码包，由 compose 中固定、按租户固定、零出口的插件运行容器在容器内调用 gVisor（`runsc`，规格 034 形态：4 项能力、定制 seccomp、专用只读沙箱根、控制密钥以 `O_NOFOLLOW` 打开并 `fstat` 校验、生产用户命名空间（T001b 之前生产类别停用）、每沙箱 cgroup、签名校验的下载）为每次调用启动一个新的无网络沙箱执行；只提供只读、≤ L2、不含标识的工具，参数与结果经运行时检查，非作者的空间负责人批准后发布到空间；草稿试跑的 DSH 实例在按租户固定的非生产运行时宿主与只放通模型网关和工具总线的 `kernel-np` 网络中运行，不回退到生产宿主；试跑池决策自含，不依赖 ADR-0041 | accepted |
| [ADR-0044](0044-personal-instances-gvisor-network-boundary.md) | 隔离单元：成员会话在个人实例中运行——每（租户、成员、空间、用途）一个 DSH 进程，在按租户固定的运行时宿主容器内以 gVisor 长驻沙箱运行；沙箱无网络，只经沙箱外按实例的中继（mTLS、逐请求绑定的签名标注）到达古灵网关；执行者与 L3 只在不加载第三方代码的执行者池中；涉及患者数据的空间中含可执行第三方内容的实例只用域内模型 | accepted（开发阶段） |
| [ADR-0045](0045-personal-instance-capabilities-and-profile-preparation.md) | 个人实例的能力与 profile 准备：重新开启本地文件、终端、skill、进程内子 agent 与工作流；插件只在准备沙箱中经 `dsh plugin --profile acp add\|remove` 安装，优先只读挂载 `DSH_HOME` 之外的 profile，否则在含可执行内容的组合包变更时重建 `DSH_HOME`；古灵代码不读写 `DSH_HOME` 内文件；权限请求按 DSH 缺省交给成员；创作实例数据 ≤ L2 且不含标识 | accepted（开发阶段） |
| [ADR-0046](0046-data-plugins-and-data-gateway.md) | 数据插件与数据网关：提供方随包声明逐工具定级、租户管理员确认；数据源须在平台按租户的允许清单内并钉住地址；数据 MCP 服务器由按租户固定的数据插件运行器在长驻 gVisor 沙箱中托管；数据网关即工具总线的扩展，按会话同名挂载、只在进行中的回合内接受调用，逐次 PEP、句柄与审计 | accepted（开发阶段） |
| [ADR-0047](0047-plugin-markets-review-install-scope-supply-chain.md) | 插件市场：平台市场（一名非作者平台管理员审核、租户逐条开放）与租户市场；发布单位为 SHA-256 内容寻址、存于平台数据库的插件归档；入库做解包安全、全文件敏感数据扫描与参考准备；个人 / 空间 / 租户安装范围；包源视图按归档杂凑限定，构建脚本缺省拒绝 | accepted（开发阶段） |
