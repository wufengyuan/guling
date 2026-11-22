---
status: approved (autonomous, 2026-11-15)
spec: 019-openbao-secrets-db-roles
requirements: [REQ-OPS-004, REQ-MOD-001, REQ-MOD-002, NFR-SEC-001, NFR-SEC-002, NFR-SEC-003, NFR-SEC-005]
roadmap-step: 4.3a（拟议，见 docs/06-roadmap/step-4.3-split.md）
---

# OpenBao 生产形态、平台密钥迁入 OpenBao、非对称实例模型凭据与按服务的最小授权数据库角色

## 目标

- REQ-OPS-004 第一部分"生产密钥全部在 KMS"：
  - compose 中 OpenBao 由开发模式改为生产形态；
  - server、data-plane、模型网关、archiver 只以 AppRole 引导凭据向 OpenBao 认证，其余密钥全部从 OpenBao 取得；
  - 生产中密钥在 OpenBao 内生成，宿主上没有副本。本地保留 `.env` 与 `.generated` 作为**仅本地的托管副本**（明文、已忽略、0600 / 0700），是有记录的例外（见 AC4）。
- REQ-MOD-002 注：模型目录中带 `key_ref` 的模型可用。网关按 `key_ref` 读取模型提供方密钥，路径须属于发起请求的实例所属租户。
- 路线图"非对称令牌"：实例模型凭据由 HMAC（`MODEL_TOKEN_KEY`）改为 Transit Ed25519 签名，网关只持公钥。
- R18：data-plane 与模型网关改用各自的最小授权数据库角色（列级），数据库口令由 OpenBao 静态角色定期轮换，SCRAM 认证并按来源地址限制。数据库所有者凭据只允许从 migrate、容器内套接字与（仅本地）dev-ports 使用，生产中离线保管。
- 规格 018 的推迟项：
  - 检查点签名改 Transit；
  - `guling_archiver` 口令与 S3 凭据来自 OpenBao；
  - SeaweedFS 4.53 的 gRPC mTLS 与 volume / filer JWT 签名。
- NFR-SEC-003：OpenBao 封存、令牌被吊销或长时间不可达时，平台拒绝服务，不凭缓存继续使用密钥。
- 可恢复性：raft 快照、离线托管与恢复演练是本步交付物。
- 决策见 [ADR-0024](../../docs/02-architecture/adr/0024-openbao-production-secrets-db-roles.md)；步骤 4.3 的拆分见 [拆分说明](../../docs/06-roadmap/step-4.3-split.md)。
- 本规格不加密业务数据（4.3b，ADR-0025），不涉及国密（4.3c，ADR-0026）。

**硬前置**：

- 步骤 4.2 已合入（迁移 0015、0016）。
- 步骤 4.5（规格 018，迁移 `0017_audit_archive.sql`、archiver、`archive` 网络、SeaweedFS 4.53）已合入。

本规格的迁移为 `0018_service_roles.sql`。

## 与路线图的偏离（三项，同时记入 ADR-0024 与拆分说明）

1. **静态角色口令轮换代替"动态数据库凭据"**：服务角色名固定，口令由 OpenBao 周期轮换（生产 24 小时）。剩余：一份被盗的口令在下一次轮换前（≤ 24 小时）仍可用——但只能从该角色的固定来源地址使用（`pg_hba`）。
2. **"非对称令牌"解释为实例模型凭据改 Ed25519**：原意的"上下文令牌"在 ADR-0010 后已不存在；服务令牌自规格 002 起已是 Ed25519。`MODEL_TOKEN_KEY` 因此退役，而不是"迁入 OpenBao"。
3. **网关可读取全部租户的模型密钥**：网关为所有租户服务，一个 OpenBao 身份不能按请求区分租户。缓解：网关只读取在 RLS 下从**该实例所属租户的目录行**解析出的 `key_ref`，并再校验路径前缀等于该租户；网关被攻破时仍可读取全部租户的模型密钥（登记新风险）。**此偏离已由协调者明确接受（2026-11-15）。**

## 用户故事

- 作为安全负责人，我要求密钥不以文件形式散落在服务器上。每个服务只能拿到它自己用的密钥；拿走某个服务的引导凭据，在别的地址上用不了——除非攻击者能在同一网段伪造该服务的源地址，所以基础设施容器也去掉了 `NET_RAW`。
- 作为运维人员，发现入侵时我执行一次封存（`bao operator seal`），平台立即停止使用一切密钥，直到我们完成处置并解封。
- 作为运维人员，我可以轮换数据库口令、实例模型凭据签名密钥与检查点签名密钥，不必停机。我有一份离线托管的 OpenBao 快照与解封密钥份额，并演练过从它恢复。
- 作为租户管理员，我在控制台为模型登记 `key_ref`；运维把厂商密钥写入 OpenBao 后，这个模型即可使用；密钥不出现在控制台、日志、审计中。
- 作为平台安全审查者，即使 data-plane 被远程代码执行，攻击者也只能动用 data-plane 的授权：读不到 L3 自由文本列与口令哈希，不能改成员、会话、模型目录。server 也不能读写句柄映射表。

## 验收标准

- AC1 OpenBao 生产形态与启动顺序（本地 compose）：
  - **形态**：
    - 不再以 `-dev` 启动；集成存储 raft（数据卷 `baodata`）；
    - 无 UI；`cap_drop: [ALL]`，只补回 `SETUID`、`SETGID`、`KILL`（OpenBao 2.4 已移除 mlock，不需要 `IPC_LOCK`，T001）；只接 app 网络（172.30.10.73）。
    - `cluster_addr = https://172.30.10.73:8202`，监听 `cluster_address = 172.30.10.73:8202`。
  - **两个监听**：
    1. `172.30.10.73:8200`，TLS 1.3，证书由 OpenBao 自身 PKI 签发；
    2. `127.0.0.1:8201`，不加密，只在容器内可达，供引导（`docker compose exec`）与健康检查。
  - **审计设备**：文件审计设备写入数据卷 `baoaudit`（值以 HMAC 记录），在配置文件中以声明式 `audit` 块定义（OpenBao 2.4 拒绝经接口启用审计设备，T001），因此从第一次启动起即生效。日志轮转由 `pnpm stack:up` 以"改名 + SIGHUP"执行（单个文件 ≥ 100 MiB 时）；保留不少于 186 天（NFR-CMP-002，运维文档）。审计设备不可写时 OpenBao 拒绝请求（失败即拒绝，冒烟验证）。
  - **初始化与解封**（仅本地）：未初始化时以 1 份密钥、阈值 1 初始化，解封密钥与初始根令牌写入 `deploy/compose/.generated/openbao/`（0700 / 0600），随后解封；已封存时自动解封。生产按运维文档的 3/5 仪式，以 `-pgp-keys` 让每份解封密钥只以对应保管人的公钥加密输出（初始根令牌同样以 `-root-token-pgp-key` 加密）。
  - **令牌与秘密值的传递**：根令牌、运维令牌与任何秘密值传给 `docker compose exec` 时只经标准输入或容器内 tmpfs 文件，从不出现在环境变量或命令行参数中（AC11 的进程表测试）。
  - **健康检查**：`bao status` 经容器内监听；封存即不健康，依赖它的服务不启动。
  - **启动顺序**：两种数据卷的完整顺序见设计"启动顺序"，`pnpm stack:up` 逐步执行，任一步失败即停止、不启动应用服务。
    - 干净数据卷：`pnpm stack:reset && pnpm stack:up && pnpm stack:smoke` 通过。
    - 4.3a 之前创建的数据卷（含 4.5 的检查点、已有句柄与 SSO 绑定）：`pnpm stack:up && pnpm stack:smoke` 通过，已有句柄可解析，已绑定成员可经 SSO 登录，`.env` 中的旧数据库口令全部失效（AC8）。可复现的做法（T011）：
      1. 检出 4.3a 之前的提交，`pnpm stack:reset && COMPOSE_PROFILES=sso pnpm stack:up`；
      2. 经冒烟或脚本建立若干句柄（合成病历号）与一个 SSO 绑定，并让 archiver 生成至少一个检查点（`--once --cutoff now`）；记录句柄与指纹；
      3. 切换到 4.3a 的提交（不清数据卷），`COMPOSE_PROFILES=sso pnpm stack:up && pnpm stack:smoke`；
      4. 断言第 2 步的句柄可解析、指纹不变、SSO 成员可登录、旧检查点仍可验证。
  - **幂等**：重复运行不改变已有密钥、KV 值、Transit 密钥版本、数据库口令与 AppRole `secret_id`。
- AC2 服务身份：
  - **AppRole**：server、data-plane、模型网关、archiver 各一个。
    - `role_id` 与 `secret_id` 以 compose secret 文件挂载（`OPENBAO_ROLE_ID_FILE`、`OPENBAO_SECRET_ID_FILE`），不进环境变量。
    - `token_no_default_policy=true`：令牌只带本服务策略，策略中显式授予 `auth/token/renew-self`、`auth/token/lookup-self`。
  - **地址绑定**：`secret_id_bound_cidrs` 与 `token_bound_cidrs` 均为该服务在 app 网络上的固定地址 `/32`。从其他地址以同一 `secret_id` 登录、或使用其令牌，一律被拒。由冒烟检查 `approleBindingCheck` 验证：从另一个容器发起。
  - **令牌**：TTL 1 小时、最长 24 小时。剩余 1/3 时续期，到达最长期限前重新登录；登录时日志记录令牌访问器（accessor，非秘密）。
  - **TLS 信任**：OpenBao 的 CA 证书只交给 OpenBao 客户端自己的 TLS 连接（`node:https` 的 `ca` 选项），**不**进入 `NODE_EXTRA_CA_CERTS` 或任何全局信任库。证书校验失败视为不可达。测试：模型网关对外部主机名的请求拒绝由本地 CA 签发的证书。
- AC3 策略（逐条测试，允许与拒绝都测；设计"策略"一节为准）：

  | 主体 | 允许 | 不允许（示例） |
  |---|---|---|
  | server | 读 `platform/data/server/*`、`platform/data/archiver/legacy-audit-keys`；`transit/sign/guling-model-token`；读 `transit/keys/guling-model-token`、`transit/keys/guling-audit-checkpoint`；在 `transit/keys/+` 上只有 `update`（新建 `guling-tenant-<租户 id>`，参数只允许 `type=aes256-gcm96`；对已有密钥的写入为空操作，T001）；`database/static-creds/guling-app` | 任何租户的 `models/*`；data-plane 的密钥；`transit/sign/guling-audit-checkpoint`；已有 Transit 密钥的修改；其他数据库角色 |
  | data-plane | 读 `platform/data/data-plane/*`；`database/static-creds/guling-dataplane` | 模型密钥；OIDC 密钥；任何 Transit 操作 |
  | model-gateway | 读 `kv/data/guling/+/models/*`；读 `transit/keys/guling-model-token`；`database/static-creds/guling-gateway` | `transit/sign/*`；平台 KV；其他数据库角色 |
  | archiver | 读 `platform/data/archiver/*`；`transit/sign/guling-audit-checkpoint`；读 `transit/keys/guling-audit-checkpoint`；`database/static-creds/guling-archiver` | 模型密钥；`transit/sign/guling-model-token` |

  - **服务策略的显式拒绝**：
    - `sys/*`、`auth/*` 写入（`renew-self` / `lookup-self` 除外）；
    - KV 的写入、`delete`、`destroy`、`metadata`；
    - `database/rotate-*`；
    - Transit 的 `keys/*/config`、`keys/*/trim`、`keys/*/rotate`、`keys/*/import*`、`backup/*`、`restore/*`、`export/*`、`wrapping_key`。
  - **租户 KEK 的创建**（为 4.3b 预备，本步只创建、不使用）：server 在创建租户时创建 `transit/keys/guling-tenant-<租户 id>`。
    - 策略为路径 `transit/keys/+`、能力只有 `update`（T001：OpenBao 2.4.4 的 `keys/:name` 没有存在性检查，只有 `create` 时新建也被拒；对已存在密钥的写入不改变密钥，实测 `guling-model-token` 前后一致）；
    - `allowed_parameters` 只允许 `type=aes256-gcm96`（其余任何参数被拒）；
    - `denied_parameters` 拒绝 `exportable`、`allow_plaintext_backup`、`deletion_allowed`；
    - 没有任何能到达 `/config` 的通配路径。
    - 测试：server 不能修改已有密钥（包括 `guling-model-token`）的配置、不能创建可导出密钥、不能 `rotate` / `config` / `trim`；名称不合格式的创建由 server 代码拒绝。
  - **运维策略 `guling-ops`**（只给运维的短期令牌）：
    - 可 `rotate` 指定 Transit 密钥；
    - `transit/keys/+/config` 的 `allowed_parameters` 只有 `min_decryption_version`、`min_encryption_version`，`denied_parameters` 为 `exportable`、`allow_plaintext_backup`、`deletion_allowed`；
    - 可写 `kv/data/guling/+/models/*`，可删除 `kv/metadata/guling/+/models/+`（销毁全部版本）；
    - 可 `database/rotate-role/*`、管理 AppRole `secret_id`；
    - 可 `sys/storage/raft/snapshot`。
    - 上面"服务策略的显式拒绝"只用于四个服务策略，从不加入 `guling-ops`。
- AC4 平台密钥迁入 OpenBao（完整清单见设计"密钥清单"）：
  - **挂载**：平台密钥在独立的 KV v2 挂载 `platform/`；租户模型密钥在 `kv/`（`key_ref` 格式不变）。
  - **生产**：平台密钥由引导在 OpenBao 内生成（`sys/tools/random`）后直接写入 KV，不经过宿主文件。
  - **本地（一条规则）**：
    - 首次引导时从 `deploy/compose/.env` / `.generated/secrets/` 播种，已存在的值永不覆盖。每个值经标准输入传给容器内的 `bao kv put … <字段>=-`，从不进入命令行参数或环境变量。
    - 播种成功后写标记 `.generated/openbao/migrated.json`。
    - 已迁移项在 `.env` 与 `.generated/secrets/` 中的副本**保留**，作为不挂载的仅本地托管副本（服务令牌私钥只存在于 `.generated` 中）；`writeGenerated` 不再重写它们，compose 也不再把它们挂给任何服务。这是文档记录的例外。
  - **服务不再挂载**以下文件（测试解析 compose 文件断言）：
    - `database_url_app`、`server_signing_key`、`data_plane_signing_key`、`handle_master_key`、`model_token_key`、`oidc_*`；
    - server 的 `runtime_host_secret`：server 改从 `platform/server/runtime-host` 读取，只有 runtime-dsh 仍挂载该文件；
    - archiver 的 `audit_signing_key`、`database_url_archiver`、S3 密钥、`server_public_key`、`data_plane_public_key`：archiver 从 `platform/archiver/peer-public-keys` 取得两把服务令牌公钥，用于规格 018 的"审计公钥不得等于服务令牌公钥"检查。
  - **句柄主密钥**：指纹比对照旧（ADR-0019），迁移前后指纹相同。
- AC5 模型提供方密钥（REQ-MOD-002）：
  - **读取**：网关只读取在 RLS 下从该实例所属租户的目录行解析出的 `key_ref`。读取前再校验路径恰为 `kv/guling/<该租户>/models/<名称>`，不符即 503 `key_unavailable`。
  - **缓存**：5 分钟，键为（租户、路径）。
  - **失败**：路径不存在、字段缺失、OpenBao 拒绝或不可达，一律 503 `key_unavailable` 并记 `model.key-unavailable` 告警（只含租户与目录名）。没有 `key_ref` 的路由不受影响。
  - **使用**：只以 `Authorization: Bearer` 发给该目录项的后端。网关对后端的请求一律 `redirect: 'error'`——现有缺陷，本步修复：当前 `apps/model-gateway/src/http.ts` 未设置，带密钥的请求可被重定向到他处。
  - **不泄露**：密钥在日志、审计、计量、错误响应与内核可见的任何内容中出现 0 次（泄漏扫描）。
  - **写入**：运维以 `pnpm secrets:model-key put --tenant <租户代码> --name <名称>` 从标准输入读入，并经标准输入传给容器内的 `bao kv put … apiKey=-`（全程不经命令行参数与环境变量）；server 与控制台不能写入。
  - **删除**：`secrets:model-key delete` 删除该路径的 KV 元数据（销毁全部版本）。测试：删除后网关以 `?version=N` 也读不到任何旧版本。
  - **本地栈**：为演示租户播种一个合成密钥；脚本化模型对该后端校验请求头；冒烟经网关走通一次。
- AC6 实例模型凭据改为非对称签名（规格 013 修订）：
  - **格式**：`glm3_<实例 id>.<模型列表 base64url>.<密钥版本>.<Ed25519 签名 base64url>`，签名对象为 `guling-model-token-v3\0<实例 id>\0<排序去重后逗号连接的模型列表>`。
  - **签发**：
    - server 启动实例时调用 Transit `guling-model-token` 签名，以公钥本地验证返回值后才写入启动计划；
    - 把所用版本写入 `kernel_instances.model_key_version`；
    - 签名失败或验证不符即拒绝启动该实例（建会话 503）。
  - **校验**：
    - 网关的公钥集合每 60 秒**整体替换**为 Transit 当前返回的版本集合（已退役的版本随之消失）；遇未知版本时另外最多每分钟提前刷新一次。
    - 算法由网关固定。
    - 刷新失败时沿用现有集合，受 AC10 的不可达上限约束。
  - **旧格式**：凡以 `glm_` 开头的凭据只按前缀判定为旧格式，一律 401（原因 `legacy-token`），不做任何密码学校验。v2 校验函数与 `MODEL_TOKEN_KEY` 在同一次改动中删除。测试：MAC 有效的 `glm_` 凭据得 401。升级时重启全部内核实例，会话按 2.12 原地恢复。
  - **规范编码**：模型列表与签名两段的 base64url 必须是规范编码。解码后重新编码须与原文逐字节相同，末尾非零填充位一律拒绝（401 `malformed`）。
  - **吊销**：沿用"实例须在运行"（`auth_model_instance`）。R11 不变：`glm3_` 仍是没有到期时间的持有者凭据，同容器的实例可经 `/proc` 读到（4.6 每实例一个 Pod）。
  - **轮换与退役**：
    - `pnpm secrets:rotate model-token` 产生新版本，新实例使用新版本，旧实例照常。
    - `pnpm secrets:retire model-token --below <N>` 在仍有运行中实例的 `model_key_version < N` 时拒绝；否则设置 `min_encryption_version = N` 与 `min_decryption_version = N`。60 秒内网关不再接受旧版本凭据（401）。
    - "运行中"指状态为 `starting`、`ready`、`draining` 的实例（`ops_model_key_versions()`）。该检查需要数据库所有者凭据，因此生产中退役只在运维 / 迁移窗口内、取出离线的所有者凭据后执行（已接受的运维代价，写入运维手册）。
- AC7 检查点签名改 Transit（规格 018 修订）：
  - **签名**：archiver 以 Transit `guling-audit-checkpoint`（ed25519，不可导出）签名，返回值先以公钥本地验证才入库。
  - **格式**：`sig.kid` 仍为公钥 SPKI DER 的 SHA-256 前 16 个十六进制字符；检查点格式与校验工具不变。
  - **公钥**：server 与 archiver 的公钥集合 = Transit 各版本公钥 + `platform/archiver/legacy-audit-keys`。规格 018 的启动校验（禁止与服务令牌公钥相同、`kid` 不重复）照旧。
  - **退役**：`AUDIT_SIGNING_KEY_FILE` 退役；运维文档写明旧私钥文件的销毁步骤，旧公钥永久保留。
  - **签名失败**：本轮该租户不生成检查点，记 `audit.checkpoint-failed`。
- AC8 数据库角色与凭据：
  - **静态角色**：`guling_app`（只给 server）、`guling_dataplane`、`guling_gateway`、`guling_archiver`。
    - 口令由 OpenBao 生成与轮换：生产 24 小时，本地 30 天，测试以 `rotate-role` 强制轮换。
    - 创建静态角色时**立即轮换**；禁止 `skip_import_rotation`（引导拒绝该参数，测试断言）。
    - 测试：引导后 `.env` 中的 `PG_APP_PASSWORD` 与 4.5 设置的 archiver 旧口令连接失败。
    - 服务从 `database/static-creds/<角色>` 取得口令并缓存；新连接用缓存值，`28P01` 时重读一次再试。
    - 轮换不断开已有连接；持续请求下强制轮换，请求失败数为 0。
  - **迁移不碰口令**：重复执行 migrate 不改变任何角色的 SCRAM 校验值（测试比对 `pg_authid.rolpassword`）。
  - **OpenBao 的连接角色 `guling_bao`**：
    - `CREATEROLE`，对四个服务角色有 `ADMIN OPTION`（`INHERIT FALSE, SET FALSE`）。
    - **它在权限上等同于全部服务角色**：可以把服务角色授予自己（带 `SET TRUE`）后 `SET ROLE`，也可以改服务角色口令。测试如实断言这一点，而不是声称它没有数据权限。
    - 不能授予 `SUPERUSER`、`BYPASSRLS`，不能 `ALTER` 所有者（测试）。
    - 控制：只能从 OpenBao 地址连接；口令由引导以客户端计算的 SCRAM 校验值设置，随即 `rotate-root`，此后只有 OpenBao 知道。
    - 监控：`pg_auth_members` 中涉及服务角色的成员关系须与基线完全相同（隔离测试与冒烟检查；多出任何一行即失败）。
  - **SCRAM**：
    - `password_encryption = scram-sha-256`；
    - OpenBao 数据库连接设置 `password_authentication = scram-sha-256`，明文口令不出现在数据库语句与日志中（测试开启语句日志后检查）；
    - 网络连接只允许 `scram-sha-256`，不允许 `trust` / `md5`。
    - 没有通道绑定（数据库连接未加密，4.6）：同网段能伪造地址的中间人可以中继一次认证会话。记入 R17，并以 AC16 去掉 `NET_RAW` 作为缓解。
  - **来源地址（`pg_hba`）**：
    - 每个服务角色只能从其固定地址连接；
    - `guling_owner` 只能从 migrate（固定地址 172.30.10.15）、容器内套接字与（仅本地）dev-ports 连接；`guling_app` 另可从 dev-ports 连接（仅本地，宿主机开发模式）；
    - `guling_bao` 只能从 OpenBao 地址连接；
    - 其余本地套接字连接 `local all all reject`；IPv4 与 IPv6 的其余来源一律 `reject`。
    - 从其他地址连接被拒（隔离测试，含 IPv6）。
  - **所有者凭据**：
    - compose 改用 `POSTGRES_PASSWORD_FILE`；postgres 的环境变量中不再有 `POSTGRES_PASSWORD`、`GULING_APP_PASSWORD`；
    - 生产中所有者凭据离线保管，只在迁移窗口取出；
    - 所有者口令加入 AC11 的扫描集合。
  - **存量数据卷**：角色由迁移幂等创建（不依赖初始化脚本）；初始化脚本只保留扩展。
- AC9 最小授权（R18、R19 (e)、R10）：
  - **授权矩阵**：每个服务角色只有设计"授权矩阵"中列出的表、**列**、函数权限。
    - 隔离测试以各角色逐项断言允许与拒绝；
    - 并断言矩阵之外没有任何授权（比对 `information_schema.column_privileges`、`table_privileges` 与 `pg_proc` 的执行权限）。
  - **data-plane 的列级授权**：只授予它读写的列。它读不到 `sessions.title`、`approvals` 的 `title` / `question` / `options` / `answer`、`space_grants.reason`、`break_glass.reason` / `review_note`、`members.password_hash`（测试逐列断言）。`tool_writes` 的 `args` / `result` 是它执行写操作所需，例外保留。
  - **data-plane 与网关的其他限制**：
    - `guling_dataplane` 对 `space_grants`、`break_glass` 只读（且只读非 L3 列）；
    - 两者都不能执行 `auth_login_lookup`、`auth_web_session`。
  - **server**：`guling_app` 不能读写 `entity_handles`，不能执行 `register_handle_key`。
  - **语句清单**：data-plane、网关、server、archiver 的集成测试分别以各自角色运行并全部通过。
- AC10 失败即拒绝（NFR-SEC-003）：
  - **启动**：任一必需密钥、数据库口令或公钥取不到，服务拒绝启动（非零退出，日志 `secrets.unavailable`，只含路径类别）。
  - **探测**：每 10 秒调用 `sys/health` 与 `auth/token/lookup-self`。`sys/health` 的每个状态码都有明确归类：

    | 状态 | 归类 |
    |---|---|
    | 200（活跃、已解封） | 正常 |
    | 429（备用节点）、473（性能备用） | 正常 |
    | 472、501（未初始化）、503（已封存） | 致命 |
    | 其他任何状态码（含未知的非 200）、网络错误、超时、TLS 失败 | 不可达（进入有上限的宽限期） |

    `lookup-self` 返回 403 → 致命（令牌被吊销）。这是明确的取舍：未知状态码不立即退出，而是计入 `SECRETS_MAX_STALENESS`（30–900 秒）的宽限期。
  - **应急总闸只有封存**：停止或删除 OpenBao 容器**不是**应急停止——服务会在宽限期内继续使用已取得的值。运维文档写明应急时执行 `bao operator seal`。
  - **致命**：服务在 10 秒内退出（日志 `secrets.sealed` / `secrets.revoked` / `secrets.uninitialized`，`level: alert`）；compose 重启后在解封前保持起不来。
  - **不可达**：使用已取得的值，最长 `SECRETS_MAX_STALENESS` 秒（默认 300；取值必须在 30–900 之间，否则拒绝启动），超过即按致命处理。
  - **按次调用失败**：Transit 签名（AC6、AC7）与模型密钥首次读取（AC5）失败时只拒绝该次操作。
  - **测试**：假 OpenBao 注入每一种状态码、403、超时、TLS 失败与错误响应。冒烟在本地栈中封存一次 OpenBao：server、data-plane、网关、archiver 退出且接口不可用；解封后恢复。
- AC11 不泄露（NFR-SEC-002）：
  - **扫描集合**：
    - AppRole `secret_id`、OpenBao 令牌、数据库当前口令（四个服务角色与 `guling_bao` 不可得，以设置时的值代替）、数据库所有者口令；
    - KV 中的全部值、解封密钥与根令牌、SeaweedFS JWT 签名密钥。
  - **扫描位置**：以上值在下列位置出现 0 次：
    - 容器环境变量与 `docker inspect`；
    - 全部容器日志（含 OpenBao 审计设备输出）；
    - 接口响应、审计记录、会话事件；
    - 宿主的进程表（`ps -eo args`）与每个容器的 `/proc/*/cmdline`、`/proc/*/environ`：在 `pnpm stack:up`、`secrets:*` 执行期间并发采样（测试 `cmdline-leak.test.ts`）。
- AC12 SeaweedFS（4.53）的 mTLS 与 JWT（规格 018 推迟项）：
  - **证书**：
    - `security.toml` 为 gRPC 启用 mTLS，证书来自专用签发者 `pki-seaweed/`（与 OpenBao 自身证书的签发者分开），有效期 90 天；
    - 每个 gRPC 段设置 `allowed_commonNames`，只接受 SeaweedFS 自身的通用名。
  - **JWT**：volume 与 filer 的 HTTP 接口启用 JWT 签名（`jwt.signing`、`jwt.filer_signing`），签名密钥存于 `platform/seaweedfs/jwt`，由引导渲染进 `security.toml`。这是宿主文件例外，SeaweedFS 不是 OpenBao 客户端。
  - **续期**：`pnpm stack:up` 在剩余不足 30 天时重签并重启 seaweedfs，archiver 以既有重试跨过重启；生产用 `pnpm secrets:renew seaweedfs`。
  - **声明的范围（准确表述）**：
    - 从 archive 网络上的其他容器（archiver、dev-ports）访问 18333 端口的 gRPC，没有该签发者签发、通用名在允许列表中的客户端证书即被拒。
    - 同容器回环上的组件间 gRPC 同样使用 mTLS，但不增加跨容器防护。
    - S3（8333）仍以 SigV4 认证，不使用 mTLS。
  - **测试**：
    - 无证书与非允许通用名的 gRPC 客户端连接 18333 被拒；
    - 不带 JWT 的 volume 写入被拒；不带 JWT 的 filer HTTP 写入与删除被拒；
    - 归档与对账照常。
- AC13 文件后端与配置：
  - **默认后端**：`SECRETS_BACKEND` 默认 `openbao`。
  - **文件后端的条件**：
    - `NODE_ENV` 不是明确的 `development` 或 `test` 时一律拒绝（未设置视为生产；规格 020 审查修订）；
    - 其他环境须同时设置 `GULING_ALLOW_FILE_SECRETS=1`（取值不是 1 即拒绝启动），生效时启动告警；
    - compose 不设置。
  - **宿主机开发模式**：`pnpm stack:dev-secrets` 以本地运维令牌读取当前数据库口令与所需密钥，写入 `.generated/dev-secrets/`（0700）。
- AC14 轮换操作（`pnpm secrets:*`，使用 15 分钟运维令牌，每项有测试或冒烟步骤）：
  - `rotate db-<角色>`：立即轮换静态角色口令。
  - `rotate model-token | audit-checkpoint`：Transit 新版本。
  - `retire model-token --below <N>`：见 AC6。
  - `rotate approle-<服务>`：
    1. 签发新 `secret_id`；
    2. 销毁旧 `secret_id`（按访问器）；
    3. 列出该角色已签发的令牌访问器并逐个 `revoke-accessor`；
    4. 重建该服务容器。
  - **平台 KV 密钥**：写新版本、重启对应服务，确认后销毁（`destroy`）旧版本。运维文档逐项说明实际上不可轮换的密钥：句柄主密钥、OIDC 主体密钥。
- AC15 快照、托管与恢复（运维可恢复性）：
  - **快照**：`pnpm secrets:snapshot` 以运维令牌执行 raft 快照，写入运维指定目录，并输出 SHA-256。
  - **托管**：运维文档规定快照与解封密钥份额的离线托管（份额分人保管、与快照分开存放）。
  - **恢复演练**（本地自动化，冒烟之外的独立命令 `pnpm secrets:restore-drill`）：
    1. 快照；
    2. 销毁 `baodata`；
    3. 新起 OpenBao、恢复快照、解封；
    4. `pnpm stack:smoke` 通过，句柄与 SSO 绑定照常。
  - **同步**：R19 中"`.env` 为唯一备份"改为"生产以 OpenBao 快照 + 离线托管为备份；本地 `.env` 为托管副本"。

- AC16 基础设施容器去掉 `NET_RAW`：
  - postgres、valkey、seaweedfs、openbao 设置 `cap_drop: [NET_RAW]`（能做到时 `cap_drop: [ALL]` 并只补回必需能力；seaweedfs 在规格 018 已是 `ALL`），使被攻破的基础设施容器不能在网桥上 ARP 欺骗或伪造源地址；
  - 冒烟检查每个容器的有效能力集不含 `NET_RAW`。
  - 这是 AC2 地址绑定与 `pg_hba` 来源限制成立的前提；edge 与 dev-ports 已在规格 015 去掉全部能力。

## 边界情况

- **OpenBao 重启**：重启后处于封存状态，全部服务在 10 秒内退出；本地 `pnpm stack:up` 会自动解封，生产须人工解封。
- **轮换与旧连接**：数据库口令轮换后，旧口令建立的连接继续工作直到被连接池回收（最长 1 小时）。新连接用新口令；缓存尚未刷新时首次认证失败，重读一次。
- **两个 server 副本**：每个副本一个固定地址，AppRole 绑定列出全部地址；4.6 改 Kubernetes 认证。
- **模型密钥被运维删除**：最多 5 分钟后该模型 503；正在进行的请求不受影响。
- **Transit 密钥被误删**：`deletion_allowed=false`，删除被拒；服务策略对 `config` 显式拒绝，不能改回。
- **跨租户 `key_ref`**：数据库约束已拒绝写入；若库被所有者篡改，网关的路径校验仍拒绝（测试直接改库）。
- **审计设备磁盘满**：OpenBao 拒绝请求 → 服务按不可达处理，超过上限退出。
- **时钟**：令牌续期按 OpenBao 返回的剩余期限计算，不依赖本地时钟比较。
- **宿主机开发模式下运行全量服务**：未开启文件后端时拒绝启动，提示改用 compose 或执行 `pnpm stack:dev-secrets`。

## 不做

- **列级信封加密、回填、`guling-sessev-v2`、指令哈希 HMAC**：4.3b（ADR-0025）。本步只创建租户 KEK。
- **国密**：4.3c（ADR-0026）。
- **句柄 HMAC 密钥导入 Transit**（不可导出）：随 4.3c 评估（ADR-0026）。
- **数据库动态角色**：见"与路线图的偏离"第 1 项。
- **运行时主机共享密钥进入 OpenBao**：runtime-dsh 只在 kernel 网络上，不能访问 OpenBao。server 从 KV 读取，运行时主机仍以文件挂载；4.6 以 mTLS 取代。
- **服务之间 mTLS、服务令牌明文传输（R17）、数据库连接 TLS**：4.6。本步以 SCRAM 保证口令不在网络上传输。
- **Kubernetes 认证、OpenBao 高可用**：4.6、8.3。
- **凭据绑定的行级安全**（消除 R18 剩余）：推迟，见设计。
- **控制台写入模型密钥**。

## 修订记录

- 2026-11-15 批准（autonomous）。
- 2026-11-15 实现中按 T001 实测修订（`experiments/openbao-4.3a/`，结果 `experiments/results/openbao-4.3a.json`）：
  - AC1：OpenBao 2.4 已移除 mlock，配置不得含 `disable_mlock`，容器不再需要 `IPC_LOCK`；审计设备只能在配置文件中声明（接口启用被拒），从首次启动即生效。
  - AC3：server 创建租户 KEK 的能力由 `create` 改为 `update`（`keys/:name` 无存在性检查；对已有密钥的写入为空操作）。
  - AC3 / T012：策略矩阵测试位于 `packages/secrets/test/openbao-policies.isolation.test.ts`（规格 020 的路径调整：该位置落入 isolation 项目的 include；原 `test/isolation/` 不在任何 include 内）。
- 2026-11-15 实现审查后补记（与设计修订记录一致）：
  - AC4：生产"在 OpenBao 内生成平台密钥"的引导命令随 4.6 部署工具交付；本步实现本地引导（从本地托管副本播种）。
  - AC8："初始化脚本只保留扩展"改为：扩展 + 无口令、`NOLOGIN` 的 `guling_app` 占位（迁移 0001 起的授权需要该角色存在；属性由 0018 校正，口令只由 OpenBao 设置）。
  - AC8："语句日志中无明文口令"以 T001 实测为证据（`log_statement=all` 下静态角色创建、轮换与 `guling_bao` 设置），不在共享本地栈上开启语句日志。
  - AC11：进程表与容器 `/proc` 并发采样的测试位于 `packages/secrets/test/cmdline-leak.isolation.test.ts`（需要本地栈）。
  - 安全审查 L1 / L2：历史审计公钥钉住并只验证切换前的检查点；检查点签名密钥的运维配置只允许 `min_encryption_version`。
- 2026-11-15 规格 020（步骤 4.3b）的连带修订：AC13 文件后端只在 `NODE_ENV` 明确为 development / test 时可用（未设置视为生产）；AC3 策略矩阵按规格 020 扩展（server 保留 `transit/keys/+`，增加列 DEK 的 `datakey` / `decrypt` / `hmac`；data-plane 的句柄 KEK 权限；`guling-ops` 的 `rewrap`；一次性 AppRole `guling-backfill`），详见设计修订记录。

## 注记（2026-11-22，规格 023，步骤 4.11）

- 按服务授权矩阵增补（迁移 0038）：`handle_disclosures`（`guling_dataplane` select、insert、update `last_at`）、`handle_reveal_budget`（select、insert、update `counted_at`、delete），`guling_app` 无任何权限；`guling_dataplane` 另有 `session_events` 的类型与时间列、`kernel_instances` 的类别与试跑列、`kernel_credentials` 的父会话列的列级 select，以及只读函数 `reveal_data_tool` 的执行权（`packages/db/test/grants.isolation.test.ts`）。
