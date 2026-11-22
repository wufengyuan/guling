---
status: approved (autonomous, 2026-11-13)
---

# 7 部署视图

## 7.1 网络分区（所有形态一致）

| 网络 | 成员 | 出口 |
|---|---|---|
| edge | 边缘网关（nginx / APISIX）、前端静态资源；第二个监听为 IdP 的独立源（规格 016：本地宿主 `127.0.0.1:${SSO_PORT}`，生产为独立主机名），只放行租户 realm 的授权、登录交互与静态资源路径，转发前去掉古灵 Cookie | 仅对用户（本地 compose：edge 因发布宿主端口保留出站路由，R21 剩余风险，4.6 关闭） |
| app | server、data-plane、model-gateway、基础设施（postgres、valkey、openbao；步骤 4.5 起 seaweedfs 不在此网络）、archiver（172.30.10.25，只出站访问数据库） | 无公网（compose 中为 internal，规格 015；生产以 NetworkPolicy 实现） |
| devports（仅本地） | dev-ports：宿主 127.0.0.1 开发端口 → app 网络上的 postgres / valkey 与 archive 网络上 seaweedfs 的 S3 端口（固定目标的 TCP 转发；步骤 4.3a 起不再转发 OpenBao） | 因发布宿主端口保留出站路由（R21 剩余风险）；不进入生产拓扑 |
| connectors | 连接器、data-plane（只出站调用连接器，不在该地址监听） | **无任何出口**（internal）；连接器到不了 server、postgres 与 app 网络上的服务间流量（规格 011） |
| kernel | runtime-host（DSH 实例）、server（只出站驱动 runtime-host，不在 kernel 地址上监听）、data-plane（只有 MCP 工具端口在 kernel 地址上监听）、model-gateway（只有模型端口在 kernel 地址 172.30.20.40 上监听） | **无任何出口**（internal） |
| egress | 仅 model-gateway | 本地推理资源、云端大模型 |
| archive（规格 018） | seaweedfs（172.30.50.10，只有 S3 网关 8333 绑定 0.0.0.0，master / volume / filer 只绑定 127.0.0.1）、archiver（172.30.50.20，只出站，不监听）、dev-ports（172.30.50.80，只为宿主转发 S3 端口，仅本地） | **无任何出口**（internal）；server、data-plane、模型网关接触不到对象存储及可绕过对象锁的侧门端口（冒烟 `seaweedPortsCheck` 从每个对端探测；18333 为无法关闭的 S3 gRPC IAM 缓存端口，列为例外，由本网络成员仅限 archiver 与 dev-ports 约束） |
| sso（规格 016） | keycloak（172.30.40.10，只在 profile `sso` 启用时运行）、edge（入站转发到 keycloak 的白名单路径）、server（只出站：发现、令牌、JWKS 的后端通道，不在该地址监听） | **无任何出口**（internal）；keycloak 接触不到 app 网络上的数据库、缓存、OpenBao 与内部接口 |
| kernel-np（规格 038） | 非生产运行时宿主 `runtime-dsh-np`（172.30.21.20，试跑实例）、model-gateway（.40，第二个监听器）、data-plane（.30，第二个 MCP 监听器）、server（只出站） | **无任何出口**（internal）；网关与 data-plane 核对监听类别与实例类别 |
| plugin-t1 / plugin-t2 / plugin-p1 / plugin-p2（规格 038） | 各一个插件运行容器（172.30.110–113.10，控制接口 7171、MCP 8080）；server 与 data-plane 只出站 | **无任何出口**；运行容器彼此不可达，也到不了 connectors；每次调用的 gVisor 沙箱 `--network=none` |
| kernel-pi（规格 041） | 入库宿主 `runtime-dsh-pi`（.20）、server（.10，只出站） | **无任何出口**（internal）；不加入 `kernel-p*` 与 `app`；入库沙箱本身无网络 |
| kernel-pn1（规格 043） | 非生产个人宿主 `runtime-dsh-pn1`（.20）、data-plane（.30）、模型网关（.40）、包源（.50）各一个创作监听，server（.10，只出站） | **无任何出口**（internal）；不加入 `kernel-p*` 与 `app`；创作监听只接受宿主清单中类别 `personal-nonprod` 的宿主证书，个人监听拒绝它；监督容器在 `runtime-dsh-pn1-sup` |
| kernel-p1 / kernel-p2 / kernel-prt（规格 039） | 个人运行时宿主（.20）、model-gateway（.40，个人监听 8093，mTLS）、data-plane（.30，个人监听 8094，mTLS）、server（只出站） | **无任何出口**（internal）；每个个人宿主一个网络，彼此不可达；个人实例的沙箱本身无网络，只经宿主内的中继 |
| plugin-*-sup / runtime-dsh-np-sup（规格 038） | 外部监督进程（172.30.120–124.10:9444，独立 PID 与网络命名空间，uid 10002）；server（与 data-plane，只对插件运行容器）只出站 | **无任何出口**；被监督的容器不在其上 |

这保证"整张图只有一条线跨出私有域"可以被网络层验证。

## 7.2 本地 / 单机：Docker Compose

`deploy/compose/docker-compose.yml`。默认 core 配置：edge、server、migrate（一次性）、runtime-dsh（runtime-host + DSH）、postgres（pgvector）、valkey、seaweedfs、openbao；步骤 3.1 起加入 data-plane；步骤 3.4 起加入模型网关：`model-gateway`（kernel 172.30.20.40 监听；app 172.30.10.60 与 egress 只出站），脚本化模型 `sim-model` 改在 app 网络（172.30.10.50），作为网关的本地后端，kernel 网络访问不到它；共享的宿主模型密钥移除，模型凭据按实例铸造（`model_token_key` 只给 server 与网关，ADR-0020）。步骤 3.6 起 app 网络为 internal，开发端口由 dev-ports 转发（基础设施模式：`pnpm stack:up postgres valkey seaweedfs openbao dev-ports`），冒烟逐容器探测外网并校验每个容器只接入其允许的网络：除模型网关外不可达，edge、dev-ports 因发布宿主端口保留出站路由（R21 剩余风险，4.6 关闭）。步骤 3.2 起加入合成临床数据连接器 `connector-synthetic`（内部网络 `connectors`，172.30.30.40；data-plane 在该网络的地址为 172.30.30.30）。工作目录卷 `/data/ws`：server 读写、运行时只读。edge 镜像（`deploy/docker/edge.Dockerfile`）在构建时打包 Web 应用（工作台与管理控制台）静态资源，与 `/api` 同源；哈希命名的资源长缓存，`index.html` 不缓存。步骤 3.1 起 `guling` 工具挂载由 data-plane 提供（规格 010）：服务之间一律用固定地址（edge 172.30.10.10、server 172.30.10.20、data-plane 172.30.10.30 / 172.30.20.30，在 ipam `ip_range` 动态范围之外），每个监听端口只绑定一个网络的地址（ADR-0018，消除 R13）；server 与 data-plane 之间以 Ed25519 服务令牌认证，密钥由 `pnpm stack:up` 生成一次并保留。密钥以 compose secrets 文件挂载；实体句柄主密钥 `handle_master_key`（步骤 3.3，规格 012）只挂载给 data-plane，本地以 `deploy/compose/.env` 的 `HANDLE_MASTER_KEY` 为唯一备份（不存在才生成、永不覆盖；步骤 4.3a 起迁入 OpenBao `platform/data-plane/handles`，`.env` 为不挂载的本地托管副本，备份为 OpenBao 快照 + 离线托管）。步骤 4.1 起 profile `sso`（规格 016，`COMPOSE_PROFILES=sso pnpm stack:up`）加入演示 IdP keycloak（`quay.io/keycloak/keycloak:26.4.7`、`start-dev`、只接 internal 网络 `sso`，172.30.40.10，无 `master` 管理员），edge 增加第二个监听 8081 作为 IdP 的独立源（宿主 `127.0.0.1:${SSO_PORT:-18081}`，浏览器以 `http://localhost:${SSO_PORT}` 访问，与工作台 `http://127.0.0.1:${EDGE_PORT}` 跨站），server 经 `sso` 网络访问后端通道；演示 realm 与 OIDC 密钥由 `pnpm stack:up` 按 `.env` 生成，密钥只挂载给 server。步骤 4.5 起（规格 018，ADR-0023）：SeaweedFS 锁定为 `chrislusf/seaweedfs:4.53`（按摘要锁定；T001 实测 3.99 不合格），启动参数关闭 `-s3.allowDeleteBucketNotEmpty`、`-s3.autoCreateBucket` 与内置 IAM，非 S3 组件只绑定 127.0.0.1，以 `user: 1000:1000`、只读根文件系统、`cap_drop: [ALL]`、`no-new-privileges` 运行，只接 internal 网络 `archive`，数据卷改名 `seaweed-archive`（旧卷属主为 root，不再使用）。新增 `archiver`（server 镜像，`node src/archiver-main.ts`；只读根文件系统、tmpfs `/tmp`、`cap_drop: [ALL]`、`mem_limit: 256m`；secrets `database_url_archiver`、`audit_signing_key`、`audit_public_keys`、`server_public_key`、`data_plane_public_key`、`archive_s3_secret_key`；健康检查为心跳文件在两轮间隔内更新）；server 新增 secret `audit_public_keys`（只有公钥）。`pnpm stack:up` 分两阶段：先启动除 archiver 外的服务，再为 `guling_archiver` 设置口令（只在其尚无口令时、以客户端计算的 SCRAM 校验值设置一次）、经 Admin 身份创建对象锁归档桶 `guling-audit-archive`（版本控制，本地默认保留 COMPLIANCE 1 天；生产 ≥ 186 天），然后启动 archiver 并打印审计签名公钥指纹。archiver 的 S3 身份只对归档桶有 Read / Write / List 与 `PutObjectRetention`、`GetObjectRetention`、`GetBucketObjectLockConfiguration`（实测仍不能缩短保留期、删除版本或删除桶），没有 Admin。步骤 4.3a 起（规格 019，ADR-0024）：OpenBao 改为生产形态——集成存储 raft（卷 `baodata`，`/openbao/file`，含 TLS 证书）、声明式文件审计设备（卷 `baoaudit`，值以 HMAC 记录；不可写时请求被拒）、两个监听（`172.30.10.73:8200` TLS 1.3，证书由 OpenBao 自身 PKI 签发、SAN 只有该 IP；`127.0.0.1:8201` 只在容器内可达，供引导与健康检查）、无 UI、只读根文件系统、`cap_drop: [ALL]` + `SETUID`/`SETGID`/`KILL`，健康 = 已解封（依赖它的服务在解封前不启动）；dev-ports 不再转发 OpenBao。postgres 改用 `POSTGRES_PASSWORD_FILE`、`pg_hba.conf`（每个角色只能从其固定地址连接，其余 IPv4 / IPv6 / 本地套接字一律拒绝）与 SCRAM；migrate 固定地址 172.30.10.15（所有者只能从此、容器内套接字与仅本地的 dev-ports 连接）；postgres、valkey、openbao 去掉全部能力后只补回必需的（不含 `NET_RAW`）。server、data-plane、模型网关、archiver 只挂载各自的 AppRole 引导文件（`role_id`、`secret_id`，地址绑定 /32）与公开的 OpenBao CA，以 `DATABASE_URL`（无口令）连接各自的角色，其余密钥全部从 OpenBao 取得；SeaweedFS 增加 `security.toml`（gRPC mTLS，独立签发者 `pki-seaweed/`；volume / filer JWT），由 `pnpm stack:up` 从 OpenBao 渲染。`pnpm stack:up` 的顺序：逐个构建镜像 → postgres → OpenBao（首次以 `config-bootstrap.hcl` 启动、初始化、解封、签发证书后以 `config.hcl` 重建并再次解封）→ migrate（0001–0018）→ 数据库引擎（`guling_bao` 以 SCRAM 校验值设置口令后立即 `rotate-root`；四个静态角色创建即轮换）→ KV 播种（只写不存在的路径）→ Transit（签名密钥与每租户 KEK）→ 策略与 AppRole → SeaweedFS 证书与 JWT → 其余服务 → 归档桶 → archiver。任一步失败即停止，不启动应用服务。
- **密码套件**（规格 021，4.3c 第一部分）：`GULING_CRYPTO`（缺省 `intl`）由 compose 传给 server、archiver、data-plane、模型网关、连接器、migrate 与阶段 9 的个人 / 创作 / 入库宿主、包源、插件运行器与数据插件运行器；每个进程在读取密钥与建立监听之前选择套件，`sm` 在第二部分（8.2）之前以 `crypto.sm-not-enabled` 拒绝。`stack:up` 在迁移之后、第一个租户之前调用 `crypto_suite_init`；`deploy/compose/openbao/policies/sm/` 的删减版策略集只由第二部分的切换应用。

其余可选 profile：`kb`（文档解析与知识入库）、`obs`（可观测）、`sandbox`（代码执行）。本地模型使用宿主机 Ollama，经 model-gateway 的 egress 网络访问。

### 连接器插件与非生产运行时宿主（规格 038，步骤 6.4）

- `runtime-dsh-np`：与 `runtime-dsh` 同一镜像，`HOST_CLASS=nonprod`，2g / 2 核 / `cpu_shares` 256 / 256 pids，`MAX_INSTANCES=2`，只接 `kernel-np`；`runtime-dsh` 设 `HOST_CLASS=production`。server 不以 `depends_on` 等待它。
- `plugin-runner-t1` / `t2`（试跑）与 `plugin-runner-p1` / `p2`（生产，profile `plugins-production`，T001b 之前不启动）：同一镜像 `guling-plugin-runner`，容器内 root，`cap_drop: [ALL]` 只加回 `SYS_ADMIN`、`SETUID`、`SETGID`、`SYS_CHROOT`，定制 seccomp `deploy/compose/seccomp/plugin-runner.json`，`no-new-privileges`、只读根、`cgroup: private`、独有的 `cgroup_parent` slice 与两个 tmpfs 命名卷；768m / 1 核 / 256 pids；`restart: always`、`init: true`。不使用 Docker 级 `runtime: runsc`：`runsc` 在镜像内（签名 apt 仓库 + SHA-512 校验），每次调用由运行器启动一个新的 gVisor 沙箱。
- 每个运行容器与 `runtime-dsh-np` 各配一个外部监督容器（`*-sup`），只读绑定被监督容器的 slice（与运行容器的两个卷）。
- gVisor 前提：Docker 守护进程的 cgroup v2；生产形态还要求 `userns-remap` 与 Yama `ptrace_scope = 1`（安装前检查，缺少即全部插件停用）。

### 个人运行时宿主（规格 039，步骤 9.1，已在 compose 中部署）

- `runtime-dsh-p1`（`kernel-p1`，172.30.22.20）、`runtime-dsh-p2`（`kernel-p2`，172.30.23.20），isolation profile 另有红队宿主 `runtime-dsh-prt`（`kernel-prt`，172.30.24.20，`redteam` 镜像）。每个宿主独占一个 internal 网络（模型网关 .40 的 8093 个人监听、data-plane .30 的 8094 个人监听、server 只出站），彼此不可达；各有独立宿主密钥、mTLS 客户端证书与外部监督进程（`runtime-dsh-p*-sup`，`SUP_MODE: personal`）。
- 镜像 `guling-dsh-runtime-personal`（运行时 Dockerfile 的 `personal` 目标）：`user 0:0`（启动器）、`init`、只读根、`cgroup: private`、`cap_drop: [ALL]` 加回 `SYS_ADMIN`、`SETUID`、`SETGID`、`SYS_CHROOT`、`CHOWN`、`DAC_OVERRIDE`，定制 seccomp `deploy/compose/seccomp/runtime-personal.json`，tmpfs `/var/lib/guling/p` 2560m、`/run/rh` 16m，5632m / 4 核 / 4096 pids；宿主进程经 `setpriv` 以 uid 10010、无能力、`no-new-privileges` 运行。
- 开发 CA、证书、宿主清单 `personal-hosts.json` 与 Valkey ACL 由 `pnpm stack:up` 生成在 `deploy/compose/.generated/`（`personal-tls/`、`valkey/`）；Valkey 设 `noeviction`，`stamp` 用户只能 `SET stamp:*` 与 `PING`。

### 内部包源（规格 040，步骤 9.2，已在 compose 中部署）

- `package-source`（镜像 `guling-package-source`，非 root、只读根、`cap_drop: [ALL]`）：`app` 网络 172.30.10.26 只用于连数据库（角色 `guling_pkgsrc`，只能执行 `auth_stamp_host` 与 `auth_pkg_instance`）与 Valkey（用户 `pkgstamp`，只能 `SET pkgstamp:*`）；8095 只绑在 `kernel-p1` / `kernel-p2` / `kernel-prt` 的 .50 地址上，mTLS 只接受个人宿主的客户端证书，个人宿主经 `RELAY_UPSTREAM_PKG` 与 `extra_hosts` 的 `package-source.kernel-pN` 访问。
- `runtime-dsh-pi`（规格 041，`kernel-pi`，172.30.25.20）：个人宿主镜像以 `HOST_CLASS=intake` 运行，只做插件入库；只读根、任务目录在 tmpfs、没有中继上游、不承载实例；只读挂载卷 `market-vulndb`（离线 Trivy 库，`stack:up` 从 `MARKET_VULNDB_DIR` 复制）。server 经 `RUNTIME_HOSTS_INTAKE` 与 OpenBao `platform/server/runtime-host-p/runtime-dsh-pi` 访问它；回收经 `/host/recycle` 与 `restart: always`。包源在开发 compose 中为 `PACKAGE_SOURCE_STORE=db+fixtures`。
- `runtime-dsh-pn1`（规格 043，`kernel-pn1`，172.30.26.20）：个人宿主镜像以 `HOST_CLASS=personal-nonprod` 运行，只承载创作实例；资源上限低于生产个人宿主（3 GiB、2 核、`MAX_INSTANCES=3`、数据预算 1536 MiB）；外部监督 `runtime-dsh-pn1-sup`（172.30.128.10）。server 经 `RUNTIME_HOSTS_AUTHORING` 与 OpenBao `platform/server/runtime-host-pn/runtime-dsh-pn1` 访问它；宿主清单中类别 `personal-nonprod`。
- 开发阶段只有夹具存储：`pnpm stack:up` 先运行 `pnpm plugin-fixtures:build --check`，产物在 `deploy/compose/.generated/plugin-fixtures/{default,isolation}/`（红队夹具只在 `isolation`）；server、数据平面与包源只在 `PLUGIN_FIXTURES_ENABLED=1` 且为开发形态时启用夹具。

### 数据插件运行器与合成数据源（规格 044，步骤 9.6，已在 compose 中部署）

- `data-runner-t1`（插件运行容器镜像，`RUNNER_CLASS=data`，固定于演示租户）只在控制网络 `data-run-t1`（172.30.140.0/24，`.20:8443` 监听；server `.10`、data-plane `.30` 只出站；OpenBao `.73` 的第二个 TLS 监听只供运行器的 AppRole）与数据源网络 `dsnet-t1`（172.30.141.0/24，运行器 `.20` 不监听）上；外部监督进程 `data-runner-t1-sup` 在 `data-run-t1-sup`（172.30.142.0/24）。三个网络都是 internal。
- 合成数据源 `synth-pg`（`.30`，TLS + SCRAM，只读 `synth_ro`）与 `synth-fhir`（`.31`，HTTPS）只在 `dsnet-t1`，网络别名即登记主机名 `synth-*.example.internal`。server、data-plane、个人宿主都不在 `dsnet-*` 上。
- `DATA_ALWAYS_DENY` 由 `tools/stack` 从 compose 文件逐个列出除 `dsnet-*` 外的全部网段；开发例外标记 `GULING_DEV_DATA_CARVEOUT=1` 只在 `GULING_DEPLOYMENT=compose-dev` 时允许；种子允许清单只有两个 `/32`。
- 运行器容量：每个就绪数据沙箱约 70 MiB 与约 50 个进程与线程；`data-runner-t1` 的 `pids_limit` 为 768（`DATA_SANDBOX_MAX` 缺省 8 加一个安装沙箱与运行器），监督进程 `SUP_EXPECT_PIDS_MAX` 同步。
- isolation profile（红队）另有：可控 DNS `ds-dns`（`dsnet-t1` `.53`，运行器以 `DATA_DNS_SERVERS` 指向它，覆盖记录之外转给 Docker 内置 DNS）、允许清单外的诱饵 `ds-decoy`（`.40`）与第二租户的数据源网络 `dsnet-t2`（172.30.144.0/24，只有合成数据源 `ds-t2-source` `.30`；没有第二个运行器）。
- **数据湖（规格 027，步骤 4.8）**：`connector-lake`（单副本）在 `connectors`（`.41:9102` 监听，只被 data-plane 访问）、合成数据湖网络 `lake`（172.30.70.0/24，`.20` 只出站到 `lake-synthetic` `.10`；dev-ports `.80` 只为宿主转发数据湖 5432，仅本地，R21 扩充）与连接器专用的 OpenBao 网络 `connsecrets`（172.30.71.0/24，`.20` 只出站到 OpenBao `.73` 的专用 TLS 监听；证书 SAN 含该地址）。两个网络都是 internal；kernel、合成连接器与 data-plane 到不了数据湖与专用监听。本地数据湖连接不加密（只含合成数据，R17 扩充），非合成数据源强制 TLS 1.3。

### 个人实例、数据插件与内部包源（ADR-0044–0047，2026-11-17 接受，阶段 9 实施，9.3 起尚未部署的部分）

- 个人运行时宿主 `runtime-dsh-p-*`（生产类）与 `runtime-dsh-pn-*`（非生产类，创作实例）：固定数量、按租户固定，容器设置同插件运行容器加 `CHOWN`、`DAC_OVERRIDE`（只给 `runsc`），各配外部监督进程；个人实例的沙箱无网络，不接入任何 compose 网络，只经宿主内的中继以 mTLS 到模型网关、data-plane（数据网关）与 `package-source`。
- 执行者池使用现有的共享运行时宿主 `runtime-dsh` 与 `kernel` 网络。
- 数据插件运行器（规格 044 起称 `data-runner-*`，ADR-0046 原文 `data-plugin-host-*`）：按租户静态固定，是唯一接入该租户数据源网络的组件；数据源网络的宿主侧出站规则只放通平台允许清单内钉住的地址（Linux 上验证）；server / data-plane → 运行器为 mTLS。
- `package-source`：只读，只经运行时宿主的中继可达，不接入 `kernel` 网络。
- 开发阶段只用 compose（Docker Desktop）；生产形态（Linux 用户命名空间加 Yama，或 Kubernetes 每实例一个 Pod 加 gVisor RuntimeClass）、持久磁盘配额与实例卷静态加密是 ADR-0044"生产与 Linux 前提"，试点前选定并实测。

### 执行者宿主（规格 024 批次 A，步骤 4.10a，已写入 compose、待栈验证）

- `runtime-dsh-exec`：与 `runtime-dsh` 同一镜像与 ADR-0014 基线，`HOST_CLASS=executor`，在 `kernel` 网络上（模型网关与数据平面的生产监听）；按租户固定（`POST /host/recycle` 后由 `runtime-dsh-exec-sup` 在网络 `runtime-dsh-exec-sup`（172.30.129.0/24）上确认重启，cgroup slice `guling-runtime-exec.slice`）；`MAX_INSTANCES` 2、`mem_limit` 2g、`pids_limit` 512、`cpus` 2。
- 卷：`dsh-instances-exec`（实例目录）与 `executor-work`（执行者工作目录，**只由 `runtime-dsh-exec` 挂载**；空间、非生产与个人宿主都不挂载它；执行者宿主不挂载 `workspaces`）。
- server：`RUNTIME_HOSTS_EXECUTOR`、`RUNTIME_HOST_SUPERVISOR_EXECUTOR`、`EXECUTOR_POOL_MAX_INSTANCES`（缺省 2）、`EXECUTOR_POOL_IDLE_MINUTES`（缺省 10）；宿主密钥 OpenBao `platform/server/runtime-host-exec`，监督密钥 `platform/server/plugin-supervisor/runtime-dsh-exec`。
- data-plane：读取 `MODEL_BACKENDS_FILE`（域内判定）；`CONNECTORS[].domain`（缺省 `external`；compose 中 `synth` 与 `lake` 为 `in-domain`）。

## 7.3 Kubernetes

Helm chart（`deploy/helm/guling`）：同样的部署单元（archiver 以 CronJob 调用 `--once`，ADR-0023）；runtime-host 以每实例一个 Pod 运行，DSH_HOME 用持久卷；NetworkPolicy 实现 7.1 的分区；数据库主从由客户方案或 CloudNativePG 提供。

## 7.4 运行时镜像

每个支持的 DSH 版本一个镜像：`guling-dsh-runtime:<dsh版本>-<古灵版本>`，内含 runtime-host、官方 DSH 包与对应方言的上下文插件；非 root、只读根文件系统。运行时池为每个实例记录内核描述（版本、方言、runtime-host 地址；镜像由 runtime-host 与版本一一对应），同一部署可同时运行两个 DSH 版本，实现按空间灰度。

## 7.5 多环境

| 环境 | 用途 | 数据 | 部署 |
|---|---|---|---|
| dev | 本地开发 | 合成数据 | docker compose（`pnpm stack:up`）或基础设施在 compose、应用在宿主机 |
| test | CI 与自动化测试 | 合成数据，每次重建 | docker compose（CI 中） |
| staging | 发布前验收、DSH 升级灰度预演 | 合成数据 | 与生产同形态（Helm） |
| prod | 客户生产 | 真实数据，不出客户环境 | Helm / 单机 compose |

环境差异只通过环境变量与密钥（OpenBao）表达，镜像相同；非生产环境禁止接入真实数据。

## 7.6 部署形态

| 形态 | 适用 | 说明 |
|---|---|---|
| 单机版 | 试点、小型租户 | docker compose 或 k3s 单节点 |
| 标准版 | 大型医院、集团、委办局 | Kubernetes 多节点，model-gateway 独立节点 |
| 全域内版 | 不允许云端调用 | 关闭出域网关，orchestrator 也用本地大模型 |
| 多租户 SaaS | 后期 | 单独立项 |

## 回填与迁移顺序（步骤 4.3b，规格 020）

- 干净数据卷一次迁移到 0020。存量数据卷：`migrate --to 0019` → 只启动 server 与 data-plane（archiver 停止）→ data-plane 容器内的句柄子命令 → `pnpm crypto:backfill prepare / run / finish`（一次性身份 `guling_backfill` + AppRole `guling-backfill`，都绑定 172.30.10.16，`pg_hba` 行只在窗口内）→ 停止 → 0020 → 启动全部服务。本地 `pnpm stack:up` 自动执行；生产按运维手册的仪式执行。
- compose 服务 `backfill`（profile `backfill`，server 镜像，只读根文件系统、去掉全部能力）只在窗口内运行。
- archiver 的严格闸门：明文列存在时默认拒绝启动（`archive.backfill-pending`，`level: fatal`）；`GULING_ALLOW_PLAINTEXT_ARCHIVE=1` 只在 `NODE_ENV` 明确为 development / test 时生效。

## 监督复核的部署（步骤 4.4，规格 022）

- 模型网关新增 app 网络上的内部监听 `172.30.10.60:8094`（只承载 `/internal/review` 与健康检查）；data-plane 与 server 经 `MODEL_GATEWAY_REVIEW_URL` 访问。
- 后端配置文件 `deploy/compose/model-backends.json` 由网关与 server 只读挂载；`IN_DOMAIN_HOSTS=host.docker.internal`。
- 本地栈缺省使用脚本化监督（sim-model 的 `sim-supervisor`，与网关共用哨兵种子）；`GULING_SUPERVISOR=ollama` 时网关经 egress 网络访问宿主上的 Ollama（`qwen2.5:7b`）。生产推理硬件与生产监督模型见 4.9 与 external-verification。
