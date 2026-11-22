---
status: approved (autonomous, 2026-11-15)
spec: 019-openbao-secrets-db-roles
adrs: [ADR-0024, ADR-0019, ADR-0020, ADR-0021, ADR-0023, ADR-0009]
---

# OpenBao 生产形态、平台密钥迁入 OpenBao、非对称实例模型凭据与按服务的最小授权数据库角色 设计

硬前置：步骤 4.2（迁移 0015、0016）与步骤 4.5（规格 018，迁移 `0017_audit_archive.sql`）已合入。本规格迁移为 `0018_service_roles.sql`。

## 现状盘点

| 对象 | 现有实现（文件） | 本规格的用法 |
|---|---|---|
| OpenBao | `deploy/compose/docker-compose.yml` 服务 `openbao`：`openbao/openbao:2.4.4`，`server -dev -dev-listen-address=0.0.0.0:8200`，`BAO_DEV_ROOT_TOKEN_ID=${BAO_ROOT_TOKEN}`，`IPC_LOCK`，app 网络 172.30.10.73，健康检查 HTTP `sys/health`；dev-ports 转发宿主 `127.0.0.1:${BAO_PORT:-18200}`。没有任何应用接入 | raft + TLS + Shamir；双监听；PKI、KV v2（两个挂载）、Transit、AppRole、数据库引擎；dev-ports 不再转发 OpenBao（宿主机经 `docker compose exec` 或 `stack:dev-secrets`） |
| 密钥生成 | `tools/stack/src/env.ts`：`SECRET_KEYS`（含 `BAO_ROOT_TOKEN`，以及**无任何代码使用的** `GULING_TOKEN_SECRET`）、`HANDLE_MASTER_KEY`、`MODEL_TOKEN_KEY`、`SSO_HEX_KEYS`；`writeGenerated` 每次运行都重写 `.generated/secrets/*`（目录 0700、文件 0644）并生成 Ed25519 服务令牌密钥对 | `.env` 为本地托管副本与首次播种源；迁移完成后 `writeGenerated` 不再写已迁移项；删除 `GULING_TOKEN_SECRET`、`MODEL_TOKEN_KEY`、`BAO_ROOT_TOKEN`；不再生成 `PG_APP_PASSWORD`（存量 `.env` 中的值保留但失效） |
| compose secret 挂载 | server：`database_url_app`、`runtime_host_secret`、`server_signing_key`、`data_plane_public_key`、`model_token_key`、`oidc_*`；data-plane：`database_url_app`、`data_plane_signing_key`、`server_public_key`、`handle_master_key`；model-gateway：`database_url_app`、`model_token_key`；connector-synthetic：`data_plane_public_key`；runtime-dsh：`runtime_host_secret`；migrate：`database_url_owner`、`demo_admin_password`；archiver（规格 018）：`database_url_archiver`、`audit_signing_key`、`audit_public_keys`、S3 密钥；postgres：环境变量 `POSTGRES_PASSWORD`、`GULING_APP_PASSWORD` | server / data-plane / 网关 / archiver 只剩 `<服务>_approle_role_id`、`<服务>_approle_secret_id` 与公开的 `openbao_ca`（server 改从 `platform/server/runtime-host` 读取运行时主机密钥，不再挂载；archiver 的服务令牌公钥改从 `platform/archiver/peer-public-keys` 读取）；只有 runtime-dsh 仍挂载 `runtime_host_secret`；postgres 改 `POSTGRES_PASSWORD_FILE` |
| `packages/crypto` | `service-token.ts`（`Ed25519TokenSigner.fromPem`）；`model-token.ts`（`glm_` HMAC-SHA256 v2）；`handles.ts`（方案 1）；`password.ts`（scrypt）；`tokens.ts`。只用 `node:crypto` | 新增 v3 组装与校验；删除 v2 校验与铸造 |
| 数据库角色 | `deploy/compose/postgres/init/01-roles.sh`（只在新数据卷运行）：`guling_app LOGIN PASSWORD '${GULING_APP_PASSWORD}'`；`guling_owner` 为镜像超级用户，从任意 app 网络地址可连。规格 018 迁移 0017 新增 `guling_archiver`，口令由 `stack:up` 设置一次 | 迁移 0018 新增 `guling_dataplane`、`guling_gateway`、`guling_bao`，`guling_app` 改由迁移幂等创建；四个服务角色成为 OpenBao 静态角色；所有者限来源 |
| 连接池 | `packages/db/src/pool.ts`：`new pg.Pool({ connectionString })`（`pg` 8.16.3） | `password: () => Promise<string>`、`28P01` 重读、`maxLifetimeSeconds` |
| L3 未加密列 | `sessions.title`、`session_events.payload`、`approvals.title / question / options / answer`、`tool_writes.args / result`、`space_grants.reason`、`break_glass.reason / review_note` | 不加密（4.3b）；data-plane 的列级授权排除除 `tool_writes.args / result` 外的全部 L3 列 |
| 句柄密钥 | ADR-0019 方案 1：`HANDLE_MASTER_KEY_FILE` → 每租户 HKDF；`register_handle_key` 授予 `guling_app` | 主密钥从 `platform/` 读取，派生与指纹不变；函数与映射表只授予 `guling_dataplane` |
| 模型网关 | `packages/core/src/model-gateway.ts` 遇 `keyRef !== null` 抛 503；`apps/model-gateway/src/http.ts` 对后端的 `fetch` **未设置 `redirect: 'error'`**（现有缺陷） | 按 `key_ref` 读 KV；修复重定向 |
| 实例模型凭据 | 规格 013：`glm_`，`MODEL_TOKEN_KEY_FILE` 同时给 server 与网关；无版本 | `glm3_`（Transit Ed25519）；`kernel_instances.model_key_version` |
| 检查点签名（规格 018） | `AUDIT_SIGNING_KEY_FILE`（Ed25519 PKCS#8，只挂给 archiver）与 `audit_public_keys` | Transit；历史公钥包入 `platform/` |
| SeaweedFS | `chrislusf/seaweedfs:4.53`（规格 018 T001），只接 internal `archive` 网络，组件以 `-ip.bind=127.0.0.1` 绑定回环，18333（S3 gRPC IAM 缓存端口）与 8333 同绑定、无法关闭；gRPC 无 TLS；volume / filer 无 JWT | `security.toml`：gRPC mTLS（专用签发者、`allowed_commonNames`）与 JWT 签名 |

### 密钥清单（全部，4.3a 前后）

"本地托管"指 `deploy/compose/.env` 或 `.generated/` 中的明文副本，只在本地开发存在，是有记录的例外。

| 密钥 | 4.3a 前 | 4.3a 后（生产） | 4.3a 后（本地额外） | 使用者 | 轮换 |
|---|---|---|---|---|---|
| OpenBao 解封密钥份额 | —（开发模式） | 3/5 份额，离线分人保管 | `.generated/openbao/unseal`（1/1） | 运维 | `operator rekey` |
| OpenBao 根令牌 | `.env` `BAO_ROOT_TOKEN` | 仪式后吊销，需要时 `generate-root` | `.generated/openbao/root-token` | 运维（引导） | 每次仪式 |
| OpenBao TLS 私钥 | — | `baodata` 卷中的文件（OpenBao 进程读取；卷即 OpenBao 自身的信任边界） | 同 | openbao | 90 天重签 |
| PKI 根 / 签发者私钥 | — | OpenBao 内部，不可导出 | 同 | openbao | 10 年 / 按需 |
| 运维令牌 | — | `guling-ops` 15 分钟 | 由根令牌临时签发 | 运维命令 | 每次 |
| AppRole `role_id` / `secret_id` | — | 部署工具投递的文件，地址绑定 | `.generated/secrets/<服务>_approle_*` | 四个服务 | `secrets:rotate approle-*` |
| 数据库所有者口令 | `.env` `PG_OWNER_PASSWORD`，postgres 环境变量 | 离线保管，迁移窗口取出 | `.env` + `pg_owner_password` 文件（`POSTGRES_PASSWORD_FILE`） | migrate、引导 | 手动（运维文档） |
| `guling_app` 口令 | `.env` `PG_APP_PASSWORD`，postgres 环境变量 | OpenBao 静态角色 | — | server | 24 小时（本地 30 天） |
| `guling_dataplane` / `guling_gateway` 口令 | — | OpenBao 静态角色 | — | data-plane / 网关 | 同上 |
| `guling_archiver` 口令 | `database_url_archiver` 文件（4.5 设置一次） | OpenBao 静态角色（接管时立即轮换） | — | archiver | 同上 |
| `guling_bao` 口令 | — | 只有 OpenBao 知道（`rotate-root`） | — | openbao | 运维 `rotate-root` |
| 服务令牌私钥（server、data-plane） | `.generated/secrets/*_signing_key` | `platform/` | `.generated` 中原文件：不挂载、`writeGenerated` 不再重写的仅本地托管副本（本地唯一的宿主副本） | server、data-plane | 新密钥对 + 重启双方 |
| 句柄主密钥 | `.env` `HANDLE_MASTER_KEY` + 文件 | `platform/data-plane/handles` | `.env` | data-plane | 不可轮换（ADR-0019） |
| 数据湖分级角色口令（规格 027，步骤 4.8） | — | `platform/connector-lake/sources/<数据源>`（字段 `L1`、`L2`、`L3?`；运维 `pnpm secrets:lake-source put` 写入） | `.env` `LAKE_*_PASSWORD` 与 `.generated/secrets/lake_*`（合成数据湖的所有者与六个角色口令，只给 `lake-synthetic` 初始化） | connector-lake（AppRole 绑定 172.30.71.20/32，只经 `connsecrets` 上的专用监听） | 数据湖方改口令后重写 KV，重启连接器 |
| `MODEL_TOKEN_KEY` | `.env` + 文件 | **退役** | — | — | — |
| `guling-model-token` | — | Transit ed25519，不可导出 | — | server 签名、网关验签 | `secrets:rotate model-token` |
| 审计签名私钥 | `.generated/secrets/audit_signing_key`（4.5） | Transit `guling-audit-checkpoint`；旧文件按运维文档销毁 | 旧文件待销毁 | archiver | `secrets:rotate audit-checkpoint` |
| OIDC 客户端密钥 / 状态密钥 / 主体密钥 | `.env` + 文件 | `platform/server/oidc*` | `.env` | server | 客户端密钥与状态密钥可轮换；主体密钥不可 |
| Keycloak 演示 realm 中的客户端密钥、演示口令 | `.env`、`.generated/keycloak/` | 生产 Keycloak 自管（4.6） | 不变（演示） | keycloak | — |
| 运行时主机共享密钥 | `.env` + 文件 | `platform/server/runtime-host`（server 从 KV 读取，不挂载）；runtime-dsh 仍文件挂载（不能访问 OpenBao） | `.env` | server、runtime-host | 双方同时更新 |
| S3 Admin 密钥 | `.env` `S3_SECRET_KEY` | 运维离线保管（只用于建桶） | `.env`、`s3.json` | 引导 | 手动 |
| archiver S3 密钥 | `.env` `ARCHIVE_S3_SECRET_KEY` + 文件 | `platform/archiver/s3`；SeaweedFS 侧仍需 `s3.json`（宿主文件例外） | `.env` | archiver、seaweedfs | 手动 |
| SeaweedFS JWT 签名密钥 | — | `platform/seaweedfs/jwt`，渲染进 `security.toml`（宿主文件例外） | 同 | seaweedfs | `secrets:renew seaweedfs` |
| SeaweedFS gRPC 证书私钥 | — | `pki-seaweed/` 签发，文件挂载 | 同 | seaweedfs | 90 天 |
| valkey 口令 | `.env` | 当前无应用使用；运维文档登记，接入应用时迁入 | `.env` | — | — |
| 演示管理员口令 | `.env` + 文件（bootstrap） | 生产不使用（首个管理员由仪式创建） | 不变 | migrate | — |
| 模型提供方密钥 | 无（503） | `kv/guling/<tenant>/models/<名称>` | 合成演示值 | 网关 | 运维写新版本 |
| 租户 KEK（4.3b 使用） | — | Transit `guling-tenant-<id>`，不可导出 | — | server 创建 | 4.3b |
| `GULING_TOKEN_SECRET` | `.env`（无人使用） | **删除** | — | — | — |

## 方案

### OpenBao 配置（`deploy/compose/openbao/config.hcl`、`config-bootstrap.hcl`，新文件）

- **存储**：`storage "raft"`，`path = "/openbao/file"`（数据卷 `baodata`；T001：镜像中该目录属 `openbao` 用户，新命名卷继承属主，不需要 `CHOWN`），`node_id = "bao-1"`。
- **外部监听**：`listener "tcp"`，`address = "172.30.10.73:8200"`，`cluster_address = "172.30.10.73:8202"`，`tls_min_version = "tls13"`，证书 `/openbao/file/tls/server.pem` 与 `server-key.pem`（SAN 只有 IP `172.30.10.73`）。
- **容器内监听**：`listener "tcp"`，`address = "127.0.0.1:8201"`，`tls_disable = true`。
- **其他**：`api_addr = "https://172.30.10.73:8200"`，`cluster_addr = "https://172.30.10.73:8202"`，`ui = false`。不写 `disable_mlock`：OpenBao 2.4 已移除 mlock，`disable_mlock = false` 使启动失败（T001）；改为宿主关闭或加密交换分区（运维文档）。
- **审计设备**（两份配置文件中的声明式 `audit "file" "file"` 块；OpenBao 2.4 拒绝经接口启用审计设备，T001）：`file_path = "/openbao/logs/audit.log"`（数据卷 `baoaudit`；镜像目录属 `openbao`），`hmac_accessor = true`。从第一次启动起即生效，早于初始化。
  - 轮转：`pnpm stack:up` 发现文件 ≥ 100 MiB 时改名为带时间戳的文件并向 OpenBao 发 SIGHUP（T001：SIGHUP 后重新打开文件）。
  - 不可写时（T001）：经认证的请求返回 500，而 `sys/health` 仍为 200。服务的 `lookup-self` 探测因此按"不可达"计入宽限期，超过上限退出（规格边界情况"审计设备磁盘满"）。
  - 保留：本地 186 天后删除；生产由运维转存到日志系统（4.7）。
- **`config-bootstrap.hcl`**：只有容器内监听。外部监听的证书尚不存在时 OpenBao 不能以完整配置启动，因此首次使用此配置。
- **健康检查**：`bao status -address=http://127.0.0.1:8201`（封存或未初始化时退出码 2）。
- **容器**：`cap_drop: [ALL]`，只补回 `SETUID`、`SETGID`（入口脚本以 `su-exec` 降为 `openbao` 用户）与 `KILL`（`dumb-init` 转发信号，T001），`SKIP_CHOWN=1`，只读根文件系统 + `/tmp` tmpfs（引导传递令牌的临时目录）。不需要 `IPC_LOCK`（T001）。
- **网络**：dev-ports 不再转发 OpenBao（`DEV_PORTS_TARGETS` 删除该项）；宿主机只经 `docker compose exec` 访问容器内监听。

### 启动顺序（`pnpm stack:up`，`tools/stack/src/openbao.ts` 与 `cli.ts`）

任一步失败即停止，不启动应用服务。

**干净数据卷**：

1. `ensureEnv`：本地托管副本 `.env`（新数据卷不再生成 `PG_APP_PASSWORD`、`MODEL_TOKEN_KEY`、`GULING_TOKEN_SECRET`、`BAO_ROOT_TOKEN`）。
2. `writeGenerated`：只写未迁移项：
   - `pg_owner_password`、`database_url_owner`、`demo_admin_password`、`runtime_host_secret`；
   - `s3.json`；Keycloak realm；
   - 服务令牌密钥对（尚未迁移时）。
3. 启动 postgres（`POSTGRES_PASSWORD_FILE`；初始化脚本只建扩展）至健康。
4. 启动 openbao：外部证书不存在时用 `config-bootstrap.hcl`。审计设备已由配置声明，此后每个操作都有审计。
5. 初始化（1/1）并保存解封密钥与根令牌；解封（`bao write sys/unseal -`，密钥以 JSON 经标准输入传入；`bao operator unseal` 没有终端时拒绝从标准输入读取，T001）。
   - 生产为 3/5，`-pgp-keys` 指定各保管人公钥、`-root-token-pgp-key` 指定仪式负责人公钥，OpenBao 只输出加密后的份额与根令牌。
   - 本步及之后所有 `docker compose exec openbao bao …`：令牌与秘密值只经标准输入（`bao login -` 后以容器内 tmpfs `/tmp/bao-token`（0600）传递令牌，用完即删）或 `<字段>=-` 传递，从不放入命令行参数或 `-e` 环境变量。
6. 确认审计设备在用（`bao audit list`）；不在用即停止。
7. PKI：
   - 挂载 `pki/`（根 CA，ECDSA P-256，10 年，角色 `openbao-server` 只允许 IP SAN `172.30.10.73`）；
   - 挂载 `pki-seaweed/`（独立根，角色只允许通用名 `seaweedfs.internal`，90 天）；
   - 签发 OpenBao 服务端证书并经 `docker compose exec -u openbao` 写入 `baodata` 卷的 `tls/`（私钥经标准输入）；
   - 导出 OpenBao CA 到 `.generated/secrets/openbao_ca`（公开）。
8. 以完整配置重建 openbao 容器；重启后为封存状态，再次解封。
9. 运行 migrate（固定地址 172.30.10.15）：迁移 0001–0018 与 bootstrap。迁移不设置任何口令。
10. 设置 `guling_bao` 口令：在内存中生成随机口令，客户端计算 SCRAM 校验值，经 `docker compose exec postgres psql`（容器内套接字，所有者）执行 `alter role guling_bao login password '<校验值>'`。
11. 数据库引擎：
    1. `database/config/guling`（`guling_bao` 与上一步口令，`password_authentication=scram-sha-256`，`verify_connection=true`，`allowed_roles` 为四个静态角色）；
    2. `rotate-root`；
    3. 创建四个静态角色（立即轮换；请求中含 `skip_import_rotation` 即中止）。
12. KV：
    - 挂载 `platform/`（KV v2，`max_versions=5`）与 `kv/`（KV v2）；
    - 本地从 `.env` / `.generated` 播种平台密钥（只写不存在的路径）：每个值以 `docker compose exec -T openbao bao kv put <路径> <字段>=-` 经标准输入传入，一次一个字段（多字段路径用 `kv patch`）；生产以 `sys/tools/random` 在 OpenBao 内生成，不经过宿主；
    - archiver 的 `peer-public-keys`（server 与 data-plane 的服务令牌公钥，供规格 018 的"审计公钥不得等于服务令牌公钥"检查）；
    - 演示租户的合成模型密钥（租户 id 取自第 9 步的 bootstrap）。
13. Transit：
    - `guling-model-token`、`guling-audit-checkpoint`（ed25519，`exportable=false`），`deletion_allowed=false`；
    - 为每个已有租户创建 `guling-tenant-<id>`（aes256-gcm96，供 4.3b）。
14. 策略与 AppRole：
    - 写策略文件；
    - 每个服务一个角色（`token_no_default_policy=true`、地址绑定）；
    - 写 `role_id` / `secret_id` 文件（已存在则不重签）。
15. SeaweedFS：
    - 签发 gRPC 证书；
    - 生成 JWT 密钥入 `platform/seaweedfs/jwt`；
    - 渲染 `.generated/seaweedfs/security.toml`。
16. 写迁移标记 `.generated/openbao/migrated.json`。已迁移项在 `.env` 与 `.generated/secrets/` 中的副本**保留**，作为不挂载的仅本地托管副本（服务令牌私钥只存在于此）；此后 `writeGenerated` 不再重写它们，compose 不再挂载它们。
17. 启动其余服务（seaweedfs、archiver、model-gateway、data-plane、server、runtime、edge、dev-ports、keycloak）。各服务依赖 openbao 健康。
18. 归档桶（规格 018）；打印指纹。

**4.3a 之前创建的数据卷**（postgres 已有 `guling_app`（`.env` 口令）、`guling_archiver`（4.5 设置的口令）、检查点、句柄与 SSO 绑定；OpenBao 为开发模式，无持久数据）：

- 第 3 步：postgres 已初始化，初始化脚本不运行。compose 改为 `POSTGRES_PASSWORD_FILE` 不影响已有所有者口令（它只在初始化时使用）。
- 第 4–8 步：`baodata` 为新卷，同干净数据卷。
- 第 9 步：迁移 0018 幂等创建缺失的角色，确认 `guling_app` 与 `guling_archiver` 的属性，并执行授权与收回。
- 第 11 步：创建静态角色时立即轮换，`.env` 的 `PG_APP_PASSWORD` 与 archiver 旧口令即刻失效（AC8 测试）。
- 第 12 步：从现有 `.env` / `.generated` 播种，句柄主密钥与 OIDC 主体密钥原值不变，因此句柄指纹与 SSO 绑定不变。
  - 审计签名：旧公钥写入 `platform/archiver/legacy-audit-keys`；旧私钥文件不再挂载，由运维按文档销毁（本地 `stack:up` 打印提示，不自动删除）。
- 第 17 步：内核实例全部以 `glm3_` 重新启动（server 启动对账发现 `model_key_version` 为空的实例即重启）。会话按 2.12 原地恢复。

**已是 4.3a 的数据卷**：各步幂等；已初始化则跳过第 5 步，已封存则只解封；证书剩余不足 30 天才重签。

**生产**：顺序相同，差别如下：

- 第 5 步为 3/5 仪式；
- 第 7 步的证书可由客户 PKI 的中间 CA 提供；
- 第 12 步在 OpenBao 内生成；
- 完成后吊销根令牌，所有者凭据收回离线保管；
- 引导以 `pnpm secrets:bootstrap --bao-addr … --token-file …` 运行（经外部 TLS 监听，信任 `--ca-file`）。

### 策略（`deploy/compose/openbao/policies/*.hcl`，新文件）

- **公共片段**（只用于四个服务策略，从不加入 `guling-ops`）：
  - 允许 `auth/token/renew-self`（update）、`auth/token/lookup-self`（read）；
  - 显式 `deny` 以下路径：
    - `sys/*`；
    - `auth/*`（以上两项除外）；
    - `platform/destroy/*`、`platform/delete/*`、`platform/metadata/*`；
    - `kv/destroy/*`、`kv/delete/*`、`kv/metadata/*`；
    - `transit/keys/+/config`、`transit/keys/+/trim`、`transit/keys/+/rotate`、`transit/keys/+/import`、`transit/keys/+/import_version`；
    - `transit/backup/*`、`transit/restore/*`、`transit/export/*`、`transit/wrapping_key`；
    - `database/rotate-*`、`database/config/*`、`database/static-roles/*`。
- **guling-server**：
  - read：`platform/data/server/*`、`platform/data/archiver/legacy-audit-keys`、`transit/keys/guling-model-token`、`transit/keys/guling-audit-checkpoint`、`database/static-creds/guling-app`；
  - update：`transit/sign/guling-model-token`；
  - `transit/keys/+`：`capabilities = ["update"]`，`allowed_parameters = { "type" = ["aes256-gcm96"] }`，`denied_parameters = { "exportable" = [], "allow_plaintext_backup" = [], "deletion_allowed" = [] }`（见下"`update` 的语义"）。
  - 两个读路径 `transit/keys/guling-model-token`、`transit/keys/guling-audit-checkpoint` 是精确路径，优先于 `+`（T001：更具体的路径胜出、能力不合并），因此 server 对这两把密钥的写入被拒。
- **guling-data-plane**：read `platform/data/data-plane/*`、`database/static-creds/guling-dataplane`。
- **guling-model-gateway**：read `kv/data/guling/+/models/+`、`transit/keys/guling-model-token`、`database/static-creds/guling-gateway`。
- **guling-archiver**：
  - read：`platform/data/archiver/*`（含 `s3`、`legacy-audit-keys`、`peer-public-keys`）、`transit/keys/guling-audit-checkpoint`、`database/static-creds/guling-archiver`；
  - update：`transit/sign/guling-audit-checkpoint`。
- **guling-ops**：
  - `transit/keys/+/rotate`（update）；
  - `transit/keys/+/config`（update，`allowed_parameters = { "min_decryption_version" = [], "min_encryption_version" = [] }`，`denied_parameters` 同上）；
  - `kv/data/guling/+/models/+`（create、update、read）、`kv/destroy/guling/+/models/+`、`kv/metadata/guling/+/models/+`（delete：`secrets:model-key delete` 销毁全部版本）；
  - `platform/data/*`（create、update）、`platform/destroy/*`；
  - `database/rotate-role/*`；
  - `auth/approle/role/+/secret-id`、`auth/approle/role/+/secret-id-accessor/destroy`、`auth/token/accessors`（list，带 `sudo`）、`auth/token/lookup-accessor`、`auth/token/revoke-accessor`；
  - `sys/storage/raft/snapshot`（read）。
  - 没有 `sys/policies`、`sys/mounts`、`auth/approle/role/+`（角色定义）的写权限——这些只在仪式中以根令牌修改。
- **`update` 的语义**（T001 实测，原设计的 `create` 不成立）：
  - OpenBao 2.4.4 的 Transit `keys/:name` 没有存在性检查：只有 `create` 时连新建也被拒（403），新建需要 `update`。
  - 对已存在密钥的 `POST keys/:name` 是空操作：返回 200 与密钥信息，密钥不变（实测 ed25519 的 `guling-model-token` 在以 `type=aes256-gcm96` 写入前后完全一致）。
  - `allowed_parameters` 只列 `type`：其余任何参数（`derived`、`exportable`、`auto_rotate_period` 等）被拒；`+` 只匹配一段，`/config`、`/rotate`、`/trim` 不可达。
  - 因此"server 不能改变已有密钥"仍成立，租户 KEK 的创建可以留在租户创建流程中且幂等；测试断言写入前后密钥信息相同。

### 客户端（`packages/secrets`，新工作区包）

- **为什么是新包**：四个应用都需要；core 只依赖端口；`packages/crypto` 保持纯算法。依赖方向 `apps/* → packages/secrets`；dependency-cruiser 规则禁止 core 引用它。不引入第三方依赖。
- **端口**（定义在 core）：
  - `SecretSource.read(path, field)`；
  - `TransitSigner.sign(key, bytes) → { version, signature }`；
  - `TransitKeys.publicKeys(key) → Map<version, Buffer>`、`TransitKeys.createTenantKey(tenantId)`；
  - `DbPassword.current(role)` / `refresh(role)`；
  - `SecretsHealth.onFatal(cb)`。
- **`OpenBaoClient`**：
  - **传输**：基于 `node:https`（不是全局 `fetch`）。
    - `ca` 选项只含 OpenBao CA，`minVersion: 'TLSv1.3'`，证书须对 `172.30.10.73` 有效；
    - CA 不进入 `NODE_EXTRA_CA_CERTS` 或任何全局信任库，服务对外的 HTTPS 请求（模型网关到云端后端）只信任系统 CA；
    - 每个请求 5 秒超时；不跟随重定向（3xx 视为错误）；响应体上限 64 KiB。
  - **接口**：
    - 认证：`auth/approle/login`、`auth/token/renew-self`、`auth/token/lookup-self`；
    - 读取：`platform/data/*`、`kv/data/*`、`database/static-creds/*`；
    - Transit：`transit/sign/*`（`input` base64）、`transit/keys/*`（GET 公钥；server 另有 POST 创建租户 KEK）；
    - 健康：`sys/health`。
  - 错误只记状态码与类别，不记请求或响应体。
- **令牌**：按剩余 TTL 的 2/3 续期；续期或 `lookup-self` 返回 403 → 致命；到达最长期限前重新登录。登录后日志记录令牌访问器。
- **健康探测**：每 10 秒 `sys/health` + `lookup-self`，按规格 AC10 的表归类。明确的取舍：未知的非 200 状态码不立即致命，与网络错误一样进入有上限的宽限期；计时超过 `SECRETS_MAX_STALENESS`（30–900 秒）→ 致命。
- **配置校验**：
  - `SECRETS_BACKEND` 默认 `openbao`；
  - `SECRETS_MAX_STALENESS` 必须是 30–900 之间的整数，否则拒绝启动；
  - `NODE_ENV` 不是明确的 `development` 或 `test` 时 `file` 一律拒绝（未设置视为生产）；另需 `GULING_ALLOW_FILE_SECRETS=1`（规格 020 审查修订）。
- **致命处理**：组合根注册的 `onFatal` 记 `level: alert` 日志后 `process.exit(75)`。不尝试优雅排空：拿不准就停。
- **缓存**：
  - 启动读取的密钥常驻内存；
  - 模型密钥按（租户、路径）缓存 5 分钟；
  - 数据库口令缓存，`refresh` 时重读；
  - Transit 公钥集合每 60 秒整体替换，遇未知版本另外最多每分钟提前刷新一次。
- **`FileSecretSource`**：路径映射到 `SECRETS_DIR/<路径以 __ 连接>/<字段>`；`TransitSigner` 的文件实现以本地 Ed25519 PEM 签名（宿主机开发与单元测试）。
- **测试替身** `packages/secrets/test/fake-openbao.ts`：进程内 HTTPS 服务（测试自签 CA），可注入每种 `sys/health` 状态码、403、延迟、TLS 失败、错误响应、地址拒绝与 3xx。

### 各服务的接线（组合根）

- **server**（`apps/server/src/main.ts`、`composition.ts`、`config.ts`）：
  - **启动读取**（全部来自 KV，不挂载文件）：服务令牌私钥、data-plane 公钥、OIDC `clientSecretRef`（替代 `clientSecretFile`，格式 `platform:server/oidc/<租户代码>#clientSecret`）、OIDC 状态与主体密钥、运行时主机密钥（`platform/server/runtime-host`）、审计公钥（Transit + 历史包）。
  - **数据库**：`password` 函数 → `DbPassword.current('guling-app')`。
  - **实例启动**：经 `TransitSigner` 签发 `glm3_`，写 `kernel_instances.model_key_version`。
  - **启动对账**：`model_key_version` 为空的运行中实例（4.3a 之前启动）一律重启。
  - **租户创建**：在同一业务流程中调用 `TransitKeys.createTenantKey`。失败即租户创建失败（503，审计照常）；名称由代码以 `guling-tenant-<小写 uuid>` 构造并校验。
  - **删除**：`MODEL_TOKEN_KEY_FILE`、`*_SIGNING_KEY_FILE`、`OIDC_*_KEY_FILE`、`DATABASE_URL_APP_FILE` 只在文件后端下有效。
- **data-plane**（`apps/data-plane/src/main.ts`、`composition.ts`）：
  - 读取句柄主密钥（`parseHandleMasterKey` 不变）、服务令牌私钥、server 公钥；角色 `guling-dataplane`。
  - 组合根只构造 data-plane 实际需要的仓储与只读方法（T002 的语句清单决定）。不再为 data-plane 构造带写权限的租户管理仓储；`select` 全部写出列名。
- **model-gateway**（`apps/model-gateway/src/main.ts`、`http.ts`）：
  - **公钥**：`guling-model-token` 的公钥集合；角色 `guling-gateway`。
  - **`ModelKeySource` 端口**（`packages/core/src/model-gateway.ts`）：路由在 RLS 下按实例所属租户读出目录行，`keyRef` 非空时以（该租户、`keyRef`）取密钥；路径前缀不等于该租户即 503。
  - **后端请求**：`fetch` 一律 `redirect: 'error'`（修复现有缺陷），密钥只在 `Authorization` 头，不写入任何日志字段。
- **archiver**（规格 018 的 `apps/server/src/archiver-main.ts`）：
  - `CheckpointSigner` 的 Transit 实现：签名后以公钥本地验证；
  - `CheckpointKeys` = Transit 公钥 + 历史包；
  - S3 凭据来自 `platform/archiver/s3`；server 与 data-plane 的服务令牌公钥来自 `platform/archiver/peer-public-keys`（不再挂载公钥文件）；角色 `guling-archiver`。

### 实例模型凭据 v3（`packages/crypto/src/model-token.ts`）

- **铸造** `mintModelTokenV3(sign, verifyKey, instanceId, models)`：
  1. 规范化模型列表；
  2. 组装签名对象 `guling-model-token-v3\0<id>\0<list>`；
  3. 调用注入的 `sign`（Transit），以对应版本公钥验证返回值；
  4. 输出 `glm3_<id>.<b64url(list)>.<version>.<b64url(sig)>`。
- **校验** `verifyModelTokenV3(keys, token)`：
  - 正则 `^glm3_([a-z0-9][a-z0-9-]{2,62})\.([A-Za-z0-9_-]{1,400})\.([1-9][0-9]{0,5})\.([A-Za-z0-9_-]{86})$`；
  - 版本须在当前公钥集合中；`crypto.verify(null, …)`；
  - 模型 id 格式与数量限制同 v2。
- **前缀分类**：
  - `glm_` 开头 → `legacy-token`（401），不解析、不校验；
  - 其他非 `glm3_` → `malformed`（401）。
  - **规范 base64url**：模型列表与签名两段解码后重新编码，须与原文逐字节相同（拒绝非零的末尾填充位与任何非规范写法），否则 `malformed`。
  - R11 不变：`glm3_` 仍是没有到期时间的持有者凭据。
  - v2 的 `mintModelToken` / `verifyModelToken` 与 `MODEL_TOKEN_KEY` 在同一次改动中删除。
- **Transit 返回值**：`vault:v<N>:<base64>` 解析出版本与 64 字节签名，与 `node:crypto` 的 Ed25519 验签互通（T001 通过；公钥为 32 字节原始值的 base64，前置 SPKI 头 `302a300506032b6570032100` 后导入）。
- **最低版本**（T001）：设置 `min_decryption_version = N` 后 `GET transit/keys/<名称>` 只列出 ≥ N 的版本，因此网关"整体替换"公钥集合即自然去掉已退役版本，不需要另行过滤；以低于 `min_encryption_version` 的 `key_version` 签名返回错误，默认以最新版本签名。
- **退役**：`secrets:retire model-token --below N`：
  0. 只在运维 / 迁移窗口内执行：需要取出离线保管的数据库所有者凭据（已接受的运维代价，写入运维手册）；
  1. 以所有者连接执行 `select min(model_key_version) from ops_model_key_versions()`（security definer，跨租户只返回版本，迁移 0018 新增，只授予所有者）；
  2. 存在小于 N 的运行中实例即拒绝；
  3. 否则设置 `min_encryption_version = N`、`min_decryption_version = N`。

### 数据库口令与连接

- **`Database` 构造参数**：`{ appUrl, password?: () => Promise<string>, onAuthFailure?: () => Promise<void> }`。
  - `pg.Pool` 每新建连接调用 `password()`；
  - 认证返回 `28P01` 时调用 `onAuthFailure`（`DbPassword.refresh`）后重试一次，仍失败即抛错（请求 503）。
- **池参数**：`idleTimeoutMillis` 30 秒，`maxLifetimeSeconds` 3600。
- **`pg_hba.conf`**（`deploy/compose/postgres/pg_hba.conf`，新文件；postgres 以 `-c hba_file=/etc/postgresql/pg_hba.conf -c password_encryption=scram-sha-256` 启动）：

  ```
  local   all    guling_owner                       trust          # 仅容器内套接字：初始化、pg_isready、引导第 10 步
  local   all    all                                reject
  host    guling guling_owner       172.30.10.15/32 scram-sha-256  # migrate
  host    guling guling_owner       172.30.10.80/32 scram-sha-256  # dev-ports，仅本地
  host    guling guling_app         172.30.10.20/32 scram-sha-256
  host    guling guling_app         172.30.10.80/32 scram-sha-256  # dev-ports，仅本地
  host    guling guling_dataplane   172.30.10.30/32 scram-sha-256
  host    guling guling_gateway     172.30.10.60/32 scram-sha-256
  host    guling guling_archiver    172.30.10.25/32 scram-sha-256
  host    guling guling_bao         172.30.10.73/32 scram-sha-256
  host    all    all                0.0.0.0/0       reject
  host    all    all                ::/0            reject
  ```

  - 容器内套接字的 `trust` 只对所有者，只在容器内可达（进入 postgres 容器已等于拥有数据目录）。
  - 生产的单机 compose 覆盖文件（4.6）去掉两条 dev-ports 行。
- **compose**：
  - postgres：`POSTGRES_PASSWORD_FILE=/run/secrets/pg_owner_password`，删除 `POSTGRES_PASSWORD`、`GULING_APP_PASSWORD`；
  - migrate：固定地址 172.30.10.15；
  - postgres、valkey、seaweedfs、openbao：`cap_drop: [ALL]` 并只补回必需能力（T001 实测）：
    - postgres：`CHOWN`、`SETUID`、`SETGID`、`DAC_OVERRIDE`（新卷初始化与重启均通过；`FOWNER` 不需要，缺 `DAC_OVERRIDE` 即失败；`CHOWN` 只为存量卷属主修正保留）；
    - openbao：`SETUID`、`SETGID`、`KILL`（`dumb-init` 向降权后的进程转发信号需要 `KILL`，否则 `docker stop` 只能等超时后强杀）；
    - valkey：`SETUID`、`SETGID`、`KILL`（`tini` 转发信号）、`DAC_READ_SEARCH`（入口脚本遍历 `appendonlydir`）；seaweedfs 已是 `ALL`。
    地址绑定与 `pg_hba` 来源限制以源地址不可伪造为前提（规格 AC16）；
  - 初始化脚本 `01-roles.sh` 改名 `01-extensions.sh`：扩展，以及无口令、`NOLOGIN` 的 `guling_app` 占位（实现偏离：迁移 0001 起的授权需要该角色存在；属性由 0018 校正，口令只由 OpenBao 设置）。
- **生产所有者凭据**：离线保管；只在迁移窗口以文件提供给 migrate，窗口结束即删除；运维文档写明。

### SeaweedFS 4.53：gRPC mTLS 与 JWT

- **`security.toml`**（`.generated/seaweedfs/`，只读挂载）：
  - `[grpc] ca` = `pki-seaweed/` 的根证书；
  - `[grpc.master]`、`[grpc.volume]`、`[grpc.filer]`、`[grpc.s3]`、`[grpc.client]`：同一张通用名 `seaweedfs.internal` 的证书与私钥；每段 `allowed_commonNames = "seaweedfs.internal"`；
  - `[jwt.signing] key`、`[jwt.filer_signing] key`：来自 `platform/seaweedfs/jwt`，并设置 `expires_after_seconds = 10`。
- **准确的保护范围**：
  - 跨容器可达的 gRPC 只有 18333：没有 `pki-seaweed/` 签发、通用名为 `seaweedfs.internal` 的客户端证书即握手失败。
  - 回环上的组件间 gRPC 也走 mTLS，但不增加跨容器防护。
  - volume / filer 的 HTTP 只绑定回环（规格 018），JWT 是第二道检查。
  - S3（8333）仍是 SigV4。
- **续期**：`pnpm stack:up` 在剩余 < 30 天时重签并 `docker compose restart seaweedfs`；生产用 `pnpm secrets:renew seaweedfs`（同样步骤，运维文档）。archiver 的 S3 请求已有重试，探针缓存不受影响。
- **私钥位置**：SeaweedFS 证书私钥与 JWT 密钥是宿主文件（SeaweedFS 不是 OpenBao 客户端）——记入密钥清单的例外。
- **T001**：确认 4.53 的 `security.toml` 键名、`allowed_commonNames` 与 JWT 设置的实际行为，不符即修订本节。

### 运维命令（`tools/stack/src/secrets-cli.ts`，`pnpm secrets:*`）

- **轮换**：`secrets:rotate db-<角色> | model-token | audit-checkpoint | approle-<服务>`。
  - `approle-<服务>` 的步骤：
    1. 签发新 `secret_id` 写文件；
    2. 按访问器销毁旧 `secret_id`；
    3. `auth/token/accessors` 逐个 `lookup-accessor` 取得 `meta.role_name` 等于该角色的令牌并 `revoke-accessor`；
    4. 重建该服务容器。
- **退役**：`secrets:retire model-token --below N`（见上）；`secrets:retire audit-checkpoint --below N` 只设置 `min_encryption_version`（旧检查点须永远可验证）。
- **模型密钥**：`secrets:model-key put|delete --tenant <代码> --name <名称>`。
  - `put` 从标准输入读入，再经标准输入传给容器内 `bao kv put … apiKey=-`；写入后打印路径，不回显值。
  - `delete` 删除该路径的 KV 元数据（销毁全部版本）；测试断言之后以 `?version=N` 读取任何旧版本都失败。
- **平台密钥**：`secrets:platform put <路径> <字段>`（标准输入）；`--destroy-old` 在确认后销毁旧版本。
- **备份与恢复**：
  - `secrets:snapshot --out <目录>`：raft 快照，输出 SHA-256；
  - `secrets:restore-drill`：仅本地，见规格 AC15。
- **证书续期**：`secrets:renew seaweedfs | openbao`。
- **开发模式口令**：`stack:dev-secrets`。
- **令牌**：本地由根令牌临时签发 15 分钟 `guling-ops` 令牌；生产由运维以自己的 OpenBao 身份登录（运维文档）。

## 接口改动

- `docs/04-api/openapi/model-gateway.yaml`：`key_unavailable` 描述改为"模型密钥不可用（OpenBao 中不存在、不可读或路径不属于本租户）"；401 原因增加 `legacy-token`。
- `docs/04-api/openapi/internal.yaml`：租户创建的 503 说明增加"租户密钥创建失败"。
- **内部配置**：`OIDC_PROVIDERS` 增加 `clientSecretRef`（文件后端仍接受 `clientSecretFile`），配置校验同步（规格 016 AC8 修订）。
- **运行时启动计划**：模型凭据字段值格式改变（`glm3_`），字段名不变；`packages/kernel-port` 不受影响。
- 随后 `pnpm gen:contracts`。

## 数据改动

迁移 `0018_service_roles.sql`（在规格 018 的 `0017_audit_archive.sql` 之后），随后 `pnpm db:docs`。

### 新增列

| 表 | 列 | 定义 | 注释（数据级别） |
|---|---|---|---|
| `kernel_instances` | `model_key_version` | `integer check (model_key_version is null or model_key_version > 0)` | `L1 加密:否 实例模型凭据所用的 Transit 签名密钥版本（规格 019；为空表示 4.3a 之前启动、须重启）` |

`guling_app` 获得该列的 `update` 权限（列级）。RLS 不变。

### 角色（幂等 `do` 块）

- `guling_app`：缺失则创建 `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT`，无口令；已存在则只校正属性，不触碰口令。
- `guling_dataplane`、`guling_gateway`：同上。
- `guling_bao`：`LOGIN NOSUPERUSER NOCREATEDB CREATEROLE NOBYPASSRLS NOINHERIT`，无口令（由引导第 10 步设置）。
  - `grant guling_app, guling_dataplane, guling_gateway, guling_archiver to guling_bao with admin option, inherit false, set false`（PostgreSQL 16+ 语法）；
  - 不授予任何表、函数权限。
- **`guling_bao` 的真实权限**：`ADMIN OPTION` 允许它把这些角色再授予自己（`with set true`）后 `SET ROLE`，也可以改它们的口令——它等同于全部服务角色。控制在于来源地址（只有 OpenBao）与口令只有 OpenBao 知道，以及对 `pg_auth_members` 的基线检查（规格 AC8）。
- `guling_archiver`：由 0017 创建，本迁移校正属性。
- 全部：`grant connect on database guling`；`alter role … set search_path = public`。
- **迁移不读取、不设置、不改写任何口令**（测试：重复执行迁移前后 `pg_authid.rolpassword` 相同）。

### 函数

- `ops_model_key_versions() returns table (model_key_version integer)`：`security definer`、`stable`，返回状态为 `starting`、`ready`、`draining` 的实例的版本；`revoke execute from public`，不授予任何服务角色（只有所有者执行）。

### 授权矩阵

T002 以语句清单测试为准：发现矩阵外的实际需要时回到本设计修订，不在实现中临时追加授权。列级授权写出列名。

| 对象 | `guling_app`（server） | `guling_dataplane` | `guling_gateway` | `guling_archiver`（0017） |
|---|---|---|---|---|
| `tenants` | 不变 | select (`id, code, status, egress_allowed`) | — | 不变 |
| `members` | 不变 | select (`id, tenant_id, login, display_name, tenant_roles, platform_admin, status, sso_enabled`)——不含 `password_hash` 与 SSO 绑定列（`idp_issuer`、`idp_subject_hmac`）；`sso_enabled` 为布尔标记（T002：`PgTenancyRepo.getMember` 读取） | — | — |
| `spaces` | 不变 | select (`id, tenant_id, name, status, config, config_revision`) | — | — |
| `space_members` | 不变 | select | — | — |
| `space_grants` | 不变 | select（除 `reason` 外的全部列） | — | — |
| `break_glass` | 不变 | select（除 `reason`、`review_note` 外的全部列） | — | — |
| `sessions` | 不变 | select（除 `title` 外的全部列） | — | 不变 |
| `approvals` | 不变 | select (`id, tenant_id, session_id, space_id, member_id, kind, status, decided_by, created_at, expires_at, decided_at`)——不含 `title / question / options / answer` | — | — |
| `kernel_credentials` | 不变 | 只经 `auth_tool_context`（无直接授权；T002 确认） | — | — |
| `kernel_instances` | 不变（0003 的表级 update 已覆盖新列） | — | — | — |
| `tool_writes` | 不变（T002：server 在建审批时 insert、清扫时 update，见 `ApprovalService`） | select、update (`status, result, updated_at`)——`args` / `result` 是执行所需，例外保留；不 insert（T002） | — | — |
| `entity_handles` | **收回全部** | select、insert | — | — |
| `audit_events` | 不变 | select、insert | select、insert | 不变 |
| `model_catalog` | 不变 | — | select | — |
| `model_usage` | select（收回 insert / update） | — | select、insert、update (`requests, prompt_tokens, completion_tokens, updated_at`) | — |
| `auth_tool_context` | 收回 | execute | — | — |
| `register_handle_key` | **收回** | execute | — | — |
| `auth_model_instance` | 收回 | — | execute | — |
| `auth_kernel_credential` | 不变 | execute（T002：`CredentialService.verify`） | — | — |
| `auth_login_lookup`、`auth_web_session` | 不变 | — | — | — |
| `ops_stale_tool_writes` | 不变（T002：清扫在 server） | — | — | — |
| `ops_model_key_versions` | — | — | — | — |
| 其余表与函数 | 不变 | — | — | 不变 |

- `audit_events` 的链触发器以调用者身份读取链头，因此写审计的角色需要 select（与 `guling_app` 相同）。
- data-plane 的 PDP 若需要 `space_grants` / `break_glass` 的理由文本（规格 017 只在控制台显示理由），T002 会发现；当前判断为不需要。

### RLS 与数据级别

- RLS 不变：全部业务表已 `force row level security`，新角色同样受 `tenant_isolation` 约束（隔离测试：未设置 `app.tenant_id` 时各角色读到 0 行）。
- 新增字段只有 `kernel_instances.model_key_version`（L1）。0004 / 0005 / 0009 / 0015 中 L3 列"加密:否"的注释维持到 4.3b。

## 安全与隐私影响

- **租户隔离**：
  - RLS 不变；新角色不能绕过 RLS。
  - 模型密钥路径由数据库约束、网关在 RLS 下解析与前缀校验三重绑定租户。
  - 网关一个 OpenBao 身份不能按请求区分租户，被攻破时可读全部租户的模型密钥（偏离第 3 项，新风险）。
- **令牌与凭据**：
  - 服务令牌格式不变，私钥来源改为 `platform/`。
  - 实例模型凭据改 Ed25519：网关只持公钥；`glm_` 按前缀拒绝。
  - AppRole 引导凭据绑定来源地址，`token_no_default_policy`。
  - 轮换 `secret_id` 时按访问器吊销已签发的令牌。
- **OpenBao 自身**：
  - 服务策略显式拒绝 Transit 的配置、修剪、轮换、导入、备份、恢复与导出，以及 KV 的删除与销毁；
  - 运维策略以参数白名单限制配置修改；
  - 审计设备不可写即拒绝请求。
- **PEP**：判定逻辑不变；data-plane 读取 `space_grants`、`break_glass` 的非 L3 列（规格 017 慢路径）仍可用。
- **出域**：
  - 模型密钥只发往目录项声明的后端；后端请求禁止跟随重定向。
  - OpenBao 只在 app 网络，没有出站路由（外网探测把 OpenBao 列为须阻断）。
  - OpenBao CA 不进入全局信任库，本地 CA 签发的证书不能冒充外部主机。
- **审计**：
  - OpenBao 审计设备记录每次密钥读取（值为 HMAC）；
  - 古灵审计链不记录 OpenBao 访问，运维命令写结构化日志；运维写入模型密钥以 OpenBao 审计为准（运维文档）；
  - 古灵"审计写入失败即拒绝"不变。
- **敏感数据**：本地播种的模型密钥是随机合成值；日志扫描覆盖扩充后的秘密集合（AC11，含所有者口令）。
- **失败即拒绝**：
  - 封存、吊销、未初始化即退出；
  - 不可达有 30–900 秒上限；
  - 生产不能退回文件后端。
- **残余与新增风险**：
  - **新**：OpenBao 是全平台硬依赖，重启需人工解封（可用性，8.3）。
  - **新（已接受的偏离）**：网关可读全部租户的模型密钥。
  - **新**：`guling_bao` 等同于全部服务角色；OpenBao 被攻破即数据库应用级访问全部失守。
  - **新**：本地 `.env`、`.generated/openbao/` 是明文托管副本（仅本地）。
  - **新**：SeaweedFS 证书私钥与 JWT 密钥、OpenBao TLS 私钥是宿主卷上的文件。
  - **新**：静态角色口令被盗后 ≤ 24 小时内可从该角色的固定地址使用（偏离第 1 项）。
  - **新**：server 可在 Transit 中创建任意名称的 aes256 密钥（不可导出、不能修改已有密钥）；名称由代码约束，多余密钥无害但会被运维检查列出。
  - **R18 剩余**：data-plane / 网关在各自授权的表与列内仍可自设 `app.tenant_id` 跨租户读取（例如 data-plane 读他租户 `tool_writes.args`）；凭据绑定的行级安全被推迟。
  - **R19 (a)**：句柄主密钥仍在 data-plane 内存中，泄露仍是永久的；备份从"`.env` 唯一副本"改为"OpenBao 快照 + 离线托管"（本地 `.env` 为托管副本）。
  - **R17**：OpenBao 之外的服务间流量与数据库连接仍明文（4.6）；口令经 SCRAM 不在网络上传输，查询结果（含 L3）仍明文。SCRAM 没有通道绑定：同网段能伪造地址的中间人可以中继一次认证会话；以基础设施容器去掉 `NET_RAW`（规格 AC16）缓解，4.6 以 TLS 加通道绑定消除。
  - **R11 不变**：`glm3_` 仍是没有到期时间的持有者凭据，同容器实例可经 `/proc` 读到他实例的凭据（4.6 每实例一个 Pod）。
  - **引导文件的地址绑定**依赖源地址不可伪造：基础设施容器（postgres、valkey、seaweedfs、openbao）去掉 `NET_RAW`（AC16），应用容器本就 `cap_drop: [ALL]`。

## 被否决的更简单方案

见 ADR-0024。另：

- **只改 compose，把 OpenBao 根令牌给所有服务**：任何一个服务被攻破即全部密钥泄露。被否决。
- **数据库角色不分，只把 `guling_app` 口令放进 OpenBao**：不处理 R18。被否决。
- **引入 `node-vault` 等客户端库**：所需接口不到十个。被否决。
- **compose 继续挂文件，文件内容由 OpenBao Agent 渲染**：新增边车组件，密钥重新落盘。被否决。
- **本地 CA 用 `openssl` 命令行或 `@peculiar/x509` 生成**：宿主工具版本不一（macOS 自带 LibreSSL），或新增依赖；OpenBao 自带 PKI。被否决。
- **把 OpenBao CA 放进 `NODE_EXTRA_CA_CERTS`（最简单）**：全局信任使本地 CA 能为任意外部主机签发被信任的证书（模型网关的云端请求）。被否决（安全审查 M1）。
- **跳过本地 TLS（app 网络为 internal）**：compose 中 postgres 等容器保留默认能力（含 `NET_RAW`），被攻破后可在网桥上 ARP 欺骗嗅探长期密钥。被否决。
- **所有者口令继续放在 postgres 环境变量**：`docker inspect` 可见，所有者可从任意 app 地址登录。被否决（安全审查 H1）。

## 偏离

与路线图的三项偏离（同时记入规格、ADR-0024 与拆分说明）：

1. **静态角色口令轮换代替动态数据库凭据**。剩余：被盗口令 ≤ 24 小时内可从固定来源地址使用。
2. **"非对称令牌"解释为实例模型凭据改 Ed25519**；`MODEL_TOKEN_KEY` 退役而非迁入。
3. **网关可读全部租户的模型密钥**。缓解：只读 RLS 下从该租户目录行解析的 `key_ref` 并校验前缀。已由协调者明确接受（2026-11-15）。

另：规格 018 的文件签名密钥与 archiver 一次性口令由本规格接管（018 是硬前置）。

## 待决问题与阻断项

1. **T001 实测**（已完成 2026-11-15：`node experiments/openbao-4.3a/run.ts`，65 项全部符合修订后的设计，记录 `experiments/results/openbao-4.3a.json`；结论已写入上文各节，摘要见下"T001 结论"）。原列项：
   - OpenBao 2.4.4：
     - `password_authentication=scram-sha-256`；
     - `skip_import_rotation` 的拒绝；
     - `secret_id_bound_cidrs` / `token_bound_cidrs` 在 Docker 网桥地址上的行为；
     - raft 单节点与两段式启动；
     - `sys/health` 各状态码；
     - Transit `keys/:name` 的存在性检查（`create` 不能改已有密钥）；
     - `allowed_parameters` / `denied_parameters` 在 Transit 上的效果；
     - `min_decryption_version` / `min_encryption_version` 对公钥读取与签名的影响；
     - `auth/token/accessors` 的 `sudo` 要求；
     - 审计设备不可写时的行为；
     - PKCS#11 封装是否可用（只写运维文档）。
   - Transit Ed25519 与 `node:crypto` 互通。
   - SeaweedFS 4.53：`security.toml` 键名、`allowed_commonNames` 与 JWT。
   - `pg` 8.16.3 的函数式口令与 `maxLifetimeSeconds`。
   - **T001 结论**：
     - OpenBao 2.4.4：mlock 已移除（配置不得含 `disable_mlock`，不需要 `IPC_LOCK`）；审计设备只能声明式配置；raft 两段式启动与重启后封存、解封均符合；`sys/health` 未初始化 501、封存 503、活跃 200（429 / 472 / 473 单节点不可复现，按文档归类）；TLS 1.2 客户端与不带 CA 的客户端均被拒；容器内监听从他容器不可达。
     - 数据库引擎：`password_authentication=scram-sha-256` 可用，`rotate-root` 后校验值变更；创建静态角色即轮换；`skip_import_rotation` 在 2.4.4 中被静默忽略（写入成功、不保存、仍立即轮换）——引导仍拒绝该参数；`log_statement=all` 下日志中无明文口令；迁移式 `ALTER ROLE` 属性不改校验值；`guling_bao` 能自授予 `SET TRUE` 后 `SET ROLE`（如实等同），不能授予 `SUPERUSER` / `BYPASSRLS`、不能改所有者。
     - AppRole：`secret_id_bound_cidrs` 与 `token_bound_cidrs` 在 Docker 网桥上按容器源地址生效（他址登录 400、用令牌 403）；`token_no_default_policy` 生效；登录令牌的 `meta.role_name` 可经 `lookup-accessor` 读到；`auth/token/accessors` 的 list 需要 `sudo`。
     - Transit：见"`update` 的语义"与"最低版本"；`deletion_allowed=false` 时删除被拒。
     - KV v2：`field=-` 从标准输入精确读取；`kv patch` 保留其他字段；`kv metadata delete` 后旧版本不可读。
     - raft 快照：容器内 `bao operator raft snapshot save` 至 tmpfs；`restore -force` 到新节点后旧解封密钥与根令牌生效、数据一致，恢复后为封存状态。
     - PKCS#11：该镜像构建禁用 PKCS#11 封装（"this build of OpenBao has PKCS#11 disabled"）——只写运维文档。
     - PostgreSQL 17 镜像：`cap_drop: [ALL]` + `CHOWN`、`SETUID`、`SETGID`、`DAC_OVERRIDE` 可初始化与重启。
     - SeaweedFS 4.53：`security.toml` 键名与 scaffold 一致；18333 对无证书、他签发者、非允许通用名的客户端均握手失败；volume 写入无 JWT 或签名错误 401、正确 HS256 `fid` 令牌 201；filer HTTP 写入与删除无 JWT 401；S3 建桶、写、读照常。master 的 HTTP `/dir/assign` 不返回 `auth` 字段（不影响 S3 路径）。
     - `pg` 8.16.3：`password` 为异步函数时每个新连接调用一次；`maxLifetimeSeconds` 生效。
2. **生产 Shamir 保管人与解封 SLA**：交由客户安全负责人确定，运维文档给出模板。
3. **快照与解封份额的离线托管介质**：运维文档给出要求，介质由客户确定。

## 需要同步的文档

- **ADR**：
  - ADR-0024 的 `amends`（对 0019、0020、0023 的修订文本）在 ADR-0024 接受时写入被修订的 ADR；
  - ADR 索引；ADR-0021 补充 `clientSecretRef`。
- **arc42**：
  - 05：`packages/secrets`；KMS 一行写明 KV（两个挂载）/ Transit / PKI / 数据库引擎。
  - 07：OpenBao 生产形态、双监听、`baodata` / `baoaudit` 卷、启动顺序、pg_hba、migrate 固定地址、dev-ports 不再转发 OpenBao。
  - 08.8：密钥分布表（引用本设计的密钥清单）。
  - 11：
    - R10 缩小（data-plane、网关读不到口令哈希；所有者限来源）；
    - R12 注（data-plane 读不到大部分 L3 列）；
    - R18 改写为剩余范围；
    - R19 (a) 备份措辞改为"OpenBao 快照 + 离线托管；本地 `.env` 为托管副本"，(e) 消除；
    - R11 注明不变（`glm3_` 仍是无到期的持有者凭据）；
    - R17 补充 SCRAM 无通道绑定（会话中继）与 `NET_RAW` 缓解；
    - R21 中"OpenBao（开发模式根令牌）"改为"OpenBao（生产形态；dev-ports 不再转发）"；
    - 新增风险：OpenBao 硬依赖、网关读全部模型密钥（已接受）、`guling_bao` 等同全部服务角色、本地托管副本、宿主卷上的 TLS / JWT 私钥、静态口令 ≤ 24 小时窗口。
- **数据库**：`docs/05-database/design.md`——角色一节（五个角色、授权矩阵、静态角色轮换、pg_hba、所有者来源）与 0018 行；`pnpm db:docs`。
- **需求**：`PRD-data-plane.md` REQ-MOD-002 注（`key_ref` 已生效）；`PRD-ops.md` REQ-OPS-004 注（4.3a / b / c 分工）。
- **运维**（`docs/07-operations/README.md`）：
  - 配置项表：删除 `MODEL_TOKEN_KEY_FILE`、`DATABASE_URL_APP_FILE`、`AUDIT_SIGNING_KEY_FILE` 等；增加 `OPENBAO_ADDR`、`OPENBAO_CA_FILE`、`OPENBAO_ROLE_ID_FILE`、`OPENBAO_SECRET_ID_FILE`、`SECRETS_BACKEND`、`GULING_ALLOW_FILE_SECRETS`、`SECRETS_MAX_STALENESS`；
  - 初始化 / 解封仪式与根令牌处理；所有者凭据离线保管；
  - 轮换手册（全部 `secrets:*`）；`secrets:retire model-token` 只在运维 / 迁移窗口内以离线所有者凭据执行；
  - 应急总闸只有 `bao operator seal`：停止或删除 OpenBao 容器**不是**应急停止（服务在宽限期内继续使用已取得的值）；
  - 快照、离线托管与恢复演练；审计日志轮转与保留；
  - 旧审计签名私钥与 `.generated/secrets` 遗留文件的销毁。
- **规格修订记录**：
  - 规格 012（主密钥来源）；
  - 规格 013（凭据 v3、`redirect: 'error'`）；
  - 规格 016（`clientSecretRef`）；
  - 规格 018（AC4 签名密钥、archiver 口令接管，已在 018 中预写）。
- **其他**：术语表（AppRole、解封、静态角色、Transit、KV v2、托管副本）；进展日志；路线图拆分由协调者修改。

## 验收标准 → 测试

| AC | 测试（文件 · 名称前缀） |
|---|---|
| AC1 | `tools/stack/test/openbao.test.ts` · `REQ-OPS-004 引导：秘密值只经标准输入`、`静态角色创建即轮换`、`播种清单`（不覆盖已有值）；幂等与步骤顺序（任一步失败即停止）由重复执行 `pnpm stack:up`（干净数据卷、已迁移数据卷、4.3a 之前的数据卷）验证；冒烟 `openbaoCheck`（非开发模式、raft、已解封、TLS 1.3、容器内监听从外部不可达、审计设备在用）；冒烟 `openbaoAuditFailClosedCheck`（审计卷只读时请求被拒，仅本地破坏性步骤）；存量数据卷冒烟 |
| AC2 | `packages/secrets/test/approle.test.ts` · `REQ-OPS-004 续期、重新登录、访问器记录`；`packages/secrets/test/tls.test.ts` · `NFR-SEC-002 CA 只给 OpenBao 客户端`；`apps/model-gateway/test/tls-trust.test.ts` · `NFR-SEC-002 网关拒绝本地 CA 为外部主机签发的证书`；冒烟 `approleBindingCheck`（他容器用 data-plane 的 `secret_id` 登录被拒；令牌在他处使用被拒——地址绑定只能在真实网络上验证，因此是冒烟检查） |
| AC3 | `packages/secrets/test/openbao-policies.isolation.test.ts`（规格 020 调整的路径）· `REQ-OPS-004 策略矩阵`：逐主体逐路径允许 / 拒绝；Transit `config` / `trim` / `rotate` / `import` / `backup` / `restore` / `export` 对全部服务拒绝；server 创建 `guling-tenant-<id>` 成功、带 `exportable` / `allow_plaintext_backup` / `deletion_allowed` 或其他参数被拒、对已有密钥（含 `guling-model-token`）的写入不改变密钥、`/config` 不可达；`guling-ops` 参数白名单；默认策略不在令牌上；KV 删除 / 销毁被拒 |
| AC4 | `tools/stack/test/compose-secrets.test.ts` · `REQ-OPS-004 服务不再挂载密钥文件（含 server 的 runtime_host_secret、archiver 的公钥文件）`；`tools/stack/test/env.test.ts` · `writeGenerated 不重写、保留已迁移项的本地托管副本`；`tools/stack/test/openbao.test.ts` · `KV 播种的值只经标准输入`；冒烟：句柄指纹不变、SSO 已绑定成员可登录 |
| AC5 | `packages/core/test/model-gateway.test.ts` · `REQ-MOD-002 key_ref 只取自本租户目录行、前缀校验、缓存键、失败 503`；`tools/stack/test/secrets-cli.test.ts` · `model-key delete 后以 ?version=N 读不到旧版本`；`apps/model-gateway/test/redirect.test.ts` · `NFR-SEC-002 后端 3xx 不跟随、密钥不外发`；`apps/model-gateway/test/*.isolation.test.ts` · `NFR-SEC-002 模型密钥不进日志与响应`；冒烟 `modelKeyRefCheck` |
| AC6 | `packages/crypto/test/model-token.test.ts` · `REQ-MOD-001 v3：篡改、未知版本、退役版本、模型列表；glm_ 前缀（含 MAC 有效者）401 legacy-token；非规范 base64url（末尾非零位、重编码不等）401 malformed`；`packages/secrets/test/key-set.test.ts`（实现中调整的位置）· `公钥集合每 60 秒整体替换`；`apps/server/test/instance-token.test.ts` · `NFR-SEC-003 Transit 签名失败即拒绝启动实例；写 model_key_version；对账重启无版本实例`；`tools/stack/test/secrets-cli.test.ts` · `retire 在有旧版本运行中实例时拒绝` |
| AC7 | `apps/server/test/archiver-transit.test.ts` · `NFR-SEC-005 Transit 检查点签名格式不变、返回值先验证、历史公钥可验证旧检查点、服务令牌公钥取自 peer-public-keys 且与审计公钥不同` |
| AC8 | `packages/db/test/roles.isolation.test.ts` 与 `roles-openbao.isolation.test.ts` · `REQ-OPS-004`：静态角色轮换不中断请求；`.env` 旧口令与 archiver 旧口令失败；重跑迁移校验值不变；`guling_bao` 自授予后 `SET ROLE` 成功（如实断言等同）、不能授予 `SUPERUSER` / `BYPASSRLS`；`pg_auth_members` 与基线完全相同；pg_hba 来源限制（IPv4、IPv6、本地套接字非所有者）；语句日志无明文口令；`skip_import_rotation` 被引导拒绝；postgres 环境变量中无口令 |
| AC9 | `packages/db/test/grants.isolation.test.ts` · `NFR-SEC-001 授权矩阵`：允许、拒绝、矩阵外无授权；data-plane 逐列读不到 L3 列（除 `tool_writes.args / result`）与 `password_hash`；各服务集成测试以各自角色运行 |
| AC10 | `packages/secrets/test/fail-closed.test.ts` · `NFR-SEC-003`：200 / 429 / 473 正常；472 / 501 / 503 致命；未知非 200 状态码（如 418、500）、超时、TLS 失败按不可达计时；`lookup-self` 403 致命；`SECRETS_MAX_STALENESS` 越界拒绝启动；冒烟 `openbaoSealCheck`（封存 → 四个服务退出 → 解封 → 恢复） |
| AC11 | 冒烟日志与 `docker inspect` 扫描（秘密集合含所有者口令、`secret_id`、解封密钥、根令牌、KV 值、JWT 密钥）；`packages/secrets/test/cmdline-leak.isolation.test.ts`（实现中调整的位置）· `NFR-SEC-002 引导与 secrets:* 期间宿主 ps 与容器 /proc/*/cmdline、/proc/*/environ 中不出现秘密值`；`NFR-SEC-002` 隔离泄漏扫描 |
| AC12 | 冒烟 `seaweedGrpcMtlsCheck`（无证书、非允许通用名的 18333 连接被拒；不带 JWT 的 volume 写入被拒；不带 JWT 的 filer HTTP 写入与删除被拒）；`archiveCheck` 照常；`tools/stack/test/seaweed-security.test.ts` · 续期阈值 |
| AC13 | `packages/secrets/test/file-backend.test.ts` · `NFR-SEC-003 文件后端：生产拒绝、非生产须显式开启、默认 openbao`（`NODE_ENV` 须明确为 development / test） |
| AC16 | 冒烟 `capabilitiesCheck`：postgres、valkey、seaweedfs、openbao 的有效能力集不含 `NET_RAW` |
| AC14 | `tools/stack/test/secrets-cli.test.ts`（每个命令；`approle` 轮换后旧令牌失效）；冒烟中执行一次 `secrets:rotate db-guling-gateway` 与 `model-token` 后请求照常 |
| AC15 | `pnpm secrets:restore-drill`（本地，T011 执行并记录）；`tools/stack/test/secrets-cli.test.ts` › `REQ-OPS-004 快照（规格 019 AC15）` · 快照命令输出与哈希 |

## 验证方式

- `pnpm check`（含 dependency-cruiser 新规则：`packages/secrets` 只被 `apps/*` 与 `tools/*` 引用）。
- `pnpm test:isolation`（策略矩阵、授权矩阵、角色、泄漏扫描）。
- `pnpm test:contract`：内核适配层未改动，但启动计划中的凭据格式变了，契约测试经 runtime-host 跑一遍。
- `pnpm stack:reset && pnpm stack:up && pnpm stack:smoke`（干净数据卷）。
- 用 4.3a 之前创建的数据卷（含 4.5 检查点）执行 `pnpm stack:up && pnpm stack:smoke`。
- 封存演练：`docker compose exec openbao bao operator seal` 后接口不可用，解封后 `pnpm stack:smoke` 通过。
- `pnpm secrets:restore-drill`。
- `pnpm e2e`。
- `pnpm bench:pep`（默认与 `BENCH_SCENARIO=handles`）：确认口令函数与新角色不影响 NFR-PERF-002。
- 安全审查（security-reviewer）与文档一致性审查。

## 修订记录

- 2026-11-15 初稿（draft）。
- 2026-11-15 按文档审查（25 条）与安全审查（5 高 12 中 10 低）修订：
  - **前置与编号**：018 改为硬前置并删除回退；迁移改为 `0018_service_roles.sql`。
  - **启动与密钥**：
    - 启动顺序（干净 / 存量 / 已迁移 / 生产）；
    - 密钥清单全表；本地托管副本例外，`writeGenerated` 不再写已迁移项；生产在 OpenBao 内生成；快照、离线托管与恢复演练（M5）。
  - **数据库**：
    - 所有者限来源、`POSTGRES_PASSWORD_FILE`、migrate 固定地址（H1）；
    - 禁止 `skip_import_rotation`，旧口令失效与迁移不改校验值的测试（H2）；
    - `guling_bao` 如实定为等同全部服务角色，SCRAM 校验值设置，`pg_auth_members` 基线、`local all all reject`、IPv6 拒绝；
    - data-plane 列级授权排除 L3 列（M7）。
  - **OpenBao 策略**：
    - Transit 配置 / 修剪 / 轮换 / 导入 / 备份 / 恢复对服务显式拒绝，运维参数白名单（H3）；
    - 租户 KEK 只能 `create` 且参数受限；
    - `token_no_default_policy`；按访问器吊销；`sys/health` 全状态归类。
  - **TLS 与 SeaweedFS**：CA 只给 OpenBao 客户端（M1）；SeaweedFS 4.53 / 18333 的准确范围、专用签发者、`allowed_commonNames`、JWT、续期（M3）。
  - **模型凭据**：`kernel_instances.model_key_version` 与退役检查、`min_encryption_version`、公钥集合整体替换、`glm_` 按前缀拒绝并同次删除 v2。
  - **配置**：文件后端在生产拒绝、默认 OpenBao、`SECRETS_MAX_STALENESS` 范围。
  - **网关**：`redirect: 'error'` 修复。
  - **低危项**：`cluster_address`、KV 销毁与独立平台挂载、审计日志轮转。
  - 三项偏离；补齐测试表。
- 2026-11-15 按复审修订并批准：
  - 本地托管副本统一为"保留、不挂载、不重写"；
  - server 的运行时主机密钥来自 KV；archiver 的服务令牌公钥来自 `platform/archiver/peer-public-keys`；
  - KV 播种与模型密钥写入只经标准输入；令牌传给 `exec` 只经标准输入或 tmpfs；生产解封份额以 `-pgp-keys` 输出；
  - `ops_model_key_versions()` 的状态集合；退役在运维窗口内以离线所有者凭据执行；
  - 未知健康状态码进入宽限期的明确取舍；停止容器不是应急总闸；
  - 基础设施容器去掉 `NET_RAW`、SCRAM 无通道绑定记入 R17、R11 不变、R21 措辞；
  - 模型密钥删除销毁全部版本；v3 规范 base64url；公共拒绝片段只用于服务策略；filer 的 JWT 测试；
  - 网关读全部租户模型密钥的偏离已被协调者接受。
- 2026-11-15 实现（步骤 4.3a）中的修订：
  - **T001 实测**（`experiments/openbao-4.3a/`，65 项）：
    - OpenBao 2.4 移除 mlock：删除 `disable_mlock`，容器不需要 `IPC_LOCK`，改为 `cap_drop: [ALL]` + `SETUID`、`SETGID`、`KILL`；valkey 为 `SETUID`、`SETGID`、`KILL`、`DAC_READ_SEARCH`；
    - 审计设备改为配置文件中的声明式块（接口启用被拒），引导第 6 步改为确认在用；
    - 存储路径 `/openbao/file`、审计路径 `/openbao/logs`（镜像目录属主为 `openbao`，命名卷继承）；
    - server 的 `transit/keys/+` 由 `create` 改为 `update`（无存在性检查；对已有密钥为空操作）；
    - 解封改为 `bao write sys/unseal -`（`operator unseal` 需要终端）；
    - `min_decryption_version` 使公钥列表只含有效版本；postgres 能力集为 `CHOWN`、`SETUID`、`SETGID`、`DAC_OVERRIDE`；
    - `skip_import_rotation` 在 2.4.4 中被忽略（引导仍拒绝）；PKCS#11 在该构建中不可用。
  - **测试路径**：策略矩阵测试位于 `packages/secrets/test/openbao-policies.isolation.test.ts`（规格 020 调整）。
  - **T002 方法**：语句清单改为按代码路径逐个仓储提取（data-plane、网关、archiver 的组合根实际构造的 `Pg*` 类与其 SQL），而不是在本地栈上开启 `log_statement=all`——后者会把参数值（含口令）写进共享栈的日志，执行被权限闸门以凭据泄漏风险拒绝。清单由隔离测试以各自角色运行、冒烟与 `pnpm e2e` 在新角色下验证。
  - **授权矩阵（T002）**：data-plane 的 `members` 另读 `sso_enabled`；data-plane 不 insert `tool_writes`、另执行 `auth_kernel_credential`；server 的 `tool_writes` 与 `ops_stale_tool_writes` 不变（建审批与清扫在 server）；data-plane 的会话读取改用不含 `title` 的 `PgDataPlaneSessionReader`。
  - **初始化脚本**保留无口令 `NOLOGIN` 的 `guling_app` 占位（0001 的授权需要它）。
  - **本地测试连接**：`localDbConfig(role)` 以所有者经 dev-ports 连接并以 `options=-c role=<角色>` 切换（授权与 RLS 照常生效）；本地不再使用 `.env` 中的 `PG_APP_PASSWORD`。
  - **实现偏离（T004–T011）**：
    - `CheckpointSignerPort` 增加可选 `prepare()`、`sign` 可异步（Transit 签名前固定版本，`kid` 进入正文后再签）；`CheckpointStore.insert` 的构造回调可异步。
    - 运行时池的 `instanceSecrets` 可异步并收到租户 id（Transit 签名、写 `model_key_version`）。"启动对账重启无版本实例"由既有的 `reconcileOnStartup` 满足：server 重启时移除全部存活实例（单 server，规格 009），无需按版本另行判断。
    - 网关遇未知密钥版本时先做一次限频（每分钟一次）的提前刷新再判定，避免 `secrets:rotate model-token` 后新实例的首个请求 401。
    - 连接池有口令函数时把连接串拆成显式字段（`pg` 会以解析结果覆盖口令函数）；连接串含口令即拒绝。
    - `writeGenerated`：已迁移项的托管副本保留、不重写、不挂载（规格 AC4）；已失效的 `database_url_app`、`model_token_key` 删除（tasks T009"删除其文件"与规格的冲突按规格处理，只删除已失效项）；AppRole 文件与 OpenBao CA 先写空占位（compose 校验文件存在；空文件即服务拒绝启动）。
    - `platform/archiver/legacy-audit-keys` 在从未有文件签名密钥的部署上写入标记 `none`（读取方视为空集）。archiver 的 S3 access key 仍为环境变量（非秘密标识），secret key 在 KV。
    - `secrets:rotate audit-checkpoint` 自动重启 server 与 archiver（两者启动时载入公钥集合；新版本不在 archiver 启动时的公钥环中即拒绝签名——失败即拒绝）。
    - 生产引导命令 `pnpm secrets:bootstrap`（外部 TLS、`sys/tools/random` 生成）未在本步实现，随 4.6 部署工具交付；本步实现本地引导与运维命令。
    - `pnpm stack:up` 逐个构建镜像并对每个镜像重试 3 次（并行构建在本机网络上频繁取不到 pnpm）。
    - AC8"语句日志无明文口令"：以 T001 实测（`log_statement=all` 下静态角色创建、轮换与 `guling_bao` 设置均不出现明文口令）为证据；不在共享本地栈上开启语句日志（会把参数值写入日志）。
    - 冒烟 `modelKeyRefCheck`：以所有者插入合成实例行与两个目录项（`sim` 后端，一个指向演示密钥、一个指向不存在的密钥），以本地根令牌经 Transit 签发 `glm3_`，断言 200 与 503；请求头只发往目录项后端由 `redirect.test.ts` 断言（脚本化模型不校验请求头）。
    - valkey 口令仍在其启动参数中（无应用使用 valkey，密钥清单已登记）；`docker inspect` 扫描对 valkey 自身豁免该值。
  - **测试位置**：
    - `roles.isolation.test.ts` 只含数据库内可断言的部分；依赖本地 OpenBao 的部分（轮换下 0 失败、旧口令失效、`pg_hba` 来源、postgres 环境变量）在 `packages/db/test/roles-openbao.isolation.test.ts`；
    - AC11 的进程表 / `/proc` 并发采样为 `packages/secrets/test/cmdline-leak.isolation.test.ts`（需要本地栈，因此放在 isolation 项目而非 `tools/stack/test` 的单元测试）；
    - 公钥集合整体替换的测试在 `packages/secrets/test/key-set.test.ts`（`RefreshingKeySet` 属于 `packages/secrets`，网关只是使用者）；
    - 冒烟中调用同步子进程的检查（读取 OpenBao）移到顺序执行的后段，避免阻塞并发检查的计时器。
  - `pnpm audit:verify --deep` 与取证校验的公钥包改为 `pnpm stack:up` 导出的公开文件 `.generated/audit-public-keys.pem`（Transit 各版本 + 历史公钥）。
  - **首次干净数据卷运行的缺陷（已修复）**：渲染新的 `security.toml` 后重启 seaweedfs，归档桶就绪探测的加锁写入在 S3 网关恢复前超时并中止 `stack:up`（archiver 未启动，冒烟 5 项失败）。修复：重启后等待 seaweedfs 健康，就绪探测把超时与连接拒绝视为"尚未就绪"继续重试。
- 2026-11-15 按实现审查修订：
  - **安全审查 L1**：`platform/archiver/legacy-audit-keys` 增加 `fingerprints` 与 `cutoverAt`，由引导以根令牌写入一次（`guling-ops` 只读，删除 / 销毁 / 元数据拒绝）；server 与 archiver 只接受与钉住指纹一致的历史公钥（之后的增加即拒绝启动），历史公钥只验证 `cutoff` 早于切换时间的检查点（`CheckpointKeyring` 的 `RetiredKeys`）。开发中已写入、缺少这两个字段的条目由 `stack:up` 补钉一次。
  - **安全审查 L2**：`transit/keys/guling-audit-checkpoint/config` 单独规则，只允许 `min_encryption_version`（`min_decryption_version` 拒绝）；模型凭据签名密钥的退役需要两个最低版本，不适用。
  - **安全审查 L3**：`PgTenantLock` 的专用连接改经 `Database.appClient()`，同样在 28P01 时重读口令。
  - **安全审查 I1**：`.generated/` 的目录一律 0700、文件一律 0600（含修正已有文件）。Docker Desktop 以容器用户呈现绑定挂载；Linux 主机上 compose `secrets` 须与容器用户 uid 一致——列入 4.6 生产部署。
  - **安全审查 I2**：冒烟 `approleBindingCheck` 检查后以本地根令牌按访问器吊销其登录令牌（服务策略不放开 `revoke-self`，取更窄的做法）。
  - **安全审查 I3（4.6 生产项）**：AppRole `secret_id_ttl: 0` 与不限使用次数是本地取舍；生产须由部署工具投递短期、限次的 `secret_id`（或改 Kubernetes 认证）。
  - **风险编号**：本步新增风险为 R37–R41（R30 属规格 021、R35 属规格 023、R36 属规格 024）。

  - **复验中的补充**：`pnpm stack:up --no-build`（复用已有镜像；本机容器内访问镜像源间歇失败时使用）；冒烟封存演练解封后改为等待四个服务恢复健康（不再以 `compose up --wait` 连带重跑一次性的 migrate）。
- 2026-11-15 增补（规格 027，步骤 4.8，ADR-0032 修订 ADR-0024；规格 027 实现时写入正文，本条不改变 4.3a 已交付的内容）：
  - **OpenBao 专用监听**：增加 `listener "tcp"`，`address = "172.30.71.73:8200"`、`tls_min_version = "tls13"`，位于新内部网络 `connsecrets`（成员只有 `openbao` 与 `connector-lake` `.20`）；PKI 角色 `openbao-server` 的允许 IP SAN 增加 `172.30.71.73`，服务器证书 SAN 同步增加。
  - **AppRole 与策略** `connector-lake`：`token_bound_cidrs` / `secret_id_bound_cidrs` 为 `172.30.71.20/32`，`token_no_default_policy`；只读 `platform/data/connector-lake/sources/*`，继承公共片段对 `platform/metadata/*`、`delete`、`destroy` 的显式拒绝；`openbao-policies.isolation.test.ts` 增加一行。
  - **引导与播种清单**：本地合成数据源口令（`synthetic-demo1`、`synthetic-demo2` 各三个角色）由 `stack:up` 生成、经标准输入播种；泄漏扫描覆盖这些口令；新运维命令 `pnpm secrets:lake-source`（`guling-ops` 的 `platform/data/*` 写权限已覆盖，不改运维策略）。
  - **授权矩阵**：新表 `connector_usage`（迁移 0026）只授予 `guling_dataplane`（select、insert、update `calls` / `narrow`、delete）。
  - **compose secret 例外**：`lake-synthetic` 的 `/run/secrets`（所有者与六个角色口令，仅 profile `dev`）登记到 `compose-secrets.test.ts`。
- 2026-11-15 规格 020（步骤 4.3b）的连带修订：
  - **策略增量**：server 增加 `transit/datakey/plaintext|decrypt|hmac/guling-tenant-*`；**保留** `transit/keys/+`，能力改为 `["update", "read"]`（仍带本设计的 `allowed_parameters` / `denied_parameters`），用于创建 `guling-tenant-<id>` 与 `guling-handles-<id>` 并读取元数据——不改为 `transit/keys/guling-*-*` 前缀通配（规格 020 T001 O7：只读前缀通配遮住 `+` 的创建，带 `update` 的前缀通配压过 `/rotate` 拒绝）；server 对 `guling-handles-*` 没有 `decrypt` / `datakey` / `hmac`。data-plane 增加 `transit/decrypt/guling-tenant-*`、`transit/datakey/plaintext|decrypt/guling-handles-*` 与两类 KEK 的元数据读取；`guling-ops` 增加两类 KEK 的 `rewrap`；新增一次性 AppRole `guling-backfill`。
  - **引导**：为每个已有租户另建句柄 KEK `guling-handles-<id>`；新租户由 server 创建两个 KEK。
  - **`pg_hba` 窗口行**：`include_if_exists /var/lib/postgresql/data/guling_backfill_hba.conf`，只在回填窗口内含 `guling_backfill` 从 172.30.10.16 连接的一行。
  - **`pg_auth_members` 基线**：0019 至 0020 之间多一行（`guling_bao` 对 `guling_backfill` 的 `ADMIN OPTION`）。
  - **授权矩阵**：服务角色只写密文列（`*_enc`），明文列在 0019 之后只读、0020 删除；`tenant_data_keys` 的限制性 RLS 与列级授权；archiver 对 `session_events` 与 `tenant_data_keys` 列级只读（`grants.isolation.test.ts`）。
  - **文件后端（AC13 修订）**：只在 `NODE_ENV` 明确为 `development` 或 `test` 且 `GULING_ALLOW_FILE_SECRETS=1` 时可用；`NODE_ENV` 未设置或为其他值一律视为生产并拒绝（取代"`NODE_ENV=production` 时拒绝"；`packages/secrets/test/file-backend.test.ts`）。
- 2026-11-15 注记（规格 032 草稿，ADR-0037 对 ADR-0024 的修订）：授权矩阵增加——`guling_archiver`：`purge_erased_tenant(uuid)` 的 execute（受控函数，前置在函数内核对）；archiver 的 S3 身份：归档桶的 `DeleteObject` / `DeleteObjectVersion`（只用于已清除租户、对象锁到期的对象）；`guling_app`、`guling_dataplane`：`memory_claim_next` / `member_erase`、`handle_erase` / `handle_expire` / `memory_touch` 等（规格 032 设计"数据改动"）。OpenBao 策略矩阵增加——`guling-ops` 对 `platform/{data,destroy,delete,metadata,undelete}/server/kek-sm/*`、`…/server/hmac-sm/*`、`…/data-plane/kek-sm/*` 逐条显式拒绝（同一策略内首个通配最靠后的规则优先，不能用 `+` 合写）；新策略 `guling-erased-tenants` 附加到 server 与 data-plane。实现随 5.3。
- 2026-11-16 注记（规格 035，步骤 6.1）：授权矩阵增加——`guling_app`：`eval_sets`、`eval_cases`、`eval_set_versions`、`eval_runs`、`eval_case_results`、`feedback` 的读写（RLS），函数 `eval_heldout_runs_today`、`eval_purge_archived`；`guling_gateway`：`kernel_instances.eval_run_id` 列级读、`model_usage.eval_run_id` 列级写（经重建的 `auth_model_instance` 与归属函数）；`guling_dataplane`：对评测表无授权（夹具经 server 回放），只在 `entity_handles` 上按评测命名空间前缀删除；`guling_archiver`：无新增授权（`purge_session` 不变；`sessions_to_purge` 的重建见下一条）。
- 2026-11-16 注记（规格 035，安全复审修订）：`guling_archiver` 的 `sessions_to_purge` 由规格 035 迁移重建（增加评测会话短保留期参数），授权不变；`guling_app` 增加函数 `eval_mark_erasure`。
- 2026-11-22 实施（规格 027，步骤 4.8）：专用监听 `172.30.71.73:8200`（`deploy/compose/openbao/config.hcl`）、证书 SAN 增加该地址（`tools/stack` 在 SAN 变化时重签）、AppRole 与策略 `guling-connector-lake`（`tools/stack/src/lake-stack.ts`）、密钥清单增加数据湖分级角色口令一行、授权矩阵增加 `connector_usage`（`guling_dataplane`：select / insert / delete、update `calls` / `narrow`；迁移 0036）、`auth_tool_context` 增加 `instance_evaluation`（迁移 0037）。OpenBao 2.4 的监听不能按路径限制，未认证端点在专用监听同样可达（R50；告警随 4.7）。
