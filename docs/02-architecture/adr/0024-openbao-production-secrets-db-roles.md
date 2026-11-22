---
status: accepted
date: 2026-11-15
related: [REQ-OPS-004, REQ-MOD-002, NFR-SEC-002, NFR-SEC-003, ADR-0009, ADR-0010, ADR-0019, ADR-0020, ADR-0021, ADR-0023, ADR-0025, ADR-0026]
amends: [ADR-0019, ADR-0020, ADR-0023]
---

# ADR-0024 OpenBao 生产形态：按服务 AppRole（来源地址绑定）、KV v2 存放启动密钥、Transit 只做带版本的低频签名、数据库静态角色口令轮换与按服务的最小授权角色

## 背景

REQ-OPS-004 要求"生产密钥全部在 KMS"。现状见规格 019 设计"现状盘点"与"密钥清单"，要点：

- **OpenBao**：compose 中的 `openbao` 为开发模式（`server -dev`，内存存储，根令牌来自 `deploy/compose/.env`），没有任何应用接入。
- **密钥文件**：全部密钥以 compose secret 文件挂载（`deploy/compose/.generated/secrets/`，由 `tools/stack/src/env.ts` 每次重写），包括：
  - 数据库连接串（含口令）、服务令牌私钥；
  - 实体句柄主密钥（ADR-0019）、实例模型凭据的 HMAC 密钥（ADR-0020）；
  - OIDC 三项（ADR-0021）、运行时主机共享密钥；
  - 规格 018 的审计签名私钥、S3 密钥与 archiver 口令。
- **数据库所有者**：口令在 postgres 的环境变量中，可从任意 app 网络地址登录。
- **共用角色**：server、data-plane、模型网关共用 `guling_app`（R18）；data-plane 与网关都在 kernel 网络上监听。
- **模型密钥**：模型目录的 `key_ref` 已存在，但网关遇到带密钥引用的路由一律 503。

约束：

- 数据不出域：OpenBao 在域内，不使用云 KMS。
- 失败即拒绝。
- 简单优先：OpenBao 已在 compose 中，不新增组件。
- ADR-0009 的"基础设施在 compose、应用在宿主机"开发模式要继续可用。
- 硬前置：步骤 4.5（规格 018）已合入。

本 ADR 决定以下事项。列级信封加密见 ADR-0025，国密模式见 ADR-0026。

- OpenBao 的生产形态；
- 各服务如何认证、取得什么；
- 哪些密钥放 KV、哪些放 Transit；
- 数据库凭据与角色。

## 决策驱动因素

- 生产中密钥不落盘、不进环境变量；被攻破的服务只拿到它自己用的密钥。
- 封存（seal）与吊销是运维的应急手段：执行后平台必须停止使用密钥，而不是凭缓存继续跑。
- 工具调用热路径（NFR-PERF-002，P95 < 20 ms）不能每次都去 OpenBao。
- 本地栈从干净数据卷一条命令可起；现有本地数据卷（已有句柄、SSO 绑定、4.5 检查点）不因迁移失效。
- 密钥可备份、可恢复，且备份本身受控。
- 将来的 Kubernetes（4.6）与高可用（8.3）不推翻本决策。

## 考虑过的方案

### 存储与解封

1. **继续用开发模式**：内存存储，重启即丢失全部密钥，根令牌常驻。被否决。
2. **集成存储 raft（单节点起步）+ Shamir 解封（选定）**：raft 是 OpenBao 推荐的存储，8.3 可扩成三节点；Shamir 不依赖外部设备。代价：每次 OpenBao 重启都要人工解封，期间平台不可用（失败即拒绝的必然结果）。
   - 本地：1 份密钥、阈值 1，由 `pnpm stack:up` 保存到 `.generated/openbao/`（0700）并自动解封——仅本地。
   - 生产：5 份、阈值 3，由不同保管人持有（运维文档写解封仪式）。
3. **自动解封**：
   - 云 KMS 出域，被否决；
   - 另一个 OpenBao 的 Transit：问题平移；
   - PKCS#11 密码机：客户有密码机时最好，作为生产可选项写入运维文档（可用性在规格 019 T001 实测）；
   - 静态密钥封装：密钥仍是磁盘文件。
   默认不采用。
4. **`file` 存储**：无快照与高可用演进。被否决。

### 备份与恢复

- **选定**：raft 快照（`sys/storage/raft/snapshot`）+ 解封份额与快照分开离线托管 + 本地自动化恢复演练（规格 019 AC15）。快照内容由 OpenBao 的封印加密，没有解封份额无法读取。
- **被否决**："`.env` 是唯一备份"（ADR-0019 的现状）：明文、单份、与运行环境同机。本地保留 `.env` 与 `.generated` 中已迁移密钥的副本，作为**不挂载、`writeGenerated` 不再重写的仅本地托管副本**（明文、已忽略、0600 / 0700；服务令牌私钥只存在于 `.generated`），是有记录的例外。生产中平台密钥在 OpenBao 内生成（`sys/tools/random`），不经过宿主文件。

### 服务如何向 OpenBao 认证

1. **挂载长期令牌文件**：令牌被盗即可在任何地方使用。被否决。
2. **AppRole，`secret_id` 与令牌绑定来源地址（选定）**：每个服务一个角色，`role_id` 与 `secret_id` 以文件挂载。
   - `secret_id_bound_cidrs` 与 `token_bound_cidrs` 绑定该服务在 app 网络上的固定地址。
   - `token_no_default_policy=true`，令牌只带本服务策略，策略中显式授予 `renew-self` 与 `lookup-self`。
   - 令牌 1 小时、续期上限 24 小时。轮换 `secret_id` 时按访问器吊销已签发的令牌。
   - 代价：仍有一个引导凭据文件——这是"密钥零文件"不可能消除的最后一个。地址绑定使它在别的源地址上无效，前提是同网段的容器不能伪造源地址：应用容器本就 `cap_drop: [ALL]`，postgres、valkey、seaweedfs、openbao 去掉 `NET_RAW`（规格 019 AC16）。
3. **TLS 客户端证书认证**：同样需要私钥文件。被否决（4.6 统一处理内部 mTLS 时再评估）。
4. **Kubernetes 认证**：没有引导文件，最好；只适用于 4.6，届时替换 AppRole，策略不变。
5. **响应包装的一次性 `secret_id`**：单机 compose 中投递方就是 `stack:up` 本身，收益为零。被否决。

### TLS 信任

1. **把 OpenBao CA 放进 `NODE_EXTRA_CA_CERTS`**：最简单，但全局信任使本地 CA 能为任意外部主机名签发被信任的证书（模型网关的云端请求）。被否决。
2. **CA 只交给 OpenBao 客户端的连接（`node:https` 的 `ca` 选项）（选定）**：服务的其他 HTTPS 请求只信任系统 CA。

### 密钥放在哪里

1. **全部放 KV v2，启动时读取到内存（多数选定）**：改动最小，读取有 OpenBao 审计记录。被攻破的进程仍能读到它被授权的密钥——与现状相同的残余风险，但范围按服务收窄。
2. **全部用 Transit（不可导出，按次调用）**：服务令牌与连接器令牌在工具调用热路径上逐次签发，句柄 HMAC 逐次计算，每次多一次往返，并使 OpenBao 成为每次工具调用的依赖；国密算法 Transit 也不支持（ADR-0026）。被否决。
3. **按频率与格式划分（选定）**：
   - **Transit**：低频、且格式带密钥标识与版本的签名——实例模型凭据（每次启动实例一次）、审计检查点（每租户每日一次，ADR-0023 已有 `sig.kid`）。另有租户 KEK（4.3b 使用，本步创建）。
   - **KV v2**：其余启动时读取的密钥，平台密钥在独立挂载 `platform/`，租户模型密钥在 `kv/`（`key_ref` 格式不变）。服务对两者都没有删除与销毁权限。
   - **句柄主密钥**：只搬到 `platform/`，派生方案不变（改变即作废全部句柄）。导入 Transit `hmac` 的选项移交 4.3c（ADR-0026）。
4. **OpenBao 自身的加固**：
   - 服务策略显式拒绝 Transit 的 `config`、`trim`、`rotate`、`import`、`backup`、`restore`、`export`；
   - 运维策略对 `config` 只允许 `min_decryption_version` / `min_encryption_version` 两个参数（检查点签名密钥只允许 `min_encryption_version`，旧检查点须永远可验证）；
   - server 在 `transit/keys/+` 上只有 `update`，`allowed_parameters` 只允许 `type=aes256-gcm96`，用于新建租户 KEK（不可导出、不可明文备份、不可删除）；对已有密钥的写入为空操作（T001 实测：`keys/:name` 无存在性检查，`create` 不足以新建，见修订记录）；
   - 审计设备在配置文件中声明（OpenBao 2.4 不允许经接口启用），不可写时 OpenBao 拒绝请求。

### 实例模型凭据

1. **HMAC 密钥搬到 KV，server 与网关各读一份**：格式不变、最简单；但凭据不含密钥版本，轮换须重启全部实例，网关持有可以铸造凭据的密钥。
2. **改为 Transit Ed25519 非对称签名（选定，即路线图"非对称令牌"）**：
   - server 启动实例时调用 Transit 签名，并在 `kernel_instances.model_key_version` 记录所用版本；
   - 网关只持公钥，公钥集合每 60 秒整体替换；
   - 退役旧版本前先确认没有运行中实例在用（`min_encryption_version` / `min_decryption_version`）；
   - `glm_` 前缀的旧凭据只按前缀拒绝，v2 校验与 `MODEL_TOKEN_KEY` 同次删除。
   - **收益的如实说明**：网关是唯一校验方，网关被远程代码执行时非对称签名无帮助；收益在于网关的内存或备份泄露不再给出可铸造凭据的密钥，以及密钥可以轮换。
3. **服务令牌（已是 Ed25519，规格 002）改 Transit 签名**：在热路径上，被否决。私钥改由 `platform/` 提供。

### 数据库凭据

1. **继续使用 `.env` 中的固定口令**：被否决。
2. **动态角色（每次租约新建临时角色）**：每个实例唯一用户名、租约到期即吊销。代价：
   - OpenBao 需要创建角色的权限；
   - 授权须经组角色继承；
   - 回收时须终止连接；
   - 连接池与租约续期耦合。
3. **静态角色口令轮换（选定）**：OpenBao 数据库引擎管理固定的服务角色（`guling_app`、`guling_dataplane`、`guling_gateway`、`guling_archiver`），按周期改口令。
   - 创建时立即轮换，禁止 `skip_import_rotation`，使 `.env` 与 4.5 的旧口令即刻失效。
   - 角色与授权在迁移中固定、可审查；轮换不断开已有连接。
   - **剩余**：被盗口令在下一次轮换前（生产 ≤ 24 小时）仍可用，但只能从该角色的固定来源地址使用（`pg_hba`）。
4. **口令传输**：
   - OpenBao 以 `password_authentication = scram-sha-256` 在客户端算好 SCRAM 校验值再执行 `ALTER ROLE`；
   - 数据库 `password_encryption = scram-sha-256`；`pg_hba` 网络连接只允许 SCRAM、按角色限定来源地址，本地套接字只允许所有者，IPv6 一律拒绝。
5. **OpenBao 的连接角色 `guling_bao`**：
   - `CREATEROLE`，对四个服务角色有 `ADMIN OPTION`（`INHERIT FALSE, SET FALSE`）。
   - **它在权限上等同于全部服务角色**：可以把服务角色授予自己（带 `SET TRUE`）后 `SET ROLE`，也可以改服务角色口令。OpenBao 被攻破即数据库的应用级访问全部失守。
   - 不能授予 `SUPERUSER` / `BYPASSRLS`，不能影响所有者。
   - 控制：只能从 OpenBao 地址连接；口令由引导以客户端计算的 SCRAM 校验值设置，随即 `rotate-root`，此后只有 OpenBao 知道；`pg_auth_members` 与基线比对（多出任何成员关系即告警、测试失败）。
6. **数据库所有者**：
   - 只允许从 migrate（固定地址）、容器内套接字与（仅本地）dev-ports 登录；
   - compose 用 `POSTGRES_PASSWORD_FILE`；
   - 生产中所有者凭据离线保管，只在迁移窗口取出。

### 最小授权角色（R18）

1. **按服务分角色，授权按实际语句枚举、到列级（选定）**：
   - `guling_dataplane`、`guling_gateway` 由迁移创建；`guling_app` 只给 server；
   - 映射表与指纹函数只给 data-plane（R19 (e)）；
   - data-plane 读不到除 `tool_writes.args / result`（执行所需）外的 L3 列与口令哈希；
   - 步骤 4.2 的 `space_grants`、`break_glass` 对 data-plane 只读且不含理由列。
2. **凭据绑定的行级安全**（data-plane 角色的策略要求有效的会话凭据哈希而不是可自设的 `app.tenant_id`）：可消除 R18 剩余，但每条查询多一次子查询（NFR-PERF-002），并要改造全部 data-plane 仓储。推迟，记入 R18 剩余。

## 决策

- **OpenBao 生产形态**：
  - raft 存储（`baodata`）；TLS 1.3 外部监听，证书由自身 PKI 签发；容器内明文监听只供引导与健康检查；
  - `cluster_address` 为固定地址；文件审计设备（`baoaudit`，轮转与 ≥ 186 天保留）；无 UI；只接 app 网络；
  - Shamir 解封（本地 1/1 自动、生产 3/5 仪式）；
  - 根令牌在生产仪式后吊销；
  - raft 快照 + 离线托管 + 恢复演练。
- **认证**：
  - server、data-plane、模型网关、archiver 各一个 AppRole，地址绑定，`token_no_default_policy`；
  - CA 只给 OpenBao 客户端；
  - 运行时主机不接 OpenBao；连接器默认不接，经部署声明的例外见文末“补充（2026-11-22）”（`connector-lake`，ADR-0032）。
- **KV v2**：
  - 平台密钥在 `platform/`：生产在 OpenBao 内生成，宿主上没有文件；本地从 `.env` / `.generated` 播种（值只经标准输入），这些副本保留为不挂载、不重写的仅本地托管副本；
  - 模型提供方密钥在 `kv/guling/<tenant_id>/models/<名称>`。
- **Transit**：
  - `guling-model-token`（ed25519：server 只能签名，网关只能读公钥）；
  - `guling-audit-checkpoint`（ed25519：archiver 只能签名，server 只能读公钥）；
  - `guling-tenant-<id>`（aes256-gcm96，server 只能新建）。
  - 均 `exportable=false`、`deletion_allowed=false`；服务对配置类操作一律拒绝。
- **数据库**：
  - 静态角色口令轮换（生产 24 小时、本地 30 天，创建时立即轮换）；
  - SCRAM；`pg_hba` 按角色与来源地址，所有者限来源；
  - 列级最小授权。
- **失败即拒绝**：
  - **启动**：任何必需密钥取不到即拒绝启动。
  - **探测**：每 10 秒调用 `sys/health` 与 `lookup-self`：
    - 封存、未初始化、令牌被吊销 → 立即退出；
    - 网络不可达或未知的非 200 状态码 → 最多沿用已取得的值 `SECRETS_MAX_STALENESS`（30–900 秒，默认 300），之后退出（明确的取舍：未知状态不立即致命）。
    - 应急总闸只有 `bao operator seal`；停止 OpenBao 容器不是应急停止。
  - **按次调用**：Transit 签名、模型密钥首次读取失败即拒绝该次操作。
- **文件后端**：
  - `SECRETS_BACKEND` 默认 `openbao`；
  - `NODE_ENV=production` 时文件后端一律拒绝；
  - 其他环境须显式 `GULING_ALLOW_FILE_SECRETS=1`。

## 与路线图的偏离

1. **静态角色口令轮换代替"动态数据库凭据"**：剩余为 ≤ 24 小时的被盗口令窗口（限固定来源地址）。
2. **"非对称令牌"解释为实例模型凭据改 Ed25519**：原意的上下文令牌在 ADR-0010 后已不存在。`MODEL_TOKEN_KEY` 退役，而非"迁入 OpenBao"。
3. **网关可读取全部租户的模型密钥**：网关为全部租户服务，一个 OpenBao 身份不能按请求区分租户。缓解：只读 RLS 下从该实例所属租户的目录行解析出的 `key_ref`，并校验路径前缀。**此偏离已由协调者明确接受（2026-11-15）。**

## 后果

- 正面：
  - server、data-plane、网关、archiver 的容器中只剩地址绑定的 AppRole 引导文件与公开的 CA 证书；server 的运行时主机共享密钥改从 `platform/server/runtime-host` 读取（只有不能访问 OpenBao 的 runtime-dsh 仍挂载该文件）。
  - 每次读取密钥在 OpenBao 审计中有记录；封存成为有效的"总闸"。
  - data-plane 与网关被攻破的影响面收窄到各自的列级授权（R18 缩小、R19 (e) 消除、R10 缩小）。
  - 带 `key_ref` 的模型变为可用；实例模型凭据与检查点签名可轮换。
  - 密钥有受控的备份与演练过的恢复路径。
- 负面 / 代价：
  - OpenBao 成为平台硬依赖：封存或不可达超过上限即全平台不可用，重启须人工解封（生产）。高可用随 8.3。
  - 多一组运维仪式（初始化、解封、根令牌、所有者凭据、轮换、快照）。
  - `guling_bao` 等同于全部服务角色；OpenBao 被攻破即数据库应用级访问失守。
  - 本地 `.env` / `.generated` 为不挂载的明文托管副本（仅本地）；SCRAM 没有通道绑定（数据库连接未加密，R17，4.6）；`glm3_` 仍是无到期的持有者凭据（R11 不变）；OpenBao TLS 私钥、SeaweedFS 证书私钥与 JWT 密钥是宿主卷上的文件。
  - 实例模型凭据格式变化，升级时重启内核实例。
  - 被攻破的服务在被发现前仍可读取它被授权的 KV 密钥；R19 (a) 的"泄露永久"不变。
  - R18 剩余：在各自授权范围内仍可自设 `app.tenant_id` 跨租户读取。
- 不变：
  - 服务令牌格式（Ed25519，私钥来源改为 KV）；
  - 句柄格式与派生（ADR-0019）；
  - OIDC 绑定（主体 HMAC 密钥原值迁入 KV）；
  - 检查点格式（ADR-0023）。

## 对既有 ADR 的修订（本 ADR 接受时写入被修订的 ADR）

- **ADR-0019**："租户密钥"一节中"本地以 `deploy/compose/.env` 为唯一备份源"改为：
  - 句柄主密钥存于 OpenBao `platform/data-plane/handles`，只有 data-plane 的策略可读；
  - 备份为 OpenBao raft 快照 + 解封份额离线托管（ADR-0024）；本地 `.env` 为托管副本。
  - `register_handle_key` 与 `entity_handles` 只授予 `guling_dataplane`，server 无权访问。
  - "4.3 迁移与国密"一节中"把 v1 派生出的 HMAC 密钥导入 OpenBao"改为"主密钥原样迁入 KV；HMAC 密钥导入 Transit 的选项由 ADR-0026（4.3c）评估"。
- **ADR-0020**：
  - 实例模型凭据由 HMAC（`MODEL_TOKEN_KEY`）改为 Transit Ed25519 签名的 `glm3_`，带密钥版本，实例记录 `model_key_version`；`glm_` 一律拒绝。
  - 带 `key_ref` 的目录项由网关按 `key_ref` 从 OpenBao 读取密钥（不再一律 503）。
  - 网关使用专用角色 `guling_gateway`。
  - 对后端的请求禁止跟随重定向。
- **ADR-0023**：
  - 检查点签名私钥由文件（`AUDIT_SIGNING_KEY_FILE`）改为 Transit `guling-audit-checkpoint`（不可导出），签名返回值先以公钥验证；
  - 公钥集合 = Transit 各版本 + 历史公钥包；
  - `guling_archiver` 口令由 OpenBao 静态角色轮换。
  - 检查点格式与 `kid` 计算不变。

## 验证方式

- 规格 019 的验收测试：
  - 认证与策略：AppRole 地址绑定、默认策略缺席、策略矩阵（含 Transit 锁定、租户 KEK 创建限制、运维参数白名单）；
  - 失败即拒绝：封存 / 吊销 / 未初始化即退出、`sys/health` 全状态归类、不可达上限、Transit 签名失败即拒绝启动实例；
  - 数据库：角色授权矩阵（列级）、`guling_bao` 等同性与 `pg_auth_members` 基线、`pg_hba` 来源限制（含 IPv6、所有者）、旧口令失效、轮换期间请求不失败；
  - TLS：CA 不进全局信任。
- 冒烟：
  - 从干净数据卷、4.3a 之前的数据卷各一次 `pnpm stack:up && pnpm stack:smoke`；
  - 封存演练与恢复演练；
  - `docker inspect` 与容器日志扫描包含新增的秘密值（所有者口令、AppRole `secret_id`、解封密钥、根令牌、KV 值）。
- OpenBao 与依赖的功能实测（规格 019 T001）。

## 补充（2026-11-15，ADR-0025）

按 [ADR-0025](0025-tenant-envelope-encryption.md)（列级信封加密，步骤 4.3b，规格 020）修订：

- **策略矩阵**：
  - server 增加 `transit/datakey/plaintext/guling-tenant-*`、`transit/decrypt/guling-tenant-*`、`transit/hmac/guling-tenant-*`（update）；**保留** `transit/keys/+`，能力改为 `["update", "read"]`，仍带本 ADR 的 `allowed_parameters`（`type = aes256-gcm96`）与 `denied_parameters`（`exportable`、`allow_plaintext_backup`、`deletion_allowed`），用于创建 `guling-tenant-<id>` 与 `guling-handles-<id>` 并读取元数据。不得改为 `transit/keys/guling-*-*` 前缀通配：规格 020 T001 实测（O7），同一策略中更具体的通配优先、能力不合并，只读的前缀通配会遮住 `+` 的创建，带 `update` 的前缀通配又会压过公共拒绝片段中 `/rotate`、`/config`、`/trim` 的拒绝；
  - server 对任何 `guling-handles-*` 没有 `decrypt` / `datakey` / `hmac`；
  - data-plane 增加 `transit/decrypt/guling-tenant-*`、`transit/datakey/plaintext/guling-handles-*`、`transit/decrypt/guling-handles-*` 与两类 KEK 的元数据读取（只有 `read`）；
  - `guling-ops` 增加两类 KEK 的 `rewrap`；
  - 新增一次性 AppRole `guling-backfill`（地址绑定回填容器，`secret_id` 24 小时、3 次）：`transit/decrypt/guling-tenant-*`、`transit/keys/guling-tenant-*`（read）、`database/static-creds/guling-backfill`；只在回填窗口内存在。
- **引导**：为每个租户另建句柄 KEK `guling-handles-<id>`（aes256-gcm96、不可导出、`deletion_allowed=false`）。
- **数据库**：一次性角色 `guling_backfill`（常态 `NOLOGIN`，窗口外 `VALID UNTIL` 在过去，窗口内由 `ops_backfill_window` 设为截止时间）及其列级授权；`pg_auth_members` 基线在窗口内多一行（`guling_bao` 对它的 `ADMIN OPTION`）；`pg_hba` 只在窗口内有它的一行；`guling_dataplane` 在窗口内可执行句柄回填函数与 `backfill_audit`。迁移 0020 删除该角色（其他数据库仍持有其权限时保留为 `NOLOGIN` 并告警）。
- **文件后端**：只在 `NODE_ENV` 明确为 `development` 或 `test` 且 `GULING_ALLOW_FILE_SECRETS=1` 时可用；`NODE_ENV` 未设置或为其他值一律视为生产并拒绝（取代"`NODE_ENV=production` 时拒绝"）。

## 修订记录

- 2026-11-15 初稿（proposed）。
- 2026-11-15 按文档审查与安全审查修订：
  - **数据库**：`guling_bao` 改为如实"等同全部服务角色"；数据库所有者限来源与离线保管；创建静态角色时立即轮换、禁止 `skip_import_rotation`。
  - **密钥与备份**：快照、离线托管与恢复演练；本地托管副本例外与生产在 OpenBao 内生成；KV 分 `platform/` 与 `kv/` 两个挂载并拒绝删除 / 销毁。
  - **TLS 与 OpenBao 加固**：CA 只给 OpenBao 客户端；Transit 配置类操作对服务一律拒绝、运维参数白名单、租户 KEK 只能新建；`token_no_default_policy` 与按访问器吊销。
  - **模型凭据与失败处理**：每实例记录模型凭据密钥版本、退役检查、公钥集合整体替换；`sys/health` 全状态归类；文件后端在生产拒绝。
  - 三项路线图偏离；对 ADR-0019 / 0020 / 0023 的修订文本；硬前置 4.5。
- 2026-11-15 按复审修订并接受（accepted）：
  - 本地托管副本统一为"保留、不挂载、不重写"；
  - server 的运行时主机密钥来自 KV；
  - 引导文件地址绑定的前提（去掉 `NET_RAW`）；
  - 未知健康状态码进入宽限期、应急总闸只有封存；
  - SCRAM 无通道绑定与 R11 不变的后果；
  - 网关读全部租户模型密钥的偏离已接受。
- 2026-11-15 实现（步骤 4.3a）中按 T001 实测修订（规格 019 设计修订记录同步）：
  - server 创建租户 KEK 的能力由 `create` 改为 `update`（Transit `keys/:name` 无存在性检查；对已有密钥的写入为空操作，参数只允许 `type=aes256-gcm96`）；
  - OpenBao 2.4 已移除 mlock：容器不需要 `IPC_LOCK`；审计设备只能声明式配置；
  - 对 ADR-0019 / 0020 / 0021 / 0023 的修订已写入各 ADR 的"补充"一节。
- 2026-11-15 按实现审查修订（安全审查 L1 / L2）：运维策略不能写历史审计公钥（`platform/archiver/legacy-audit-keys` 只在根令牌仪式中写入，指纹与切换时间钉住，历史公钥只验证切换前的检查点）；检查点签名密钥的 `config` 只允许 `min_encryption_version`。
- 2026-11-15 写入 ADR-0025 的修订（"补充（2026-11-15，ADR-0025）"一节）；文件后端的条件改为 `NODE_ENV` 明确为 development / test。

## 修订（ADR-0043，规格 038，2026-11-16）

- 新平台密钥：`platform/server/runtime-host-np`、每个插件运行容器 `platform/server/plugin-runner/<id>`、每个监督进程 `platform/server/plugin-supervisor/<id>`（data-plane 副本 `platform/data-plane/plugin-supervisor/<id>`）；由 `stack:up` 生成并播种，读取策略沿用 `platform/data/server/*` 与 `platform/data/data-plane/*`；轮换为替换文件、重新播种并重启对应容器。

## 修订（ADR-0046，2026-11-17，开发阶段接受）

- 按 [ADR-0046](0046-data-plugins-and-data-gateway.md)"对既有 ADR 的修订"写入。原决策正文保留供追溯；新决策随步骤 9.6 实施落地，落地前现有实现的行为不变。Linux / 生产形态的前提见上述 ADR 的"前提"一节。
- ADR-0046：新增每个数据插件安装的数据源凭据路径（按租户，由运维写入，控制台只存引用）与每个数据插件运行器及其监督进程的平台密钥。

## 注记（规格 044，步骤 9.6 实施，2026-11-21）

- 数据源凭据路径 `kv/guling/data-sources/<租户>/<引用>`（字段 `value`）；运维以 `pnpm secrets:data-source put|list` 写入与列出（`guling-ops` 策略只有该路径的 create / update 与元数据 list，没有 read）。
- 运行器 AppRole 策略恰为本租户路径的 read（加令牌自助续期），绑定运行器控制地址，secret-id 文件 0400；server 只读 `kv/metadata/guling/data-sources/*`（核对引用存在，从不读值）。
- 声明令牌密钥对：私钥 `platform/data-plane/claims`，公钥 `platform/server/data-claims-public`。

## 补充（2026-11-22，ADR-0026，步骤 4.3c 第一部分）

按 ADR-0026（规格 021）：软件国密提供方的 KV 路径全部在已有服务子树中、按版本分路径、状态在条目数据中，服务不读 metadata；intl 策略集在第一部分即包含这些路径（每条新模式写出完整能力：server 对列 KEK 与指令 HMAC 密钥为 `["create", "read"]`，data-plane 对列 KEK 只读、对句柄 KEK 为 `["create", "read"]`，网关对 `platform/data/model-gateway/*` 只读）——这些路径在 `intl` 下不被任何代码读写；`deploy/compose/openbao/policies/sm/` 是相对 intl 只做删减的 `sm` 策略集（收回 Transit Ed25519 签名与租户 KEK 的 `datakey` / `hmac`；含 main 新增的数据源凭据路径），由第二部分的切换以根令牌应用，本地栈不加载；`ops_model_key_versions()` 按 `model_key_alg` 返回，`secrets:retire model-token` 只计 `ed25519` 实例。`secrets:init-sm` 与 `sm` 的轮换 / 退役命令在第二部分前拒绝。阶段 9 的包源**不取得**任何 OpenBao 或 Transit 权限（其成员摘要为每进程随机密钥 HMAC，规格 021 T024）。

## 补充（2026-11-22，步骤 4.8，规格 027，ADR-0032）

> 步骤 4.8（规格 027，ADR-0032）起：运行时主机仍不接 OpenBao；连接器默认不接，经部署声明为 OpenBao 客户端的连接器（目前只有 `connector-lake`）例外：它只经 OpenBao 的专用监听访问（compose 中为内部网络 `connsecrets` 上的地址，证书 SAN 为该地址；该网络只有 OpenBao 与此类连接器），AppRole 绑定其 `/32`，策略只读 `platform/data/connector-lake/sources/*` 并继承对 `metadata` / `delete` / `destroy` 的显式拒绝。不可信的连接器（如合成连接器）不加入 `connsecrets`。
>
> 实施核实（规格 027 T008）：OpenBao 2.4 的 tcp 监听没有按路径限制的选项，专用监听同样暴露未认证端点（`sys/unseal`、`sys/init`、`sys/generate-root` 等），以审计设备监控（告警随 4.7，见 R50）。

## 补充（2026-11-22，ADR-0027，步骤 4.4，规格 022）

- 策略：主体 model-gateway，路径模式 `platform/data/model-gateway/*`，能力 `["read"]`（与规格 021 的同一行，已由 4.3c 加入）。
- KV 条目：
  - `platform/model-gateway/peer-public-keys`：数据平面与 server 的服务令牌公钥，字段 `ed25519`、`serverEd25519`（国密另有 `sm2`、`serverSm2`）；由引导写入，轮换后以 `pnpm secrets:peer-keys model-gateway` 更新，网关每 60 秒读取。
  - `platform/model-gateway/backends/<名称>`：平台后端密钥，字段 `api_key`；由 `guling-ops` 写入，网关启动时读取。
  - `platform/model-gateway/canary-seed`：监督哨兵种子（32 字节，字段 `seed`）；由引导在安装时生成，网关启动时读取。
