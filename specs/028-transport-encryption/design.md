---
status: approved (autonomous, 2026-11-15)
spec: 028-transport-encryption
adrs: [ADR-0033, ADR-0014, ADR-0018, ADR-0020, ADR-0024, ADR-0026, ADR-0030, ADR-0031, ADR-0032]
---

# 服务间与数据库传输加密 设计

## 现状盘点（2026-11-15，4.3a 已合入；4.3b 进行中；4.6 / 4.7 / 4.8 已批准未实现）

| 对象 | 现状（文件） | 缺口 |
|---|---|---|
| OpenBao PKI | `tools/stack/src/openbao.ts`：`pki/`（根 ECDSA P-256，10 年；角色 `openbao-server` 只签 OpenBao 自身证书，IP SAN 172.30.10.73，90 天）；`pki-seaweed/`（SeaweedFS gRPC mTLS，CN `seaweedfs.internal`，90 天）。规格 025 设计新增 `pki-internal/`（Keycloak），未实现 | 没有为应用服务签发证书的角色与策略 |
| OpenBao 监听 | `deploy/compose/openbao/config.hcl`：`172.30.10.73:8200` TLS 1.3；`127.0.0.1:8201` 明文只供容器内引导与健康检查；集群端口 `172.30.10.73:8202`；规格 027 增加 `172.30.71.73:8200` | 无（已加密） |
| 应用监听 | `node:http`：data-plane `mcp.ts` / `internal.ts`，model-gateway `http.ts`，runtime-host `host.ts`，mcp-kit `connector.ts`，sim-model；server 为 Fastify（`app.ts`、`internal.ts`） | 全部明文 |
| 应用客户端 | 全局 `fetch` 以固定 IP 访问：data-plane `rpc.ts`（连接器）、`server-gateway.ts`（server）；server 以服务名 `runtime-dsh` 访问 runtime-host；`packages/secrets` 以 `node:https` 与 OpenBao CA 访问 OpenBao | 除 OpenBao 外全部明文 |
| runtime-host 认证 | 共享密钥 `RUNTIME_HOST_SECRET_FILE`（compose secret；规格 025 的 Secret 例外第 3 项）；镜像 `ALLOWED_ENV=DSH_HOME,DSH_AGENTS_HOME,DSH_TELEMETRY_DISABLED,NARB_DISABLE_NATIVE_CACHE` | 密钥与启动计划明文 |
| PostgreSQL | 无 `ssl`；`pg_hba.conf` 按角色 /32 的 `host … scram-sha-256`；客户端 `pg` 8.16.3（支持 `enableChannelBinding`） | 明文；Kubernetes 中失去按角色的绑定（R41） |
| valkey | `requirepass`，明文 6379；没有任何服务使用；规格 025 移入 profile `dev` | 明文 |
| SeaweedFS | gRPC mTLS（4.3a）；S3 本地 HTTP（`GULING_ALLOW_INSECURE_S3=1`），规格 025 生产改 TLS | 本地 S3 明文 |
| Keycloak | 本地 `start-dev` HTTP；规格 025 生产为 HTTPS（证书 SAN 含名称与固定 IP） | 本地后端通道明文 |
| 遥测（规格 026） | OTLP/HTTP 到 Collector（每服务令牌）；obs 内部明文（R46）；runtime-host 日志不收集 | 未加密 |
| 健康检查 | `fetch('http://<本容器地址>:<端口>/healthz')` | 改 TLS 后需要客户端证书 |
| 转发头 | `TRUSTED_PROXIES=172.30.10.10/32`；规格 025 Kubernetes 中为 Pod 网段加排除表 | 以地址判定 |

## 方案

### 1. 判定规则

每一条连接取以下目标之一，TLS 版本一律为 **1.3**（最低与最高都为 1.3），套件取 TLS 1.3 默认值。明文目标不存在。

- **`mtls`**：两端都能出示 / 校验客户端证书。服务端按允许列表核对客户端的 DNS 身份。
- **`tls-server-auth`**：一端不能出示或校验客户端证书。客户端认证沿用已有的应用层方式。每一行在清单中写明理由，取值只有：
  - **R-DSH**：DSH 是不可修改的第三方内核，不能出示客户端证书；
  - **R-BAO**：OpenBao 的客户端在取得证书之前就要连接它（第 11 节）；
  - **R-RELAY**：客户端是转发浏览器流量的中继，没有可区分的客户端身份（edge → Keycloak / Grafana）；
  - **R-3P**：第三方组件不支持或不需要客户端证书，且有自己的认证（Keycloak 后端通道的客户端密钥、obs 后端的管理密钥、S3 的 SigV4、数据库口令）。

**身份按名称**（安全审查 H1）：每个客户端以 `<身份>.guling.internal` 连接。名称从不经 DNS 解析，而是由 compose 的 `extra_hosts` 与 Kubernetes 的 `hostAliases` 写进每个客户端容器的 `/etc/hosts`，固定到清单中的地址（规格 025 第 4 节的"不依赖 DNS"不变）。同一名称在不同客户端中可以解析到不同网络上的地址（例如 data-plane 对 server 是 app 地址，对运行时是 kernel 地址）。每个校验方都按名称核对。

### 2. 连接清单

"连接名"省略后缀 `.guling.internal`；compose 地址按 `deploy/compose/docker-compose.yml` 与规格 018–027；"K8s"列中 `CIP` 指规格 025 的固定 ClusterIP（`hostAliases` 指向它）。✱ 表示随 4.7 / 4.8 启用；"仅本地"的行不在单机生产与 chart 中。

| # | 发起方 → 接收方 | 连接名 → compose 地址:端口（网络） | K8s | 目标（理由） | 客户端认证 |
|---|---|---|---|---|---|
| 1 | edge → server `/api` | `server` → 172.30.10.20:8080（app） | CIP | mtls | edge 证书；会话 Cookie |
| 2 | edge → keycloak | `keycloak` → 172.30.40.10:8443（sso） | CIP | tls-server-auth（R-RELAY） | 无（浏览器流量） |
| 3 | edge → grafana ✱ | `obs` → 172.30.61.40:3000（obs-ui） | CIP | tls-server-auth（R-RELAY） | Grafana 账户 |
| 4 | server → data-plane 内部接口 | `data-plane` → 172.30.10.30:8092（app） | CIP | mtls | server 证书；服务令牌 |
| 5 | data-plane → server 内部接口 | `server` → 172.30.10.20:8081（app） | CIP | mtls | data-plane 证书；服务令牌 |
| 6 | server → runtime-host | `runtime-<版本>` → **172.30.20.20**:7070（kernel，新固定地址） | CIP | mtls | server 证书（取代共享密钥） |
| 7 | runtime（DSH）→ data-plane MCP | `data-plane` → 172.30.20.30:8091（kernel） | CIP | tls-server-auth（R-DSH） | 会话上下文令牌（受众、主体、类型校验） |
| 8 | runtime（DSH）→ 模型网关 | `model-gateway` → 172.30.20.40:8090（kernel） | CIP | tls-server-auth（R-DSH） | 实例模型凭据 `glm3_` |
| 7′ / 8′ | 退路（第 7 节）：DSH → runtime-host 回环转发 → data-plane MCP / 模型网关 | `127.0.0.1:18091` / `:18090`（容器内，不经链路）→ 同第 7、8 行 | 同 | 上游为 mtls（runtime-host 身份，`client_flag`） | 同第 7、8 行，另加 runtime-host 证书 |
| 9 | data-plane → 网关复核接口 | `model-gateway` → 172.30.10.60:8091（app） | CIP | mtls | data-plane 证书；服务令牌 |
| 10 | data-plane → 连接器 | `connector-<名称>` → 172.30.30.40:9101 等（connectors） | CIP | mtls | data-plane 证书；连接器令牌 |
| 11 | server / data-plane / 网关 / archiver → postgres | `postgres` → 172.30.10.70:5432（app） | CIP | mtls（`clientcert=verify-full`）+ SCRAM | 证书 CN = 角色名；口令 |
| 12 | migrate → postgres（所有者） | `postgres` → 172.30.10.70:5432 | Job → CIP | tls-server-auth（R-3P）+ SCRAM | 所有者口令（离线保管、只在迁移窗口取出） |
| 13 | OpenBao → postgres（`guling_bao`） | `postgres` → 172.30.10.70:5432 | CIP | mtls + SCRAM（K8s 必须；compose 按 T001，退路为 tls-server-auth（R-3P）+ SCRAM） | 证书 CN `guling_bao`；口令 |
| 14 | 服务、`secret-issuer`、渲染初始化容器 → OpenBao | 172.30.10.73:8200（app，不变） | CIP | tls-server-auth（R-BAO） | AppRole（/32）/ Kubernetes 认证 |
| 15 | connector-lake → OpenBao 专用监听 ✱ | 172.30.71.73:8200（connsecrets） | CIP:8203 | tls-server-auth（R-BAO） | 同上 |
| 16 | OpenBao 集群端口 | 172.30.10.73:8202（单节点无流量） | Pod | OpenBao 内部 mTLS（不变） | OpenBao 自身 |
| 17 | archiver → SeaweedFS S3 | 4.6 定义的名称 → 172.30.50.10:8333（archive） | CIP | mtls（T001）或 tls-server-auth（R-3P）+ SigV4 | archiver 证书 / SigV4 |
| 18 | archiver → 外部对象锁存储 | values `archive.external` | — | tls-server-auth（R-3P）+ SigV4 | SigV4 |
| 19 | SeaweedFS 18333 gRPC | 172.30.50.10:18333 | — | mtls（4.3a，不变） | `pki-seaweed` 证书 |
| 20 | server → keycloak 后端通道 | `keycloak` → 172.30.40.10:8443（sso） | CIP | tls-server-auth（R-3P） | OIDC 客户端密钥 |
| 21 | keycloak → keycloak-db | `keycloak-db` → 172.30.40.20:5432（sso） | CIP | tls-server-auth（R-3P）+ SCRAM | 口令 |
| 22 | 服务 → Collector OTLP ✱ | `collector` → 172.30.10.90:4318–4322（app） | CIP | mtls + 每服务令牌 | 平台证书（只核对链）；令牌决定身份 |
| 23 | Collector / vmalert / Grafana / VictoriaMetrics 之间 ✱ | `obs` → obs、alerting 网络上的后端 | CIP | tls-server-auth（R-3P） | 各自的管理密钥 |
| 24 | connector-lake → 合成数据湖 ✱（仅本地） | `lake-synthetic` → 172.30.70.10:5432（lake） | — | tls-server-auth（R-3P）+ SCRAM | 分级角色口令 |
| 25 | connector-lake → 真实数据湖 ✱ | values `connectors[].egress` | 同 | tls-server-auth（R-3P）+ SCRAM | 同上 |
| 26 | 模型网关 → sim-model（仅本地） | `sim-model` → 172.30.10.50:18900（app） | — | tls-server-auth（R-3P） | 无（脚本化模型） |
| 27 | 宿主工具 → dev-ports → postgres / valkey / S3（仅本地） | 127.0.0.1:15432 等 | — | TLS 端到端（dev-ports 只做 TCP 转发） | 见第 9、10 节 |
| 28 | 客户端 → valkey（当前无；冒烟探测） | `valkey` → 172.30.10.71:6379（app） | — | mtls（只核对链）+ 口令 | 平台证书 |
| 29 | OpenBao → API server | `network.apiServer` | — | Kubernetes 自身 TLS | 服务账号令牌 |
| 30 | 健康检查、kubelet 探针 | 容器内 `127.0.0.1:8099` | `exec` | 回环（不经链路，不计入） | — |

**域外**（不在 NFR-SEC-007 范围）：浏览器 ↔ edge、模型网关 → 外部后端（规格 022 的地址钉住照常）、Alertmanager → 外部接收方。

**单一用途签发者的例外**：OpenBao 的证书（`pki/`，只签 OpenBao 一个身份）与 SeaweedFS 的证书（`pki-seaweed/`）不改。客户端只为这两个连接分别信任对应的根，根下没有其他身份，按地址连接不会混淆身份。4.3a 与规格 025 的做法不变。

本表编码为 `tools/stack/src/tls-inventory.ts`，供 AC1 的交叉核对与 AC11 的覆盖判定使用；每行带 `exercisedBy`（触发它的冒烟步骤）。

### 3. 内部 PKI：`pki-internal/`

- **签发者**：OpenBao PKI，参数与已有挂载相同（ECDSA P-256 根，10 年，`-max-lease-ttl=87600h`，私钥不可导出）。4.6 未合入时由本步以规格 025 的同一定义创建（幂等）。与 `pki/`、`pki-seaweed/` 分开。客户 CA 可作为其上级（`intermediate/generate/internal` + `set-signed`）。
- **身份与角色**（`pki-internal/roles/<身份>`）：

| 身份 | 类别 | CN | 允许的 DNS 名 | `server_flag` / `client_flag` | `max_ttl` | `no_store` |
|---|---|---|---|---|---|---|
| `server` | A | `guling_app` | `server.guling.internal` | ✓ / ✓ | 24h | true |
| `data-plane` | A | `guling_dataplane` | `data-plane.guling.internal` | ✓ / ✓ | 24h | true |
| `model-gateway` | A | `guling_gateway` | `model-gateway.guling.internal` | ✓ / ✓ | 24h | true |
| `archiver` | A | `guling_archiver` | `archiver.guling.internal` | ✗ / ✓ | 24h | true |
| `connector-lake` ✱ | A | 同 DNS 名 | `connector-lake.guling.internal` | ✓ / ✗ | 24h | true |
| `openbao-login-check` ✱ | A | 同 DNS 名 | `openbao-login-check.guling.internal` | ✗ / ✓ | 24h | true |
| `runtime-host` | B | 同 DNS 名 | `runtime-*.guling.internal`（唯一允许模式的角色） | ✓ / ✗（退路时 ✓ / ✓） | 720h | false |
| `connector-<名称>` | B | 同 DNS 名 | `connector-<名称>.guling.internal` | ✓ / ✗ | 2160h | false |
| `edge` | C | 同 DNS 名 | `edge.guling.internal` | ✗ / ✓ | 720h | false |
| `postgres` | C | 同 DNS 名 | `postgres.guling.internal` | ✓ / ✗ | 2160h | false |
| `openbao-db` | C | `guling_bao` | `openbao.guling.internal` | ✗ / ✓ | 2160h | false |
| `valkey`（仅本地） | C | 同 DNS 名 | `valkey.guling.internal` | ✓ / ✗ | 2160h | false |
| `keycloak`（4.6）、`keycloak-db` | C | 同 DNS 名 | `keycloak[-db].guling.internal` | ✓ / ✗ | 2160h | false |
| `collector` ✱ | C | 同 DNS 名 | `collector.guling.internal` | ✓ / ✓ | 2160h | false |
| `obs` ✱ | C | 同 DNS 名 | `obs.guling.internal` | ✓ / ✓ | 2160h | false |
| `lake-synthetic` ✱、`sim-model`（仅本地） | C | 同 DNS 名 | `<身份>.guling.internal` | ✓ / ✗ | 2160h | false |
| `dev-<服务>`（仅本地，宿主开发模式） | A′ | 同对应服务 | 同对应服务 | 同对应服务 | 24h | true |

- **角色参数**：`allowed_domains` 只列本行，`allow_bare_domains=true`，`allow_subdomains=false`，`allow_glob_domains` 只对 `runtime-host` 为 true，`allow_wildcard_certificates=false`，`allow_localhost=false`，**`allow_ip_sans=false`**，`allowed_uri_sans` 与 `allowed_other_sans` 为空，`key_type=ec`、`key_bits=256`，`generate_lease=false`，`not_before_duration=30s`。CN 中的下划线需要关闭主机名校验（`cn_validations=["disabled"]` 或 `enforce_hostnames=false`，T001 核对写法；DNS SAN 仍是合法主机名）。
- **策略**：
  - 每个 A 类服务增加 `path "pki-internal/issue/<本身份>" { capabilities = ["update"] }`，以及 `pki-internal/crl/pem` 的 `read`（CRL 本身公开，经已认证的客户端读取以复用连接与 CA 校验）；
  - **新策略 `guling-cert-renew`**（安全审查低项）：只有 B / C 类身份的 `pki-internal/issue/<身份>`、`pki-internal/revoke`，以及 `openbao-db` 证书写入所需的最小路径（T001 决定：数据库配置的证书字段经 `allowed_parameters` 限定，或改为第 9 节的文件方式而不需要写配置）。它以 `generate-root` 仪式签发，15 分钟、限次，代替完整的 `guling-ops`（规格 025 的仪式流程不变，只换策略）；
  - `guling-ops` 不获得任何 `pki-internal/issue/*`；
  - 公共拒绝片段增加 `pki-internal/sign*`、`sign-verbatim*`、`root*`、`intermediate*`、`roles*`、`config*`、`issuer*`、`tidy*` 的显式拒绝；服务策略另拒绝 `revoke`；
  - 规格 025 / 026 的渲染策略（`guling-render-keycloak`、`-keycloak-db`、`-collector`）各加自己身份的 `issue`。
  - **自动续期身份 `guling-cert-auto`**（协调者决定 N2，仿照规格 025 的 `guling-issuer`）：策略**只有** `pki-internal/issue/edge` 与 `pki-internal/issue/runtime-host` 两条 `update`，加公共拒绝片段；不能读 KV、不能签发令牌、不能吊销、不能触碰其他角色。
    - compose（单机生产）：AppRole，`secret_id_bound_cidrs` 与 `token_bound_cidrs` 为一次性服务 `cert-renewer`（profile `issuer`，server 镜像，入口 `cert-renewer-main.ts`）的固定地址 `172.30.10.18/32`；令牌 `token_ttl=5m`、`token_num_uses=4`；自身的 `secret_id` 存于宿主 `/etc/guling/cert-renewer/secret_id`（root、0400），与 `guling-issuer` 同样处理。
    - Kubernetes：CronJob `cert-renewer` 的服务账号绑定 Kubernetes 认证角色 `cert-renewer`（同一策略）；RBAC 只允许 `update` 两个 Secret（`resourceNames: [guling-edge-internal-tls, guling-runtime-host-tls]`），该服务账号登记到规格 025 的 RBAC 检查允许清单；不需要 `exec`。
    - 运行：宿主定时器 `guling-cert-renew.timer`（单机生产）/ CronJob（Kubernetes）每 10 天运行一次，每次都换新这两张证书（30 天证书因此始终剩余 ≥ 20 天，连续两次失败仍有余量）。
    - OpenBao 审计记录每次签发；不在定时窗口或来自非预期地址即告警 `openbao.cert-renewer-unexpected-use`（复用规格 025 的审计核对入口）。
    - 仪式只用于 90 天证书的续期（约每 60 天）、吊销与策略变更。
- **CRL**：`pki-internal/config/crl`：`expiry=168h`、`auto_rebuild=true`、`auto_rebuild_grace_period=120h`（剩余不足 5 天即重建，因此刚取得的 CRL 至少还有 5 天）；`config/auto-tidy` 开启（清理已过期证书，安全缓冲 72 小时）。由引导以根令牌配置一次。
- **信任包**：`internal-ca.pem`（全部活动签发者）为公开文件；compose 中每个使用者各一份（规格 025 的属主规则），Kubernetes 中为 ConfigMap。OpenBao 客户端只为 OpenBao 连接信任 `openbao_ca`（不变）。
- **签发者轮换**（CA 泄露的应急，运维手册）：`root/rotate/internal` → 信任包含新旧 → 默认签发者切换 → A 类滚动重启、B / C 类 `secrets:renew certs --force` → 移除旧签发者。

### 4. 身份校验

- **客户端校验服务端**（`packages/tls` 的 `checkPeer`）：
  1. 证书链到 `internal-ca.pem`，在有效期内；
  2. 对 B / C 类服务端身份，序列号不在当前 CRL 中（第 5 节）；
  3. Node 默认的 `checkServerIdentity(连接名, cert)`：DNS SAN 必须包含连接所用的名称；
  4. 证书带任何 IP SAN 即拒绝（内部 CA 不签发 IP SAN，出现即说明签发路径异常）。
  期望名称写在调用方配置中（`https://data-plane.guling.internal:8092`），不从地址推断。
- **服务端校验客户端**（mtls 监听）：`requestCert: true`、`rejectUnauthorized: true`、`ca: internal-ca.pem`（B / C 类客户端身份另加 `crl`）；握手后取对端证书：不得含 IP SAN，DNS SAN 必须恰有一个 `*.guling.internal` 名且在允许列表中，否则立即销毁连接并记 `tls.peer-denied`（只含监听、对端身份、序列号与原因码）。
- **第三方校验方**：nginx 以 `proxy_ssl_name <名称>` 与 `proxy_ssl_verify on` 按名称校验；Go 客户端（Collector、vmalert、OpenBao 的数据库插件）以连接名作为服务器名校验；JDBC 以 `sslmode=verify-full` 按连接名校验；node-postgres 按连接名校验。
- **允许列表**：

| 监听 | 允许的客户端身份 |
|---|---|
| server `/api` 8080 | `edge` |
| server 内部接口 8081 | `data-plane` |
| data-plane 内部接口 8092 | `server` |
| data-plane MCP 8091 / 网关 8090 | 无客户端证书（R-DSH）；退路时只允许 `runtime-host` |
| 网关复核接口 8091 | `data-plane` |
| runtime-host 7070 | `server` |
| 连接器 | `data-plane` |
| Collector 接收端 ✱ | 任意内部 CA 证书（Collector 不能按 SAN 授权，身份由每接收端令牌决定） |
| valkey | 任意内部 CA 证书（另需口令） |
| postgres | CN = 请求的角色名（`clientcert=verify-full`） |

- **转发头**：server 的 `/api` 只接受 edge 身份，该监听上 `X-Forwarded-For` 按 edge 写入的值采信（edge 覆盖而不是追加）。`TRUSTED_PROXIES` 与 `TRUSTED_PROXIES_EXCLUDE` 删除。
- **一个服务能否冒充另一个**：它的 OpenBao 策略只能签发自己的角色，角色只允许自己的 DNS 名；签不出带 IP SAN 的证书；因此即使占据了他人的地址，也拿不出能通过按名称校验的证书。`openbao-policies.isolation.test.ts` 与 `packages/tls` 单测覆盖这两点。

### 5. 证书类别、签发、轮换与吊销

| 类别 | 组件 | 签发方式 | 有效期 / 续期点 | 私钥位置 |
|---|---|---|---|---|
| A | OpenBao 客户端（server、data-plane、model-gateway、archiver、✱ connector-lake、✱ 登录核对） | 进程内以自己的 OpenBao 令牌调用 `pki-internal/issue/<身份>` | 24 小时 / 剩余 50%（±10% 抖动） | 只在进程内存 |
| B | 古灵自己的、不能访问 OpenBao 的进程：runtime-host、非 OpenBao 客户端的连接器 | runtime-host：`guling-cert-auto` 每 10 天自动换新；连接器：`pnpm secrets:renew certs`（本地根令牌，`stack:up` 自动；生产为 `guling-cert-renew` 令牌） | runtime-host 30 天 / 每 10 天换新；连接器 90 天 / < 30 天 | compose：宿主目录（R40）；K8s：`kubernetes.io/tls` Secret |
| C | 第三方组件与 `openbao-db` | 同 B；keycloak、keycloak-db、collector 在 K8s 中沿用规格 025 / 026 的渲染初始化容器 | edge 30 天 / 每 10 天由 `guling-cert-auto` 换新；其余 90 天 / < 30 天 | 同 B；`openbao-db` 见第 9 节 |

- **A 类用 `issue` 而不是 `sign`**：`node:crypto` 没有 CSR 构造器；`issue` 的私钥只经 TLS 到达进程，OpenBao 本就持有全部密钥；`no_store=true`。
- **edge 与 runtime-host 为 30 天**（安全审查 M2）：两者分别面向互联网与运行不可信的内核，私钥暴露面最大。这两张证书由窄权限的自动续期身份 `guling-cert-auto` 每 10 天换新（第 3 节），不需要仪式。剩余：宿主 root 可以借该身份签出这两张证书，这等同于宿主已被攻破（R51 (i)，与 R45 同类）。
- **吊销**（B / C 类）：
  - `pnpm secrets:revoke-cert <身份> <序列号>`（`guling-cert-renew` 令牌）调用 `pki-internal/revoke`，随后 `secrets:renew certs --force <身份>` 换新；
  - **OpenBao 客户端校验方**（server、data-plane、model-gateway、archiver）每 10 分钟经自己的 OpenBao 连接读取 `pki-internal/crl/pem`，交给 `packages/tls` 的 `crl` 选项（`setSecureContext` 与 Agent 重建）；
  - **非 OpenBao 客户端的校验方**中，只有 nginx（edge → keycloak）、Collector / vmalert / Grafana（→ obs）与 Keycloak（→ keycloak-db）会校验 B / C 类证书。它们的 CRL 文件随证书目录投放，由 `pnpm secrets:renew crl` 每天刷新：它只读取未认证的 CRL 端点（compose 中经 `docker compose exec openbao` 访问容器内监听；Kubernetes 中经 `kubectl exec openbao-0`），不需要令牌，由宿主定时器 / 部署身份的 CronJob 运行；
  - **失败即拒绝**：CRL 的 `nextUpdate` 已过，或超过 24 小时未成功刷新，`packages/tls` 对依赖该 CRL 的校验一律失败并告警 `tls.crl-stale`；OpenSSL 对过期 CRL 本就校验失败（nginx）。不支持加载 CRL 的第三方客户端由 T001 列出，登记到 R51，只靠有效期与签发者轮换；
  - runtime-host 与连接器只校验 A 类客户端（server、data-plane），不需要 CRL。
  - **postgres 的 CRL 作用于全部客户端证书**（安全审查 N1）：`ssl_crl_file` 不区分类别，CRL 过期时 A 类服务的数据库连接也会全部失败，平台随之停止。因此：
    - 宿主定时器 `guling-crl-refresh.timer`（单机生产，每天）/ 部署主机上的同名定时任务（Kubernetes，经部署身份）运行 `pnpm secrets:renew crl`，刷新全部 CRL 文件，对 postgres 随后 `pg_ctl reload`（或按 T001 结论改用 `ssl_crl_dir` 的按需加载而无需重新加载）；本地由 `stack:up` 与冒烟前的检查执行；
    - `secrets:renew certs --check` 的 `tls.crl-stale`（剩余 ≤ 3 天）给出至少 3 天的处置时间；
    - 冒烟 `pgTlsCheck` 断言 postgres 当前 CRL 剩余 > 3 天；
    - T001 第 5 项（gate）核对 PostgreSQL 17 的 CRL 重读方式。
- **重新加载（零停机）**：

| 组件 | 方式 |
|---|---|
| A 类服务（Node） | `tls.Server.setSecureContext()`；客户端在下一次建连时取新证书（`ssl` 与 Agent 的选项以 getter 提供）；已建立的连接不受影响 |
| runtime-host、连接器 | 每 30 秒轮询证书目录；新证书与私钥匹配、链到信任包、未过期、无 IP SAN 才替换，否则保留旧的并记 `tls.reload-failed` |
| postgres | 写入新文件后 `pg_ctl reload`（compose：`docker compose exec`；K8s：部署工具 `kubectl exec postgres-0`）；不断开已有连接 |
| edge（nginx） | 内部客户端证书以变量路径配置（`proxy_ssl_certificate $edge_cert;`，nginx ≥ 1.21 按连接读取，T001 核对），换新无需重新加载；不支持时写入新文件后 `nginx -s reload` |
| valkey | `CONFIG SET tls-cert-file <同一路径>` 触发重读（T001；不行则重启，valkey 无业务流量） |
| keycloak | `https-certificates-reload-period`（T001）；K8s 中沿用规格 025 的初始化容器与滚动重启（SSO 短暂不可用，不在数据路径上） |
| keycloak-db、collector、obs、lake-synthetic、sim-model | 重启（无业务数据路径或只有本地合成数据；发送方重试） |
| `openbao-db` | 第 9 节 |

- **文件挂载**：compose 中 B / C 类证书以**目录**绑定挂载，写临时文件再改名；单机生产目录在 `/etc/guling/tls/<组件>/`，属主为使用者的容器用户，0400 / 0500（规格 025 第 9 节的属主表扩展）。Kubernetes 中 Secret 以卷挂载（不用 `subPath`）。
- **到期告警**：
  - A 类：续期连续失败到剩余 25% 时 `tls.renew-failing`；
  - B / C 类：`pnpm secrets:renew certs --check`（只读证书文件，不需要令牌）每天运行（单机生产 `guling-cert-check.timer`；Kubernetes CronJob `cert-check`，只投射各 Secret 的 `tls.crt`），过了续期点仍未续期即 `tls.cert-expiring`：30 天证书在剩余 ≤ 14 天时（自动续期已连续失败），90 天证书在剩余 ≤ 21 天与 ≤ 7 天时；
  - **CRL 文件**（安全审查 N1）：同一检查读取每个投放的 CRL 文件（postgres、edge、obs、keycloak-db），`nextUpdate` 剩余 ≤ 3 天即告警 `tls.crl-stale`（OpenBao 在剩余 5 天时已重建，正常刷新下不会触发）；
  - 客户端导出 `guling_tls_peer_cert_not_after_seconds{peer}`，4.7 的规则据此告警；
  - 4.7 未合入时只写 `level: alert` 日志，告警目录登记由后合入者负责。

### 6. `packages/tls`

新包，只依赖 `node:tls`、`node:https`、`node:crypto` 与 `@guling/core` 的 `MetricsPort`，无第三方依赖。`packages/kernel-dsh` 不得依赖它。

- `TlsIdentity`：`current(): { cert, key, ca, crl? }`、`onChange(cb)`、`notAfter()`；实现 `issuedIdentity(issuer, { role, ttl })`（由 `packages/secrets` 的 `PkiIssuer` 供给，`CertificateIssuer` 接口）与 `fileIdentity(dir)`。
- `CrlSource`：`openBaoCrl(client, intervalMs = 600_000, maxStalenessMs = 86_400_000)` 与 `fileCrl(path)`；过期即进入拒绝状态。
- `serverOptions(identity, { clientAuth: 'required' | 'none', allow, crl? })`：TLS 1.3 固定；返回 `node:https` 选项与 `secureConnection` 钩子（名称身份、IP SAN 拒绝）。
- `tlsFetch(identity, { crl? })`：与全局 `fetch` 签名相同，内部为 `node:https.request` 与保持连接的 `https.Agent`（`ca`、`cert`、`key`、`crl`、`minVersion`、`maxVersion`、`checkServerIdentity = checkPeer`、`maxCachedSessions`）。响应体以 `Readable.toWeb` 转为流。目标名称来自 URL 主机名，由 `/etc/hosts` 解析。
- `pgSsl(identity, { crl })`：node-postgres 的 `ssl` 选项（getter 形式，`servername` 为连接名）与 `enableChannelBinding: true`。
- `healthServer(port = 8099)`：只绑定 `127.0.0.1`。
- 指标：`guling_tls_handshakes_total{side,peer,result}`、`guling_tls_peer_denied_total{listener}`、`guling_tls_cert_not_after_seconds{identity}`、`guling_tls_peer_cert_not_after_seconds{peer}`、`guling_tls_crl_age_seconds`。
- **TLS 参数只在本包中设置**（AC16，NFR-CMP-001）：`tools/stack/test/tls-params.test.ts` 扫描其余工作区源码，出现 `minVersion`、`maxVersion`、`ciphers`、`ecdhCurve`、`secureProtocol`、`sigalgs` 即失败（`packages/secrets` 访问 OpenBao 的既有选项迁入本包后同样经它设置）。
- **不用 `undici` 作为 `dispatcher`**：新增依赖，且与 Node 24 内置 undici 的主版本可能不同。
- **测试用证书**：`packages/tls/test/mint.ts` 以 `node:crypto` 加最小 DER 编码器在内存中签发测试 CA、叶证书（含或不含 IP SAN）与 CRL。私钥不落盘、不提交。

**各服务的接线**（组合根注册）：

- server：Fastify `https`（`/api` 允许 `edge`，内部接口允许 `data-plane`）；`trustProxy` 按连接身份；对 runtime-host、data-plane 的调用用 `tlsFetch`；CRL 来自 OpenBao。
- data-plane：`mcp.ts`（`none`）、`internal.ts`（允许 `server`）；`rpc.ts` 与 `server-gateway.ts` 用 `tlsFetch`。
- model-gateway：8090（`none`）与复核接口（允许 `data-plane`）。
- runtime-host、mcp-kit 连接器：`fileIdentity`。
- archiver：数据库、S3（第 13 节）、OTLP。
- 健康检查：compose `healthcheck` 与 Kubernetes `exec` 探针访问 `http://127.0.0.1:8099/healthz`。
- **名称固定**：compose 每个客户端服务写 `extra_hosts`（例如 server：`data-plane.guling.internal:172.30.10.30`、`runtime-<slug>.guling.internal:172.30.20.20`、`postgres.guling.internal:172.30.10.70`、`keycloak.guling.internal:172.30.40.10`）；chart 每个 Pod 写 `hostAliases`（IP 为 CIP），由同一份清单数据渲染。
- **配置**：`TLS_IDENTITY`、`TLS_DIR`（B 类）、`INTERNAL_CA_FILE`、`HEALTH_PORT`；服务地址一律为 `https://<身份>.guling.internal:<端口>`。生产中出现 `http://` 内部地址、IP 字面量地址或缺少任一项即拒绝启动；数据库 URL 中出现 `sslmode`、`sslcert`、`sslkey`、`sslrootcert`、`ssl` 参数即拒绝启动（安全审查低项：URL 不得覆盖 TLS 配置）。不存在关闭 TLS 的开关。

### 7. DSH 发起的连接（清单第 7、8 行）

- DSH 是不可修改的第三方内核（ADR-0002），它的 MCP 客户端与模型客户端都不能出示客户端证书。
- **做法**：
  - server 编译 profile 时写 `https://data-plane.guling.internal:8091/mcp` 与 `https://model-gateway.guling.internal:8090/v1`；
  - 运行时容器的 `extra_hosts` / `hostAliases` 把两个名称固定到 kernel 网络地址（172.30.20.30、172.30.20.40）；
  - 方言的 `launch.env` 为 DSH 进程注入 `NODE_EXTRA_CA_CERTS=/opt/guling/internal-ca.pem`（运行时镜像内的公开信任包，随镜像或只读挂载提供）；
  - 运行时镜像 Dockerfile 的 `ALLOWED_ENV` 加入 `NODE_EXTRA_CA_CERTS`（ADR-0014 修订，见 ADR-0033）。`packages/kernel-dsh/test/runtime-images.test.ts` 已断言 `ALLOWED_ENV` 覆盖方言的 `launch.env` 键，加入后该测试即覆盖它；另加用例 `REQ-KER-005 运行时镜像只为 DSH 放行 NODE_EXTRA_CA_CERTS，且值为镜像内的信任包路径`。
  - DSH 按 Node 默认行为校验证书链与名称。
- **全局信任为什么在这里可以接受**：ADR-0024 否决 `NODE_EXTRA_CA_CERTS`，是因为模型网关会向外部发请求。DSH 所在的 kernel 网络没有出口，它能连到的只有 data-plane 与模型网关，内部 CA 本就是它们的签发者。古灵自己的服务仍不用它（ADR-0024 修订）。
- **客户端认证**：会话上下文令牌（ADR-0010）与实例模型凭据（ADR-0020 / 0024）。TLS 层的客户端证书只能代表整个运行时容器（R11），增益有限。
- **契约测试**：`packages/kernel-contract/src/tool-server.ts` 增加 TLS 模式（测试 CA 由 `mint.ts` 签发，名称经测试进程的 hosts 映射或 `127.0.0.1` 上的名称证书）；用例"DSH 经 HTTPS 调用 MCP 工具与模型端"与负例"未知 CA 时调用失败"。DSH 接触面清单第 3、5、11 行登记。
- **退路**（T001 判定不通过时）：
  - runtime-host 在 `127.0.0.1:18091` 与 `127.0.0.1:18090` 上监听（只绑定回环），只转发到两个固定上游 `https://data-plane.guling.internal:8091` 与 `https://model-gateway.guling.internal:8090`，上游写死在配置中，不接受请求指定的目标（不是通用代理；`CONNECT` 与绝对 URI 请求一律拒绝）；
  - runtime-host 以 `runtime-host` 身份发起 mTLS，因此其 PKI 角色改为 `client_flag=true`；data-plane MCP 与网关 8090 改为 `clientAuth: 'required'`、只允许 `runtime-host`；
  - DSH 的地址改为回环地址；清单第 7′、8′ 行生效；
  - 代价：工具调用热路径多一跳，重测 AC13。

### 8. runtime-host（清单第 6 行）

- compose 中 `runtime-dsh` 改为 kernel 网络固定地址 `172.30.20.20`（多个版本依次为 .21、.22…），名称 `runtime-<版本 slug>.guling.internal`；server 的 `extra_hosts` 与 `RUNTIME_HOSTS=<版本>=https://runtime-<slug>.guling.internal:7070`。Kubernetes 中为每个运行时 StatefulSet 的 CIP。
- 证书由 `secrets:renew certs` 投放：compose 写入 `.generated/tls/runtime-host/`（本地）或 `/etc/guling/tls/runtime-host/`（单机生产），目录挂载到 `/run/guling/tls`；Kubernetes 中为 Secret `guling-runtime-host-tls`（取代 `guling-runtime-host`）。30 天。
- runtime-host 只允许 `server` 身份；共享密钥的校验代码、`RUNTIME_HOST_SECRET(_FILE)`、server 的 `runtimeHostSecret` 与对应配置校验删除。
- **私钥的暴露**（更正初稿的说法）：runtime-host 不把证书路径或私钥放进 `launch.env`，但同容器、同 uid 的 DSH 实例被攻破时仍能读到私钥文件（R11 同类，R51 (b)）。持有它的攻击者：
  - 能向 server 冒充 runtime-host，前提是能截获发往运行时地址的连接（容器 `cap_drop: [ALL]`、无 `NET_RAW`，同网段无法伪造地址）；冒充成功即可看到 server 发来的启动计划（含实例模型凭据）；
  - 在退路形态下还能以 `runtime-host` 身份连接 data-plane MCP 与模型网关——这两个监听本就对运行时开放，客户端仍需各自的会话令牌与实例凭据；
  - 缓解：30 天有效期、可吊销（CRL 由 server 加载）、7.1 每实例一个 Pod。

### 9. PostgreSQL（清单第 11–13、21、24 行）

**选择：`hostssl` + `scram-sha-256` + `clientcert=verify-full`（服务角色），客户端支持时加通道绑定。**

- 只用 `cert`：返工 4.3a 的口令轮换与 `guling_bao` 的连接，且证书与口令同源，不更安全。
- 只用 SCRAM over TLS：恢复不了 R41。
- 叠加：被盗口令单独不可用；只有对应服务的 OpenBao 身份能签出该 CN（第 3 节）。
- **通道绑定**：PostgreSQL 不能在服务端强制 SCRAM-SHA-256-PLUS。node-postgres 8.16.3 以 `enableChannelBinding: true` 在服务端提供时使用；隔离测试断言实际机制为 PLUS。按名称的服务端证书校验已防住中间人，通道绑定是纵深防御。

**服务器配置**（compose `command` 追加；Kubernetes 同）：

```
-c ssl=on -c ssl_cert_file=/etc/guling/tls/postgres/tls.crt -c ssl_key_file=/etc/guling/tls/postgres/tls.key
-c ssl_ca_file=/etc/guling/tls/postgres/ca.pem -c ssl_crl_file=/etc/guling/tls/postgres/crl.pem
-c ssl_min_protocol_version=TLSv1.3
```

私钥属主为 postgres 容器用户（999）、0600。

**`pg_hba.conf`（compose，结合 4.3a 的来源绑定）**：

```
# TYPE    DATABASE USER              ADDRESS          METHOD
local     all      guling_owner                       trust          # container socket only (unchanged)
local     all      all                                reject
hostnossl all      all               0.0.0.0/0        reject         # spec 028: no plaintext connection at all
hostnossl all      all               ::/0             reject
hostssl   guling   guling_owner      172.30.10.15/32  scram-sha-256  # migrate: TLS, owner password (offline)
hostssl   guling   guling_owner      172.30.10.80/32  scram-sha-256  # dev-ports, local only
hostssl   guling   guling_app        172.30.10.20/32  scram-sha-256 clientcert=verify-full
hostssl   guling   guling_app        172.30.10.80/32  scram-sha-256  # dev-ports, local only
hostssl   guling   guling_dataplane  172.30.10.30/32  scram-sha-256 clientcert=verify-full
hostssl   guling   guling_gateway    172.30.10.60/32  scram-sha-256 clientcert=verify-full
hostssl   guling   guling_archiver   172.30.10.25/32  scram-sha-256 clientcert=verify-full
hostssl   guling   guling_bao        172.30.10.73/32  scram-sha-256 clientcert=verify-full  # compose fallback per T001
host      all      all               0.0.0.0/0        reject
host      all      all               ::/0             reject
```

- `pg_hba.prod.conf` 只少两行 dev-ports。**静态测试**（安全审查低项）`tools/stack/test/pg-hba.test.ts`：两份文件中，服务角色（`guling_app`、`guling_dataplane`、`guling_gateway`、`guling_archiver`）的每一行都带 `clientcert=verify-full`，dev-ports 地址的行只出现在本地文件；`hostnossl … reject` 在全部 `hostssl` 行之前。chart 渲染的 `pg_hba` 由 `chart-check` 做同样的检查（`guling_bao` 也必须带）。
- **Kubernetes**：服务角色与 `guling_bao` 为 `hostssl guling <角色> <network.podCidr> scram-sha-256 clientcert=verify-full`；所有者同上但不带 `clientcert`。
- **所有者不要求客户端证书**：口令离线保管、只在迁移窗口取出；连接仍为 TLS 1.3，migrate 按名称校验服务端。
- **`guling_bao`**（安全审查 M3）：
  - 途径 1：OpenBao 2.4.4 的 PostgreSQL 插件的证书字段（`tls_certificate`、`private_key`、`tls_ca`）；
  - 途径 2：`connection_url` 的 `sslmode=verify-full&sslcert=…&sslkey=…&sslrootcert=…`（插件以 pgx 解析连接串），文件放在 OpenBao 的内存型卷，续期时以 `database/reload/guling` 重建连接；
  - T001 选一条。**Kubernetes 中必须走其中一条，没有只靠口令的退路**：两条都不可行时 chart 渲染失败，4.12 的 Kubernetes 部分不合入。compose 中两条都不可行时退路为 `hostssl … scram-sha-256`（/32 来源绑定仍在），登记到 R39。
- **宿主工具与隔离测试**（经 dev-ports，仅本地）：TLS 端到端，不出示客户端证书；连接 `127.0.0.1` 的转发端口，`ssl.servername` 与 `checkServerIdentity` 都使用 `postgres.guling.internal`。`bench:pep` 与 `pnpm test:isolation` 的数据库辅助函数统一使用该配置。
- **keycloak-db**（4.6）：同样的 `ssl` 配置；JDBC `sslmode=verify-full&sslrootcert=…`，按 `keycloak-db.guling.internal` 校验；pgjdbc 支持时 `channelBinding=require`（T001）。不要求客户端证书：sso 网络上唯一客户端的独立数据库，与 R41 无关。
- **合成数据湖**（4.8，仅本地）：同样的 `ssl` 配置；规格 027 的 `tls` 字段对合成数据源也必填。

### 10. valkey（清单第 28 行）

```
valkey-server --port 0 --tls-port 6379 --tls-cert-file /etc/guling/tls/valkey/tls.crt --tls-key-file /etc/guling/tls/valkey/tls.key
  --tls-ca-cert-file /etc/guling/tls/valkey/ca.pem --tls-auth-clients yes --tls-protocols "TLSv1.3" --requirepass … --appendonly yes
```

- 健康检查 `valkey-cli --tls --sni valkey.guling.internal --cacert … --cert … --key … ping`（以冒烟的测试身份；T001 核对镜像以 TLS 构建）。
- 冒烟 `valkeyTlsCheck` 以测试身份完成一次 TLS 1.3 连接与 `PING`，使清单第 28 行在抓包中被观察到。
- 7.1 引入扇出时沿用（路线图 7.1 行补注）。

### 11. OpenBao：TLS 客户端证书认证的重新评估（ADR-0024 方案 3）

- **`auth/cert`**：首次登录前必须预先投放私钥文件，比 48 小时、限 40 次、地址绑定的 `secret_id` 更差；Kubernetes 中已有投射令牌认证；以 A 类证书做重新登录相对令牌续期没有增益。**仍不采用。**
- **监听级强制客户端证书**：主监听无法引导；专用监听的威胁是持有证书的 `connector-lake` 本身，挡不住它访问未认证端点（R50）。**不采用。**
- 两个监听维持 TLS 1.3 服务端认证与 `pki/` 的单一用途证书（第 2 节）。

### 12. 遥测（规格 026，清单第 22、23 行）

- **服务 → Collector**：每个接收端配置 `tls.cert_file`、`key_file`、`client_ca_file` 与 `min_version: "1.3"`；每接收端令牌不变。服务以 `collector.guling.internal` 连接。OTLP 导出器的证书热替换由 T001 核对；不支持时 `packages/telemetry` 以 `tlsFetch` 提供传输。
- **obs 内部**：TLS 1.3 服务端认证（R-3P），共用 `obs` 证书，客户端以 `obs.guling.internal` 校验。VictoriaMetrics / VictoriaLogs 单机版的客户端证书校验属于企业版；obs 网络只含 obs 组件，数据只含白名单内的 L0 / L1 字段。不支持 TLS 1.3 服务端的组件由 T001 列出，登记到 R51。
- **runtime-host 日志（AC17，协调者决定）**：
  - runtime-host 把自己的结构化日志行（不含 DSH 子进程的标准输出与标准错误，它们可能含对话内容）同时写标准输出与内存环形缓冲（1 MiB，满则丢弃最旧的并递增 `guling_runtime_log_dropped_total`），每行带单调序号；
  - 新接口 `GET /v1/logs?after=<序号>&limit=500`（mTLS，只允许 server），返回序号之后的行；
  - server 每 30 秒拉取一次，按规格 026 的字段白名单与清洗规则处理后，以 `service=runtime-host` 经 server 自己的 OTLP 接收端导出（Collector 对 server 接收端放行 `service=runtime-host` 的日志）；4.7 未合入时写入 server 的结构化日志；
  - 拉取失败只计数与告警（`runtime-log.pull-failed`，level `warn`），不影响会话。
  - 规格 026 已有的 runtime-host 指标拉取（`GET /v1/status`）同样改经该 mTLS 连接。
- **连接器的直接导出**：仍不放接收端；连接器指标与日志由 data-plane 经 mTLS 拉取 → 7.7（路线图已注明）。

### 13. 其他第三方组件与仅本地组件

- **Keycloak**：本地 `start-dev` 也改为 HTTPS 8443；证书只含 `keycloak.guling.internal`（规格 025 设计中"SAN 同时含名称与固定 IP"改为只含名称，见"需要同步的文档"）；`discoveryUrl` 为 `https://keycloak.guling.internal:8443/…`；server 以 `OIDC_CA_FILE` 校验，并以 CRL 校验（C 类）。edge 的 `proxy_ssl_crl` 随证书目录投放。管理接口 9000 必须绑定回环或启用 TLS（T001），否则监听扫描失败。
- **SeaweedFS S3**：本地也改为 TLS（`pki-seaweed`），删除 `GULING_ALLOW_INSECURE_S3`。T001 核对 S3 网关能否强制客户端证书：能则以 archiver 的 A 类证书做 mTLS，否则保持 R-3P。
- **sim-model**（仅本地）：`node:https` 加 C 类证书；模型网关后端条目的 `caFile` 只用于该后端。
- **dev-ports**：只做 TCP 转发，配置不变。

### 14. 失败模式

| 情况 | 行为 | 测试 |
|---|---|---|
| 服务端证书过期 / 未生效 / 未知 CA / 名称不符 / 带 IP SAN / 已吊销 | 客户端中止握手；调用方走已有的拒绝路径；`tls.handshake-failed` | `packages/tls/test/client.test.ts` |
| 客户端无证书 / 他 CA / 过期 / 已吊销 | 服务端在握手中拒绝 | `server.test.ts`；负例矩阵 |
| 客户端证书有效但身份不在允许列表 / 带 IP SAN | 握手后立即断开；`tls.peer-denied` | 同上 |
| TLS 1.2 或明文客户端 | 握手失败 / 连接关闭 | 同上；监听扫描 |
| 数据库：非 TLS、CN 不符、他 CA | `hostnossl` 拒绝 / 认证失败；服务就绪失败 | `pg-tls.isolation.test.ts` |
| 数据库 URL 带 `sslmode` 等参数 | 拒绝启动 | `packages/db/test/config.test.ts` |
| CRL 过期或 24 小时未刷新 | 依赖它的校验失败；`tls.crl-stale` | `crl.test.ts` |
| A 类续期失败 | 退避；剩余 25% 时 `tls.renew-failing`；到期即退出 | `identity.test.ts` |
| B / C 类新文件无效 | 保留旧证书；`tls.reload-failed` | `file-identity.test.ts` |
| B / C 类过了续期点 | `tls.cert-expiring` | `cert-check.test.ts` |
| OpenBao 封存时启动 | A 类不开始监听 | 冒烟封存演练扩展 |
| 信任包缺失 / 生产中 `http://` 或 IP 字面量的内部地址 | 拒绝启动；`chart-check` 与 `prod-override.test.ts` 静态拒绝 | 配置单测 |
| 退路转发收到 `CONNECT`、绝对 URI 或其他目标 | 400 并记 `runtime-forward.denied` | `apps/runtime-host/test/forward.test.ts`（仅退路） |

### 15. 抓包测试 `pnpm tls:capture`（NFR-SEC-007，安全审查 M1）

入口 `tools/tls-capture/src/cli.ts`；解析器、检测与覆盖判定为纯函数，单测不依赖 Docker。

- **抓包镜像**：复用规格 025 的按摘要锁定的调试镜像（T001 确认含 `tcpdump` 与 `ss`）；否则以锁定摘要的 `alpine` 加锁定版本的 `tcpdump`、`iproute2` 构建 `guling-capture`。抓包容器只在测试期间存在，只加 `NET_RAW`、`NET_ADMIN`，名称以 `guling-capture-` 开头，结束即删除（只删除自己创建的容器）。
- **compose**：
  1. 从干净数据卷 `pnpm stack:up`（含 `sso` 与已合入的 `obs`、`lake`）；
  2. 对每个网络由 `docker network inspect` 取网桥名，以 `docker run --network host` 在该网桥上 `tcpdump -i <网桥> -s 0 -U -w`（Docker Desktop 上即虚拟机的网络命名空间）；
  3. 运行带哨兵的冒烟（`SMOKE_SENTINEL`：会话标题、用户消息、sim-model 回复、连接器参数与返回、审批问答）与**监听 TLS 探测**（`tlsListenerProbe`：从允许的网络位置对清单中每个监听做一次 TLS 1.3 握手，使没有自然流量的行——valkey、OpenBao 集群端口、obs 后端——也被观察到）；
  4. **正对照**：在 app 网络上以两个临时容器发送含哨兵的明文一行；
  5. **监听扫描**：对每个服务容器以 `docker run --network container:<容器> <抓包镜像> ss -ltnH` 列出监听（不需要额外能力）；对每个非回环监听，从同一网络命名空间发送明文探测（`GET / HTTP/1.1`、PostgreSQL 无 SSL 的启动报文、RESP `PING`）；
  6. 停止抓包，解析 `.tmp/tls-capture/<时间>/`，结束后删除捕获文件（只保留报告）。
- **k3s**：抓包容器以 `--network container:<k3s 节点容器>` 在 `cni0` 上抓包；两节点另抓 `flannel-wg`（隧道内层，应全为 TLS）与节点网卡（应只有 WireGuard 封装 UDP 与 Kubernetes 自身的 TLS）。监听扫描经 `kubectl debug --profile=restricted` 的临时容器（不带 `--target`、不挂载卷）运行 `ss`；明文探测同样从该临时容器发出。冒烟为 `pnpm k8s:smoke`。
- **解析器**（`tools/tls-capture/src/pcap.ts`）：pcap 全局头、以太网与 `LINUX_SLL2`、IPv4 / IPv6、TCP 按方向重组（去重重传）、UDP。无依赖。
- **检测项**（任一命中即失败）：

| 编号 | 检测 |
|---|---|
| D1 | 哨兵的 UTF-8 字节、三种对齐的 base64 |
| D2 | HTTP/1.x 请求行与状态行；HTTP/2 前言 |
| D3 | PostgreSQL 明文：启动报文、SSLRequest 后服务端回 `N` 或客户端未接 TLS、明文 `SCRAM-SHA-256`、`user\0guling_` |
| D4 | RESP：`*<n>\r\n$<n>\r\n`、`+PONG`、`-NOAUTH` |
| D5 | 凭据前缀：`glm3_`、`gls_`、`gws_`、`glo_`、`Bearer `、`eyJ`、`-----BEGIN` |
| D6 | 已知秘密值（本地托管副本，仅本地） |
| D7 | 每条 TCP 流以 TLS ClientHello 开始（PostgreSQL 为 SSLRequest、`S`、ClientHello），ServerHello 的 `supported_versions` 为 `0x0304` |
| D8 | UDP 载荷与未知协议的 TCP 流（WireGuard 封装 UDP 只在两节点的节点网卡上、只在节点地址之间被接受） |

- **覆盖判定**（M1）：
  - 由 ClientHello 的 SNI 与目标地址:端口把每条 TLS 1.3 流对应到清单行；
  - 两端都存在于被测拓扑的每一行至少一条流，否则该行为"未覆盖"，测试失败——修复方式是在冒烟或 `tlsListenerProbe` 中增加触发它的步骤，并在清单的 `exercisedBy` 中登记；
  - 不在被测拓扑中的行（如 `archive.external`、真实数据湖）在报告中列为"不适用"。
- **监听扫描判定**：每个非回环监听都必须对应清单中的一行（地址与端口），否则失败（发现未登记的监听，例如 Keycloak 管理端口）；明文探测得到明文应用层应答（HTTP 响应、RESP 应答）即失败；PostgreSQL 的明文启动报文得到 `hostnossl` 拒绝的错误响应视为"被拒"。
- **例外清单**：`tools/tls-capture/allowlist.json`，初始只有 WireGuard 一项（两节点）；每一项写明模式与理由，变化须评审（快照测试）。
- **报告**：`experiments/results/tls-capture-<compose|k3s>.json`——每个网络的流数、TLS 1.3 流数、检测计数与命中（五元组与检测编号，不含载荷）、每个清单行的覆盖状态、监听扫描结果、正对照、镜像摘要、提交哈希、时间。

### 16. 负例矩阵（`tls-negative`）

- **探测位置**：从被允许访问该监听的网络位置发起。compose：`docker compose exec -T <服务> node --input-type=module -`，脚本与测试证书经标准输入传入；postgres、data-plane 内部接口与 runtime-host 从 server 容器；连接器、server 内部接口与 `/api` 从 data-plane 容器。k3s：对允许的客户端 Pod 附加 `kubectl debug --image=<server 镜像> --profile=restricted` 临时容器（不带 `--target`、不挂载卷）。
- **测试身份**：他 CA——临时挂载 `pki-redteam/`；身份不符——以另一身份签发；过期——临时角色 `redteam-expired`（`ttl=5s`）；带 IP SAN——临时角色 `redteam-ipsan`（`allow_ip_sans=true`，只为证明校验方拒绝）；已吊销——以 `edge` 身份签发后吊销（B / C 类客户端）。全部用本地根令牌 / k3s 的测试令牌，结束即删除；静态测试断言生产引导不创建它们。
- **矩阵**：server 8080 / 8081、data-plane 8092、网关 8091、runtime-host 7070、每个连接器、postgres（每个服务角色与 `guling_bao`）、valkey、Collector：明文、TLS 1.2、无客户端证书、他 CA、身份不符（postgres 为 CN 不符）、过期、带 IP SAN、已吊销（适用时），全部被拒；允许的身份成功。`tls-server-auth` 的监听：明文与 TLS 1.2 被拒；客户端侧校验由单测覆盖。
- 入口：`packages/tls/test/negative.isolation.test.ts`（compose）、`pnpm k8s:tlscheck`（k3s）；冒烟 `tlsNegativeCheck` 对每个 mTLS 监听运行"无客户端证书"一例。

### 17. 性能（NFR-PERF-002）

- **预期**：稳态没有握手（DSH `fetch` 的连接复用由 T001 核对；`tlsFetch` 保持连接并缓存会话；数据库为连接池），热路径只增加对称加密。冷连接的 ECDSA P-256 TLS 1.3 完整握手约 1–2 ms CPU，由微基准实测。CRL 检查是内存中的序列号查找。
- **测量**：`e2e/bench/tls-handshake.bench.ts`（完整握手、mTLS、会话恢复）→ `experiments/results/tls-handshake.json`；`pnpm bench:pep` 三个场景，同一次静默会话中先跑本步之前的提交（`.tmp/bench/wt-<短哈希>`）再跑本步，各 3 次有效运行；握手计数取自 `guling_tls_handshakes_total`。
- **判据**（AC13）：P95 < 20 ms；P50 增加 ≤ 1 ms；`break-glass` 与默认之差 ≤ 3 ms；每 1000 次工具调用新握手 ≤ 5。未通过即缺陷，不放宽。走退路时转发一跳计入同一判据。

### 18. 多节点（规格 025 M3、ADR-0030，安全审查 M4）

- **结论**：传输加密不消除多节点对 CNI 加密的要求。跨节点的未认证 VXLAN 允许同一底层网络上的主机注入或观察封装流量（即使载荷是 TLS，也暴露元数据并允许向 Pod 网段注入报文、绕过 NetworkPolicy 的来源判断）。因此多节点只允许 WireGuard 加密的 CNI。
- **chart**：
  - `values.schema.json`：`cluster.multiNode: true` 时 `cluster.cniEncryption` 必须为 `wireguard-native`（取代规格 025 的"不为 `none`"）；负例：`vxlan`、`none`、`ipsec`（暂不登记）；
  - 安装前检查：多节点时每个节点的注解 `flannel.alpha.coreos.com/backend-type` 都为 `wireguard-native`；非 k3s（无该注解）的多节点部署拒绝，直到登记了等价检查；
  - 安装后增加 `k8s:tlscheck`，失败即停止应用阶段；
  - Secret 例外清单：第 3 项改为 `guling-runtime-host-tls`；新增 `guling-edge-internal-tls`、`guling-postgres-tls`、`guling-obs-tls`（✱）与非 OpenBao 客户端连接器的 `guling-connector-<名称>-tls`；`k8s:smoke` 的 Secret 检查与 Helm 发布记录扫描按新清单更新；
  - `chart-check`：渲染结果中没有 `http://` 或 IP 字面量的内部地址；每个 Pod 的 `hostAliases` 覆盖它要连接的名称；postgres 参数含 `ssl=on` 与 TLS 1.3 下限；`pg_hba` 的服务角色与 `guling_bao` 行都带 `clientcert=verify-full`。
- **运维文档**写明：Kubernetes 的节点授权允许每个节点（kubelet）读取它所运行 Pod 引用的 Secret，因此被攻破的节点能拿到这些 Pod 的 TLS 私钥（B / C 类）；A 类私钥只在进程内存，但节点 root 同样可读进程内存（R51 (h)）。缓解：节点加固、按工作负载的节点隔离（可选的 `nodeSelector`）、可吊销与短期证书。
- **验证**：`pnpm k3s:up --nodes 2`（`guling-k3s` 项目增加 agent 容器，server 与 agent 都以 `--flannel-backend=wireguard-native` 启动）；测试 values 以 `nodeSelector` 把 server、runtime 放在一个节点，data-plane、postgres、model-gateway 放在另一个；运行 `k8s:smoke`、`k8s:netcheck`、`k8s:tlscheck`、`tls:capture --target k3s`。Docker Desktop 的虚拟机缺 WireGuard 模块或内存不足时记录并保持单节点（不放宽）。

### 19. 不阻塞国密 TLS / TLCP（8.2）

- TLS 参数只在 `packages/tls` 中设置（AC16 的静态测试）；8.2 可在这一层换成 TLCP 实现（Node 内置的 OpenSSL 3.5 不支持 TLCP，需另选，例如铜锁）。
- 签发者在 `CertificateIssuer` 接口之后；OpenBao PKI 不支持 SM2，8.2 可接入客户 SM2 CA。身份命名、允许列表、CRL 与重新加载机制不变。
- 抓包 D7 以"TLS 1.3 或登记的协议版本"表达，8.2 增加 TLCP（记录版本 `0x0101`）时只改登记。
- 规格 021 原语清单已追加增补（2026-11-15）。

### 20. 顺序与依赖

| 依赖 | 关系 |
|---|---|
| 4.3b（规格 020） | 硬前置 |
| 4.6（规格 025） | chart 部分的前置；compose 不依赖 |
| 4.7 / 4.8 | 先合入者负责对方的连接（✱ 行） |
| 4.3c（规格 021） | 无先后 |
| 4.9 | 真实数据试点以本步为硬前置 |
| 7.1 | 多副本、valkey 扇出、每实例一个 Pod |
| 7.7 | 连接器指标与日志的拉取 |
| 8.2 / 8.5 | TLCP；`guling-issuer` 续期证书的复议 |

## 接口改动

- **OpenAPI / AsyncAPI**：无。内部接口与 MCP 由 `http` 改为 `https`，请求与响应不变。runtime-host 新增内部接口 `GET /v1/logs`（只允许 server，不对外，记入 `apps/runtime-host` 的接口说明）。
- **配置**：
  - 新增：`TLS_IDENTITY`、`TLS_DIR`、`INTERNAL_CA_FILE`、`HEALTH_PORT`；模型网关后端条目的 `caFile`；compose `extra_hosts`、chart `hostAliases`；
  - 改为 `https://<身份>.guling.internal`：`TOOL_BUS_URL`、`DATA_PLANE_INTERNAL_URL`、`SERVER_INTERNAL_URL`、`MODEL_GATEWAY_URL`、`MODEL_GATEWAY_REVIEW_URL`、`RUNTIME_HOSTS`、`CONNECTORS[].url`、OIDC `discoveryUrl`；`DATABASE_URL` 的主机改为 `postgres.guling.internal`，不得带 `ssl*` 参数；
  - 删除：`RUNTIME_HOST_SECRET(_FILE)`、`TRUSTED_PROXIES`、`TRUSTED_PROXIES_EXCLUDE`、`GULING_ALLOW_INSECURE_S3`。
- **错误码**：无新的对外错误码。日志事件 `tls.handshake-failed`、`tls.peer-denied`、`tls.reload-failed`、`tls.renew-failing`、`tls.cert-expiring`、`tls.crl-stale`、`runtime-log.pull-failed`、`runtime-forward.denied` 登记到规格 026 的目录（后合入者负责）。

## 数据改动

无迁移、无表结构变化。

## 安全与隐私影响

| 方面 | 影响 | 验证 |
|---|---|---|
| 租户隔离 | 不变；数据库角色绑定在 Kubernetes 中由证书 CN 恢复 | 负例矩阵；`pgTlsCheck` |
| 令牌 | 全部服务间令牌与凭据只在 TLS 内传输；运行时主机共享密钥退役 | 抓包 D5；AC6 |
| PEP | 判定不变；握手失败走已有的拒绝路径 | 失败模式表 |
| 出域 | 不变；`NODE_EXTRA_CA_CERTS` 只给 DSH（kernel 网络无出口）；网关外部请求只信任系统 CA | 规格 015 网络测试；`runtime-images.test.ts` |
| 审计 | 不变；TLS 事件只写日志与指标 | — |
| 敏感数据 | 哨兵为随机合成值；报告不含载荷；捕获文件只在 `.tmp/` 且用后删除；runtime-host 日志中继不含 DSH 输出、经字段白名单 | `report.test.ts`；`runtime-log-relay.test.ts` |
| 密钥 | A 类私钥只在内存；B / C 类私钥为宿主文件或 Secret（R40 扩展、Secret 例外清单更新）；B / C 类可吊销；仪式令牌只能签发 B / C 类 | `openbao-policies.isolation.test.ts`；`k8s:smoke` |
| 失败即拒绝 | 没有关闭 TLS 或跳过校验的配置项；CRL 过期即拒绝 | AC10 |

## 被否决的更简单方案

- **只在 Kubernetes 中开启 CNI 加密，不做应用层 TLS**：compose 不受保护；不提供服务身份，恢复不了 R41；同节点流量不经隧道。被否决（多节点时仍作为必需的另一层，第 18 节）。
- **服务网格**：新增控制面与代理；compose 中不可用；与 ADR-0030 冲突。
- **cert-manager**、**新的 CA 组件或宿主 `openssl` 脚本**：新增组件或受宿主工具影响。
- **按 IP 连接、以 IP SAN 作为地址校验**（初稿）：PKI 角色不能约束 IP SAN，按地址校验给"占据他人地址并签出带该地址的证书"留下空间；改为按名称（安全审查 H1）。
- **集群 DNS 解析内部名称**：规格 015 把 DNS 视为外带通道；`/etc/hosts` 固定解析不需要 DNS 服务。
- **所有组件共用一张证书**：只有 obs 后端共用（同一信任等级、只做服务端认证）。
- **所有证书都由部署工具签发**：A 类能自行签发；文件扩大 R40。
- **以签发身份 `guling-issuer` 续期全部 B / C 类证书**：签发身份会能签出 postgres 等服务端身份（R45 扩大），Kubernetes 中还需要 `pods/exec`（进入 postgres 即等于数据库所有者）。改为只覆盖 edge 与 runtime-host 的独立身份 `guling-cert-auto`（这两者无需 `exec`：runtime-host 轮询证书目录，nginx 的 `proxy_ssl_certificate` 以变量路径按连接读取，T001 核对）；其余 → 8.5 复议。
- **edge 与 runtime-host 也走仪式续期**（上一稿）：约每 20 天一次仪式，不可接受（协调者决定 N2）。
- **以完整的 `guling-ops` 令牌续期证书**（初稿）：权限过宽；改为 `guling-cert-renew`。
- **数据库只用 `cert` 或只用 SCRAM over TLS**：见第 9 节。
- **DSH 发起的连接直接做 mTLS（转发）**：多一跳；只作为退路。
- **`undici` 作为 `dispatcher`、`@peculiar/x509` 或提交到仓库的测试证书**：新增依赖或违反"不提交任何密钥"。
- **在每个容器网络命名空间内抓包**：Kubernetes 中与 Pod Security `restricted` 冲突；网桥与 `cni0` 覆盖同样流量（NFR-SEC-007 已修订）。
- **OCSP**：需要在线响应服务；CRL 足够。
- **A 类证书也进入 CRL**：24 小时证书无需吊销，`no_store=false` 会使存储随签发次数增长。

## 待决问题（T001 实测，结论写回本设计；T001 是全部代码任务的闸门）

1. **验证项（不是待决设计）**：DSH 0.2.2-rc.2 的 MCP 客户端与模型客户端遵守 `NODE_EXTRA_CA_CERTS`、按名称校验并复用连接。判据：真实 DSH 经 `https://<名称>` 调用 MCP 工具与模型端成功，未知 CA 时失败，稳态无新握手。不通过即实施第 7 节的退路，并以同一判据与 AC13 重测；两条路都不通过时本步不合入（失败即拒绝）。
2. **（gate）** OpenBao 2.4.4 PKI：下划线 CN 的写法；`allow_ip_sans=false` 时请求 IP SAN 被拒；`allow_glob_domains` 的模式匹配；`no_store`、CRL 自动重建与自动整理的参数。
3. **（gate）** OpenBao 2.4.4 PostgreSQL 插件：途径 1 的证书字段或途径 2 的 pgx 连接串参数（第 9 节）；`guling-cert-renew` 写入证书所需的最小路径。
4. node-postgres 8.16.3 在 TLS 1.3 + ECDSA 下使用 SCRAM-SHA-256-PLUS。
5. **（gate）** PostgreSQL 17 的 TLS 1.3 下限、`pg_ctl reload` 重读证书与 CRL；`ssl_crl_dir` 能否不重新加载即读取刷新后的 CRL。
6. `valkey/valkey:8.1-alpine` 的 TLS 构建与证书重读。
7. SeaweedFS 4.53 S3 网关能否强制客户端证书。
8. Keycloak 26.4.7：证书重读周期；管理端口 9000 能否绑定回环或启用 TLS；pgjdbc 的 `channelBinding` 与 CRL。
9. **（gate）** obs 各组件的 TLS 1.3 服务端参数与 CRL 支持；Collector `client_ca_file`；JS OTLP 导出器的证书热替换。
10. 调试镜像是否含 `tcpdump` 与 `ss`；Docker Desktop 上 `--network host` 能否看到 compose 网桥；k3s 中的接口名。
11. 两节点 k3s 的 `wireguard-native` 在 Docker Desktop 虚拟机中可用（WireGuard 模块）与内存占用。
12. 运行时镜像中 `extra_hosts` 对 DSH 的名称解析生效（只读根文件系统下 `/etc/hosts` 由 Docker 管理）。
13. nginx 1.29 的 `proxy_ssl_certificate` 变量路径按连接读取新文件。

安全复审（2026-11-15）以第 2、3、5、9 项的 T001 结论为通过条件：任一项结论与设计不符，先修订设计并重新审查，再开始代码任务。

## 需要同步的文档

- **已在本次修订中写入**：NFR-SEC-007（2026-11-15 修订说明）；路线图 4.12（行文重写，含 REQ-OPS-002）、7.7（连接器指标与日志由 data-plane 拉取）、8.5（`guling-issuer` 复议）；规格 021 设计原语清单的两行增补与修订记录；ADR-0033（含"对既有 ADR 的修订"的引用文本）与 ADR 索引。
- **ADR-0033 改为 accepted 时写入**：ADR-0014、0018、0020、0024、0030、0031 的修订文本（见 ADR-0033"对既有 ADR 的修订"）。
- **实现完成时**：
  - arc42 7.1（各网络"传输：TLS 1.3"一列）、7.2（runtime-dsh 固定地址、证书目录、`extra_hosts`）、7.3（多节点须 `wireguard-native`）、7.6；8.8（内部 PKI、证书类别、CRL、密钥分布表加 `pki-internal/issue/<身份>` 与 `guling-cert-renew`）；第 11 章；
  - 风险：**R17** 改为"已消除（4.12）"，剩余见 R51；**R41** 证书 CN 恢复绑定；**R46** obs 内部为服务端认证 TLS；**R50** 删除"4.12 之前令牌明文"；**R39** 若 compose 走退路则注明；**R40** B / C 类私钥文件与 Secret；**R51（新）传输加密的剩余**：(a) DSH 发起的连接在 TLS 层不认证客户端；(b) runtime-host 私钥能被同容器 DSH 实例读取（第 8 节的后果）；(c) 不支持加载 CRL 的第三方客户端只靠有效期与签发者轮换；(d) 90 天 B / C 类证书的续期依赖约每 60 天一次的仪式，遗忘即到期拒绝服务（告警缓解，8.5 复议）；postgres 的 CRL 过期会使全部数据库连接失败（每日刷新与 3 天告警缓解）；(e) Collector 与 valkey 只核对证书链；(f) obs 内部与可能的 S3 只有服务端认证；(g) `pki/`、`pki-seaweed/` 的单一用途证书仍按地址；(h) 节点能读取其上 Pod 的 TLS Secret；(i) 宿主 root（单机）或能读取 `cert-renewer` 服务账号令牌者（Kubernetes）可借 `guling-cert-auto` 签出 edge 与 runtime-host 证书，等同于宿主已被攻破（R45 同类）。处置：持续；(a)(b) 随 7.1；(d)(i) 8.5 复查；
  - DSH 接触面清单第 3、5、11 行；
  - 规格 019 设计修订记录（`pki-internal/` 的服务角色与策略、`guling-cert-renew`、共享密钥退役、方案 3 的结论）；
  - 规格 025 设计修订记录（Secret 例外清单、转发头、多节点须 `wireguard-native`、Keycloak 证书只含名称、`pki-internal/` 先到先建、属主表增加证书目录、`hostAliases`）；
  - 规格 026 设计修订记录（台账第 11、12 项、R46、runtime-host 日志中继）；
  - 规格 027 设计修订记录（合成数据源 `tls` 必填、R17 扩充与 R50 明文条目删除、`connector-lake` 的 A 类身份）；
  - 运维文档：证书类别与续期、`--check`、CRL 刷新、`secrets:revoke-cert`、签发者轮换应急、客户集群可选抓包、多节点与节点读取 Secret 的说明；
  - 路线图 4.12 状态与进展日志；7.1 行补注"valkey 只开 TLS 端口（规格 028）"；
  - CLAUDE.md 完成的定义：改了监听、客户端或证书相关代码时运行 `pnpm tls:capture`。

## 验收标准 → 测试

| AC | 需求 | 测试（文件 · 用例名） |
|---|---|---|
| AC1 | NFR-SEC-007 | `tools/stack/test/tls-inventory.test.ts` · `NFR-SEC-007 连接清单覆盖每一条服务流量且无明文目标`、`NFR-SEC-007 每个客户端的 hosts 映射覆盖它连接的名称` |
| AC2 | REQ-OPS-004、NFR-SEC-002 | `packages/secrets/test/openbao-policies.isolation.test.ts` · `REQ-OPS-004 每个服务只能签发自己的证书身份`、`NFR-SEC-002 内部 PKI 拒绝签发 IP SAN 与他人的 DNS 名`、`REQ-OPS-004 证书续期令牌只能签发与吊销 B / C 类身份`、`REQ-OPS-004 自动续期身份只能签发 edge 与 runtime-host 证书`（不能签发其他任何角色、只能从固定地址登录）；`tools/stack/test/cert-auto-renew.test.ts` · `REQ-OPS-004 edge 与 runtime-host 证书每 10 天自动换新且不需要运维令牌`；`tools/stack/test/pki-internal.test.ts` · `REQ-OPS-004 pki-internal 角色参数与 CRL 配置` |
| AC3 | NFR-SEC-003、NFR-SEC-007 | `packages/tls/test/identity.test.ts` · `NFR-SEC-003 A 类证书按时续期、失败退避、到期停止服务`；`file-identity.test.ts` · `NFR-SEC-003 无效的新证书不替换旧证书`；`crl.test.ts` · `NFR-SEC-007 已吊销的证书被拒`；`tools/stack/test/cert-rotation.isolation.test.ts` · `NFR-SEC-007 证书轮换期间服务不中断`、`NFR-SEC-007 吊销后新连接被拒` |
| AC4 | NFR-SEC-007、NFR-SEC-002 | `packages/tls/test/server.test.ts` · `NFR-SEC-007 mTLS 监听只接受允许列表中的名称身份`；`client.test.ts` · `NFR-SEC-007 客户端按名称校验服务端且拒绝带 IP SAN 的证书`；`fetch.test.ts` · `NFR-SEC-007 tlsFetch 只用 TLS 1.3 并复用连接`；`apps/server/test/trust-proxy.test.ts` · `NFR-SEC-002 只采信 edge 身份连接上的转发头` |
| AC5 | REQ-KER-006、REQ-KER-005 | `packages/kernel-contract`（`pnpm test:contract`）· `REQ-KER-006 DSH 经 HTTPS（内部 CA、按名称）调用 MCP 工具与模型端`、`REQ-KER-006 未知 CA 时 DSH 的调用失败`；`packages/kernel-dsh/test/runtime-images.test.ts` · `REQ-KER-005 运行时镜像只为 DSH 放行 NODE_EXTRA_CA_CERTS，且值为镜像内的信任包路径` |
| AC6 | NFR-SEC-007、REQ-OPS-004 | `apps/runtime-host/test/host.test.ts` · `NFR-SEC-007 runtime-host 只接受 server 身份`；冒烟 `runtimeHostSecretRetiredCheck` · `REQ-OPS-004 运行时容器中没有共享密钥` |
| AC7 | NFR-SEC-007 | `packages/db/test/pg-tls.isolation.test.ts` · `NFR-SEC-007 数据库连接需要 TLS 1.3 与 CN 等于角色名的客户端证书`、`NFR-SEC-007 数据库连接使用 SCRAM-SHA-256-PLUS`；`packages/db/test/config.test.ts` · `NFR-SEC-003 数据库 URL 带 ssl 参数即拒绝启动`；`tools/stack/test/pg-hba.test.ts` · `NFR-SEC-007 pg_hba 中没有缺客户端证书的服务角色行`；冒烟 `pgTlsCheck` |
| AC8 | NFR-SEC-007 | 负例矩阵 · `NFR-SEC-007 valkey 拒绝明文与无客户端证书的连接`；冒烟 `valkeyTlsCheck` |
| AC9 | NFR-SEC-007、REQ-OPS-005 | 冒烟 `keycloakTlsCheck` · `NFR-SEC-007 Keycloak 后端通道与数据库连接为 TLS 1.3`；`archiveCheck` · `NFR-SEC-007 归档写入经 TLS 1.3`；✱ `otlpTlsCheck` · `REQ-OPS-005 OTLP 接收端拒绝无客户端证书的连接`；✱ `lakeTlsCheck` · `NFR-SEC-007 合成数据湖连接为 TLS 1.3` |
| AC10 | NFR-SEC-003 | `packages/tls/test/crl.test.ts` · `NFR-SEC-003 CRL 过期或超时未刷新即拒绝`；`client.test.ts`、`server.test.ts`（失败模式表各行）；`tools/stack/test/cert-check.test.ts` · `NFR-SEC-003 证书过了续期点即告警`、`NFR-SEC-003 CRL 剩余不足 3 天即告警` |
| AC11 | NFR-SEC-007 | `tools/tls-capture/test/pcap.test.ts` · `NFR-SEC-007 抓包解析与 TCP 重组`；`detect.test.ts` · `NFR-SEC-007 明文协议与哨兵检测（D1–D8）`；`coverage.test.ts` · `NFR-SEC-007 清单中每一行都必须被观察到 TLS 1.3 流`；`sweep.test.ts` · `NFR-SEC-007 未登记的监听与明文应答使测试失败`；`report.test.ts` · `NFR-SEC-007 报告不含载荷`；`pnpm tls:capture --target compose|k3s` |
| AC12 | NFR-SEC-007、NFR-SEC-003 | `packages/tls/test/negative.isolation.test.ts` · `NFR-SEC-007 无效客户端证书的连接全部被拒`；`pnpm k8s:tlscheck` |
| AC13 | NFR-PERF-002 | `pnpm bench:pep`（三个场景）；`e2e/bench/tls-handshake.bench.ts` |
| AC14 | REQ-OPS-002 | `tools/chart-check/test/multinode.test.ts` · `REQ-OPS-002 多节点必须为 wireguard-native`；`tools/k8s/test/precheck.test.ts` · `REQ-OPS-002 节点的 flannel 后端不是 wireguard-native 即拒绝安装`；两节点 k3s 上的四个命令 |
| AC15 | — | `pnpm docs:check`；docs-consistency-reviewer |
| AC16 | NFR-CMP-001 | `tools/stack/test/tls-params.test.ts` · `NFR-CMP-001 原语清单：内部 TLS 参数只在 packages/tls 中设置` |
| AC17 | REQ-OPS-005 | `apps/runtime-host/test/log-relay.test.ts` · `REQ-OPS-005 runtime-host 日志缓冲只含自身日志且有界`；`apps/server/test/runtime-log-relay.test.ts` · `REQ-OPS-005 runtime-host 日志经 server 代为导出且只含白名单字段` |

## 验证方式

- `pnpm check`（含 `packages/tls`、`tools/tls-capture` 单测与依赖边界）。
- `pnpm test:contract`（profile 地址与 `launch.env`）。
- `pnpm test:isolation`（策略、负例矩阵、数据库 TLS、轮换与吊销）。
- `pnpm stack:up && pnpm stack:smoke`（`pgTlsCheck`、`tlsNegativeCheck`、`runtimeHostSecretRetiredCheck`、`valkeyTlsCheck`、`keycloakTlsCheck`、`tlsListenerProbe`）。
- `pnpm tls:capture --target compose`；4.6 合入后 k3s 单节点与两节点各一遍（`k8s:smoke`、`k8s:netcheck`、`k8s:tlscheck`、`tls:capture --target k3s`）。
- `pnpm chart:check`；`pnpm bench:pep`（静默窗口）；`pnpm e2e`。

## 修订记录

- 2026-11-15 初稿（draft）。
- 2026-11-15 协调者决定接受偏离：NFR-SEC-007 已直接修订；DSH 的 `NODE_EXTRA_CA_CERTS` 改为带判据与既定退路的 T001 验证项。
- 2026-11-15 按文档审查（5 项）修订：ADR-0033 的"对既有 ADR 的修订"；`ALLOWED_ENV` 加入 `NODE_EXTRA_CA_CERTS`（ADR-0014 修订，`runtime-images.test.ts`）；路线图 4.12 / 7.7 / 8.5 行文；规格 021 原语清单增补；runtime-host 日志经 server 拉取（第 12 节，AC17）；验收标准 → 测试逐行命名；NFR-CMP-001 映射到 AC16。
- 2026-11-15 按安全审查（1 高 4 中 4 低）修订：
  - **H1**：客户端按名称连接，名称以 `extra_hosts` / `hostAliases` 固定；全部校验方按名称核对；`pki-internal` 角色 `allow_ip_sans=false`，带 IP SAN 的证书被拒；清单与第 3、4 节改写；
  - **M1**：抓包的覆盖判定（每行至少一条 TLS 1.3 流，否则失败）、`tlsListenerProbe` 与监听扫描（第 15 节）；
  - **M2**：B / C 类 `no_store=false`、CRL 发布与加载、过期即拒绝；edge 与 runtime-host 30 天；第 8 节私钥暴露的说法更正；
  - **M3**：Kubernetes 中 `guling_bao` 必须有客户端证书（第 9 节两条途径，均不可行则 chart 渲染失败）；
  - **M4**：多节点须 `wireguard-native`，schema 与安装前检查强制；节点读取 Secret 的说明（第 18 节）；
  - **低项**：仪式令牌改为 `guling-cert-renew`；退路转发只到固定上游、只绑定回环、列入清单，runtime-host 角色加 `client_flag`；数据库 URL 拒绝 `ssl*` 参数；`pg_hba` 静态测试。
- 2026-11-15 按安全复审（通过，以 T001 第 2、3、5、9 项为条件）修订：N1 postgres 的 CRL 作用于全部客户端证书——每日刷新定时器、`tls.crl-stale`（剩余 ≤ 3 天）、CRL 重建宽限改 5 天；N2（协调者决定）edge 与 runtime-host 证书由只能签发这两个角色的 `guling-cert-auto` 每 10 天自动换新，仪式只用于 90 天证书、吊销与策略变更，剩余风险 R51 (i)，8.5 复查；N3 更正 ADR-0033 中 ADR-0014 修订文本的信任说明。
- 2026-11-15 注记（规格 031，步骤 5.2，草稿）：合入时更新第 2 节连接清单——
  - 第 9 行描述改为"data-plane → 网关内部接口（复核、知识库嵌入与重排）"，客户端认证"data-plane 证书；服务令牌 `typ: review`（`/internal/review`）、`typ: kb`（`/internal/embed`、`/internal/rerank`）"；
  - 第 32 行（规格 030 增补）描述改为"server → 网关内部接口（文档复核、知识库嵌入）"，客户端认证"server 证书；服务令牌 `typ: doc-review`（`/internal/review`）、`typ: kb`（只 `/internal/embed`）"；
  - 新增第 33 行"模型网关 → 域内嵌入 / 重排 / 监督后端（profile `kb` 与 4.4）"：目标 `tls-server-auth`（R-3P：推理服务不验证客户端证书），生产后端条目必须为 `https` 且带 `caFile`（规格 022 的收紧注记），地址钉住照常；认证为后端条目的 `auth`；本地栈宿主 Ollama 为明文 HTTP，只在非生产允许，记为本地例外（规格 031 R60）。`pnpm tls:capture` 在生产形态的验证中覆盖该行（后端为域内容器时）。
- 2026-11-15 注记（规格 034，步骤 5.5；按其安全审查修订）：合入时第 2 节连接清单新增两行（profile `sandbox`）——第 34 行"server → sandbox-service 副本"：`sandbox-1` / `sandbox-2` → 每副本一个内部网络（`sandbox1` 172.30.90.0/24、`sandbox2` 172.30.91.0/24）上的 .11:9443，server .20 只出站，`mtls`，客户端证书 `server.guling.internal`，服务端身份 `sandbox.guling.internal`（`pki-internal` 角色 `guling-sandbox`）；第 35 行"server → sandbox-service 监督进程"：每个监督进程独立的内部网络（`sandbox1-sup` 172.30.92.0/24、`sandbox2-sup` 172.30.93.0/24）上的 .12:9444（server .20 只出站；Kubernetes 中监督进程为副本 Pod 的边车，经该 Pod 固定 ClusterIP 的 9444 端口），`mtls`，服务端身份 `sandbox-supervisor.guling.internal`（角色 `guling-sandbox-sup`）。两个角色均无 IP SAN；Kubernetes 中为命名空间 `guling-sandbox` 中每副本的固定 ClusterIP；健康检查同第 30 行方式；两行纳入 `tlsNegativeCheck`、`tlsListenerProbe` 与 `tls:capture` 的覆盖判定。
