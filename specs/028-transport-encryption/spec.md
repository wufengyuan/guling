---
status: approved (autonomous, 2026-11-15)
spec: 028-transport-encryption
requirements: [NFR-SEC-007, REQ-OPS-004, REQ-OPS-002, REQ-OPS-005, REQ-KER-005, REQ-KER-006, NFR-SEC-002, NFR-SEC-003, NFR-PERF-002, NFR-CMP-001]
roadmap-step: 4.12
---

# 服务间与数据库传输加密：内部 PKI、按名称身份的 TLS 1.3、数据库客户端证书与抓包验证

## 目标

- **NFR-SEC-007**（2026-11-15 已修订）：
  - 域内每一条连接都没有明文，一律 TLS 1.3；
  - 两端都能出示客户端证书的连接为 mTLS；
  - 一端不能出示的连接（DSH 发起的连接、OpenBao、Keycloak、obs 内部，以及 SeaweedFS 不支持客户端证书时的 S3）为服务端认证的 TLS 1.3，加上已有的应用层认证；每条都在设计第 2 节逐条列出并写明理由；
  - 抓包后明文协议报文与哨兵值为 0；无效客户端证书的连接 100% 被拒。
  - compose（本地与单机生产）与 k3s 都可重复执行（`pnpm tls:capture`、`pnpm test:isolation`、`pnpm k8s:tlscheck`）。
- **身份按名称**（安全审查 H1）：
  - 每个客户端以 DNS 名 `<身份>.guling.internal` 连接，名称不经 DNS 解析，由 compose `extra_hosts` / Kubernetes `hostAliases` 固定到地址；
  - 每个校验方都核对 DNS 身份；`pki-internal` 的证书不含 IP SAN。
- **R17 收口**：
  - 服务令牌只在 mTLS 连接内传输；
  - server → runtime-host 改 mTLS，**取代运行时主机共享密钥**，启动计划中的实例模型凭据随之受 TLS 保护；
  - 平台数据库的服务角色连接要求 TLS 1.3、客户端证书（CN = 角色名，`clientcert=verify-full`）与 SCRAM；客户端支持时使用通道绑定（SCRAM-SHA-256-PLUS）。
- **R41 收口（Kubernetes）**：由客户端证书 CN 恢复"每个角色只能由对应服务使用"。
- **重新评估 OpenBao 的 TLS 客户端证书认证（ADR-0024 方案 3）**：结论仍不采用（设计第 11 节）。
- **多节点**：本步合入后 chart 的多节点部署仍须 WireGuard CNI 加密（k3s flannel `wireguard-native`），不允许未认证的 VXLAN（安全审查 M4）；本步把这一点由"4.12 之前的临时约束"改为常设约束，并以 schema 与安装前检查强制。
- **NFR-PERF-002**：`pnpm bench:pep` 三个场景的 P95 仍 < 20 ms。
- **NFR-CMP-001**：内部 TLS 在国密模式下为原语清单中登记的例外；TLS 参数只在 `packages/tls` 中设置，不阻塞 8.2 的 TLCP。

决策见 [ADR-0033](../../docs/02-architecture/adr/0033-internal-transport-encryption.md)（proposed）。

## 顺序与前置

- **4.3b（规格 020）合入之后开始**：两者都改 `packages/secrets`、`packages/db`、组合根、OpenBao 策略与 `tools/stack`。
- **chart 部分在 4.6（规格 025）合入之后**；compose 部分不依赖 4.6（`pki-internal/` 先到先建，定义与规格 025 相同）。
- **4.7（规格 026）、4.8（规格 027）**：先合入者负责对方的连接（设计清单中带 ✱ 的行）。
- **4.9**：任何使用真实数据的试点都以本步完成为硬前置。
- **4.3c（规格 021）**：无先后；原语清单已追加增补。
- **编号**：ADR-0033；风险 R51（若规格 025 的条件性 JWT 退路风险先登记占用 R51，则顺延）；**无迁移**（如需要，取下一个空闲编号，当前为 `0027`）。

## 推迟项台账（指向 4.12 的全部条目）

| # | 条目 | 来源 | 处置 |
|---|---|---|---|
| 1 | 服务令牌在 app 网络上明文（data-plane ↔ server） | R17、规格 010、ADR-0018 | **覆盖**：mTLS（AC4） |
| 2 | 连接器令牌在 `connectors` 网络上明文（含 `connector-lake`） | R17、规格 011、规格 027 R50 | **覆盖**：mTLS（AC4） |
| 3 | 启动计划中的实例模型凭据明文；运行时主机共享密钥 | R17、ADR-0020、规格 019 / 025、ADR-0030 | **覆盖**：AC6，共享密钥退役 |
| 4 | 数据库连接未加密、无通道绑定 | R17、规格 019、ADR-0024 | **覆盖**（AC7） |
| 5 | Kubernetes 中失去按角色的来源绑定 | R41、规格 025 | **覆盖**：证书 CN（AC7） |
| 6 | OpenBao 的 TLS 客户端证书认证"再评估" | ADR-0024 方案 3 | **重新评估，仍不采用**（AC9） |
| 7 | chart 4.12 之前只允许单节点或 CNI 加密 | 规格 025 M3、ADR-0030 | **改为常设约束**：多节点须 `wireguard-native`（AC14） |
| 8 | 遥测连接（OTLP、obs 内部）的 mTLS | 规格 026 台账第 11 项 | **覆盖**：OTLP 为 mTLS；obs 内部为服务端认证 TLS（理由见设计第 12 节） |
| 9 | runtime-host 与连接器的直接遥测导出 | 规格 026 台账第 12 项、ADR-0031 | **runtime-host 日志**：由 server 经 server → runtime-host 的 mTLS 连接拉取后代为导出（AC17，协调者决定）；kernel、connectors 网络上仍不放接收端；**连接器**指标与日志 → **7.7**（路线图已注明） |
| 10 | obs 后端之间明文 | 规格 026 R46 | **覆盖**（设计第 12 节） |
| 11 | OpenBao 专用监听（`connsecrets` / 8203） | 规格 027、ADR-0032 | **纳入清单**：服务端认证 TLS 1.3 保持；监听级强制客户端证书无收益；未认证端点仍归 R50 |
| 12 | 本地合成数据湖连接不加密 | 规格 027 R17 扩充、规格 021 原语清单 | **覆盖**：TLS 1.3，`tls` 必填（AC9） |
| 13 | edge → server 的转发头信任依赖 Pod 网段与排除表 | 规格 025 设计第 4 节 | **覆盖并简化**：只采信 edge 身份连接上的转发头（AC4） |
| 14 | 本地 HTTP 开关 `GULING_ALLOW_INSECURE_S3`；本地 Keycloak 后端通道为 HTTP | 规格 016、018 | **覆盖**：本地也加密，删除 `GULING_ALLOW_INSECURE_S3`；`GULING_ALLOW_INSECURE_OIDC` 只剩浏览器可见的 http 地址 |
| 15 | data-plane → 模型网关复核接口 | 规格 022 | **覆盖**：mTLS（AC4） |
| 16 | valkey | 任务要求；规格 025（生产不部署） | **覆盖**：本地只开 TLS 端口并要求客户端证书；7.1 沿用（AC8） |
| 17 | 国密 TLS / TLCP | 规格 021、025 台账第 18 项 | → **8.2**；本步不阻塞（AC16） |
| 18 | 证书吊销 | 安全审查 M2 | **覆盖**：B / C 类可吊销，CRL 由校验方加载、过期即拒绝（AC3、AC10） |
| 19 | 多副本的证书身份 | 规格 019 / 025 → 7.1 | → **7.1**：身份按服务而非副本，本步不阻塞 |
| 20 | 每个 DSH 实例的独立身份 | R11、规格 025 → 7.1 | → **7.1**；本步的 runtime-host 证书属于整个运行时容器（R51） |
| 21 | 以签发身份续期证书以减少仪式 | 本规格的被否决方案 | edge 与 runtime-host：**覆盖**（`guling-cert-auto`，协调者决定 N2）；其余 90 天证书 → **8.5** 复议（路线图已注明） |

## 用户故事

- 作为医院的安全负责人，我在接入真实数据前看到证据：清单中的每条连接都被观察到是 TLS 1.3；捕获中没有明文协议报文与哨兵值；每个监听都在清单中；伪造、缺失、过期或已吊销的客户端证书全部被拒。
- 作为运维人员，OpenBao 客户端的证书我不用管；其余组件的证书随运维令牌仪式续期，令牌只能签发这些证书；到期前有告警；续期不中断业务；证书泄露时我能吊销它。
- 作为平台开发者，我只从 `packages/tls` 取得监听与客户端的 TLS 配置。
- 作为 Kubernetes 运维，我能把古灵部署到启用了 WireGuard CNI 加密的多节点 k3s 上。

## 验收标准

- **AC1 连接清单（NFR-SEC-007）**：
  - 设计第 2 节列出每一条连接：发起方、接收方、连接名、compose 地址与端口、Kubernetes 对应、目标（`mtls` / `tls-server-auth`）、客户端认证方式、服务端身份；`tls-server-auth` 的每一行写明理由。
  - `tools/stack/test/tls-inventory.test.ts`：
    - 规格 025 流量矩阵与 compose 网络成员关系中每一条可达的服务流量都有一行；
    - 没有明文目标的行；
    - 渲染后的 compose 与 chart 中服务之间的地址一律为 `https://<身份>.guling.internal`；
    - 每个客户端容器 / Pod 的 `extra_hosts` / `hostAliases` 覆盖它要连接的每个名称，且解析到清单中的地址。
- **AC2 内部 PKI（REQ-OPS-004、NFR-SEC-002）**：
  - OpenBao 挂载 `pki-internal/`（ECDSA P-256 根，10 年，私钥不可导出）。每个身份一个角色，只允许该身份的 DNS 名（数据库客户端另允许 CN = 角色名），**`allow_ip_sans=false`**。A 类角色 `no_store=true`，B / C 类角色 `no_store=false`（可吊销）。
  - 每个 A 类服务的策略只能 `update` 自己的 `pki-internal/issue/<身份>`。B / C 类证书只能由新策略 `guling-cert-renew` 签发：只有 B / C 类身份的 `issue` 与 `revoke`，以仪式签发的 15 分钟令牌使用，不是完整的 `guling-ops`。
  - 任何策略都不能 `sign-verbatim`、改角色、改签发者或整理。
  - 测试见设计"验收标准 → 测试"AC2 行。
- **AC3 签发、轮换与吊销（NFR-SEC-003、NFR-SEC-007）**：
  - **A 类**（server、data-plane、model-gateway、archiver，✱ connector-lake、登录核对）：进程内签发，24 小时，剩余一半时续期，私钥只在内存。
  - **B / C 类**：edge 与 runtime-host 30 天，由只能签发这两个角色的自动续期身份 `guling-cert-auto` 每 10 天换新（宿主定时器 / CronJob，不需要仪式，协调者决定 N2）；其余 90 天，剩余 < 30 天时由 `pnpm secrets:renew certs` 续期（本地 `stack:up` 自动；单机生产与 Kubernetes 用 `guling-cert-renew` 令牌）。仪式只用于 90 天证书、吊销与策略变更。
  - 续期后新连接使用新证书，已建立的连接不受影响（设计第 5 节）。
  - **吊销**：`pnpm secrets:revoke-cert <身份> <序列号>` 吊销 B / C 类证书。B / C 类证书的校验方加载 OpenBao 发布的 CRL 并周期刷新；CRL 过期或超过上限未刷新即拒绝（设计第 5 节）。
  - 轮换期间（每秒 5 次工具调用）失败调用数为 0；吊销后 15 分钟内新连接被拒。
- **AC4 服务之间 mTLS 与按名称身份授权（NFR-SEC-007、NFR-SEC-002）**：
  - 古灵自己的每个监听只接受 TLS 1.3，不保留明文端口。mTLS 监听按允许列表核对对端 DNS 身份，不符即断开并记 `tls.peer-denied`。
  - 允许列表：server `/api` ← edge；server 内部接口 ← data-plane；data-plane 内部接口 ← server；网关复核接口 ← data-plane；runtime-host ← server；连接器 ← data-plane。
  - 客户端以名称连接，按名称核对服务端证书（Node 默认 `checkServerIdentity`）。内部 CA 签发的证书带 IP SAN 即拒绝。
  - 健康检查改为只在 `127.0.0.1:8099` 上的明文健康监听，只有 `/healthz` 与 `/readyz`，不经任何网络链路。
  - server 只采信 edge 身份连接上的 `X-Forwarded-For`；删除 `TRUSTED_PROXIES` 与 `TRUSTED_PROXIES_EXCLUDE`。
- **AC5 DSH 发起的连接（REQ-KER-006、NFR-SEC-007）**：
  - runtime → data-plane MCP、runtime → 模型网关为服务端认证的 TLS 1.3。DSH 以 `https://data-plane.guling.internal:8091/mcp` 与 `https://model-gateway.guling.internal:8090/v1` 连接，名称由运行时容器的 `extra_hosts` / `hostAliases` 固定。客户端仍由会话上下文令牌与实例模型凭据认证。
  - DSH 以 `NODE_EXTRA_CA_CERTS` 信任内部 CA，由方言的 `launch.env` 注入。运行时镜像的 `ALLOWED_ENV` 白名单加入该变量（ADR-0014 修订），`runtime-images.test.ts` 断言白名单覆盖它。DSH 接触面清单第 11 行登记。
  - **T001 验证**（判据见设计"待决问题"第 1 项）：DSH 遵守 `NODE_EXTRA_CA_CERTS` 并复用连接。不通过即实施既定退路：runtime-host 在 `127.0.0.1` 上为 DSH 转发，只转发到两个固定上游，以 `runtime-host` 身份发起 mTLS（设计第 7 节）；随后重测 AC13。退路也不通过则本步不合入。
  - 契约测试增加"DSH 经 HTTPS（内部 CA、按名称）调用 MCP 工具与模型端"与负例"未知 CA 时调用失败"。
- **AC6 server → runtime-host（NFR-SEC-007、REQ-OPS-004）**：
  - runtime-host 的监听改为 mTLS，只接受 server 身份；server 以 `https://runtime-<版本>.guling.internal:7070` 连接，地址为 kernel 网络固定地址 `172.30.20.20`（Kubernetes 中为固定 ClusterIP）。
  - 共享密钥退役：删除 `RUNTIME_HOST_SECRET(_FILE)`、compose secret `runtime_host_secret` 与 Kubernetes Secret `guling-runtime-host`（改为 `guling-runtime-host-tls`）；server 不再读取 `platform/server/runtime-host`。
- **AC7 PostgreSQL（NFR-SEC-007、R41）**：
  - 服务器：`ssl=on`，TLS 1.3 下限，`ssl_ca_file` 为内部 CA；证书只有 DNS 名 `postgres.guling.internal`。
  - `pg_hba`：
    - `hostnossl … reject` 拒绝一切非 TLS 连接；
    - 四个服务角色为 `hostssl … scram-sha-256 clientcert=verify-full`，compose 中仍绑定 4.3a 的 /32 来源地址；
    - 所有者与本地 dev-ports 两行不要求客户端证书；
    - `guling_bao`：compose 中按 T001 结论；**Kubernetes 中必须有客户端证书，没有只靠口令的退路**（安全审查 M3）。
  - 客户端（node-postgres）：以 `postgres.guling.internal` 连接并按名称校验，出示 A 类证书，`enableChannelBinding: true`。
  - 配置校验拒绝数据库 URL 中的 `sslmode` 与其他 `ssl*` 参数（防止 URL 覆盖 TLS 配置）。
  - 静态测试断言 `pg_hba.conf` 与 `pg_hba.prod.conf` 中没有缺 `clientcert=verify-full` 的服务角色行。
- **AC8 valkey**：本地 compose 只开 TLS 端口（`port 0`、`tls-port 6379`、`tls-auth-clients yes`、TLS 1.3），口令保留；健康检查与 dev-ports 转发走 TLS。chart 不部署；7.1 沿用。
- **AC9 第三方组件与其余连接**：
  - **OpenBao**：两个监听保持 TLS 1.3 服务端认证与现有认证方式（`pki/` 的单一用途证书不变，见设计第 11 节）。
  - **Keycloak**：本地也改为 HTTPS；edge 与 server 按名称校验；Keycloak → keycloak-db 为 TLS 1.3 + SCRAM，校验服务端证书。
  - **SeaweedFS S3**：本地与生产都为 TLS 1.3；S3 网关支持强制客户端证书（T001）则为 mTLS，否则为服务端认证 + SigV4（清单中写明理由）。
  - **合成数据湖、sim-model（仅本地）**：同样的 TLS 配置；模型网关的后端条目增加 `caFile`。
  - **遥测（4.7）**：服务 → Collector 为 mTLS 加每服务令牌；obs 内部为服务端认证 TLS 1.3。
- **AC10 失败即拒绝（NFR-SEC-003）**：
  - 证书过期、未生效、来自未知 CA、已吊销、带 IP SAN（内部 CA）、身份不在允许列表、名称不符、TLS 版本低于 1.3，一律拒绝；不回退明文，不跳过校验，不存在关闭内部 TLS 的配置项。
  - CRL 过期或超过 24 小时未刷新时，依赖该 CRL 的校验一律失败。
  - 自身证书在剩余 25% 时仍未续期即告警 `tls.renew-failing`，到期即停止服务。
  - B / C 类证书过了续期点仍未续期即告警 `tls.cert-expiring`：edge 与 runtime-host 在剩余 ≤ 14 天时，其余在剩余 ≤ 21 天与 ≤ 7 天时（每日检查，不需要令牌，设计第 5 节）。
  - 投放的 CRL 文件剩余 ≤ 3 天即告警 `tls.crl-stale`；postgres 的 CRL 作用于全部客户端证书，由每日的宿主定时器刷新（安全复审 N1）。
  - 设计第 14 节的失败模式表逐行有测试。
- **AC11 抓包测试与覆盖（NFR-SEC-007，安全审查 M1）**：
  - `pnpm tls:capture --target compose|k3s` 按设计第 15 节在网桥 / `cni0`（多节点另加 `flannel-wg` 与节点网卡）上抓包，同时运行带合成哨兵的冒烟与每个监听的 TLS 探测。
  - 判定：
    - D1–D8 全部为 0；正对照必须被检出；
    - **覆盖**：清单中两端都存在于被测拓扑的每一行，至少观察到一条 TLS 1.3 流。未观察到的行标为"未覆盖"，使测试失败，直到补上触发它的冒烟步骤；
    - **监听扫描**：每个容器 / Pod 网络命名空间中 `ss -ltn` 列出的每个非回环监听都对应清单中的一行，且对它的明文探测得不到明文应答。
  - 结果写入 `experiments/results/tls-capture-<compose|k3s>.json`。
- **AC12 负例矩阵（NFR-SEC-007、NFR-SEC-003）**：对每个 mTLS 监听：明文、TLS 1.2、无客户端证书、他 CA、身份不符、过期、已吊销（B / C 类客户端身份，即 edge → server）全部被拒，允许的身份成功；PostgreSQL 另加 CN 与角色不符；valkey 与 Collector 只核对证书链。compose 与 k3s 都运行，探测从被允许的网络位置发起。
- **AC13 性能（NFR-PERF-002）**：同一次静默会话中先后运行本步之前的提交与本步的 `pnpm bench:pep`（默认、`handles`、`break-glass`，各 3 次有效运行）：P95 < 20 ms；P50 增加 ≤ 1 ms；稳态每 1000 次工具调用的新握手数 ≤ 5。得不到静默窗口时按规格 025 AC13 移到 4.9。
- **AC14 多节点（REQ-OPS-002，安全审查 M4）**：
  - values schema：`cluster.multiNode: true` 时 `cluster.cniEncryption` 必须为 `wireguard-native`；
  - 安装前检查：多节点时每个节点的 flannel 后端注解都为 `wireguard-native`，否则拒绝；非 k3s 发行版的多节点部署拒绝，直到登记了等价检查；
  - 运维文档写明：每个节点都能读取它所运行 Pod 的 TLS Secret；
  - 在两节点 k3s（`wireguard-native`）上跨节点放置工作负载，`k8s:smoke`、`k8s:netcheck`、`k8s:tlscheck`、`tls:capture --target k3s` 全部通过；节点网卡上只有 TLS 与 WireGuard 封装流量。
- **AC15 文档与登记**：
  - ADR-0033 改为 accepted，并按其"对既有 ADR 的修订"写入 ADR-0014 / 0018 / 0020 / 0024 / 0030 / 0031；
  - NFR-SEC-007 已于 2026-11-15 修订；路线图 4.12、7.7、8.5 行文已更新，规格 021 原语清单已追加增补；
  - 实现完成时更新：风险 R17、R39、R40、R41、R46、R50 与新增 R51；arc42 第 7、8、11 章；DSH 接触面清单；规格 019 / 025 / 026 / 027 设计修订记录；运维文档；路线图状态与进展日志。
- **AC16 原语清单（NFR-CMP-001）**：内部 TLS 的协议、套件、曲线只在 `packages/tls` 中设置。静态测试断言其他包与应用中没有 `minVersion`、`maxVersion`、`ciphers`、`ecdhCurve`、`secureProtocol` 等 TLS 参数。规格 021 原语清单把它登记为国密模式下的例外。
- **AC17 runtime-host 日志经 server 导出（REQ-OPS-005，协调者决定）**：
  - runtime-host 把自己的结构化日志（不含 DSH 的输出）放进内存环形缓冲（1 MiB，满则丢弃最旧的并计数）；
  - server 每 30 秒经 mTLS 拉取（`GET /v1/logs?after=<序号>`），按规格 026 的字段白名单与清洗规则，以 `service=runtime-host` 导出；4.7 未合入时写入 server 自己的结构化日志；
  - kernel 网络上不放任何遥测接收端。

## 边界情况

- **OpenBao 封存或不可达时启动**：A 类服务取不到证书，不开始监听，就绪失败。
- **续期时 OpenBao 短暂不可达**：退避重试，证书未过期即继续服务。`SECRETS_MAX_STALENESS`（≤ 900 秒）远短于剩余的 12 小时。
- **CRL 刷新失败**：24 小时内沿用上次的 CRL（CRL 有效期 7 天）；超过即拒绝依赖它的握手并告警 `tls.crl-stale`。postgres 的 CRL 文件过期会使全部数据库连接失败，因此每日刷新、剩余 ≤ 3 天即告警。
- **自动续期失败**：edge 与 runtime-host 证书剩余 ≥ 20 天，两次失败（20 天）后剩余 ≤ 14 天即告警，运维可手工执行 `secrets:renew certs --force edge runtime-host`。
- **时钟偏差**：`not_before` 回拨 30 秒；更大的偏差导致握手失败。
- **运行时证书轮换时有活动会话**：只替换安全上下文，已有连接与实例不受影响。
- **签发者轮换**（CA 泄露的应急）：信任包同时含新旧签发者 → 全部换新 → 移除旧签发者（运维手册）。
- **地址变化**（Kubernetes 改了 ClusterIP）：证书只含名称，不需要重签；只改 `hostAliases`（chart 由 values 渲染）。
- **宿主开发模式**：`stack:up` 以本地根令牌为宿主进程签发开发身份；宿主 `/etc/hosts` 不被修改，宿主进程以 `servername` 指定名称、连接 `127.0.0.1` 的转发端口。
- **DSH 升级改变了 HTTP 客户端**：`kernel:check` 的契约测试失败，阻止升级。
- **同一部署运行两个 DSH 版本**：每个运行时有自己的名称与固定地址，共用 `runtime-host` PKI 角色（名称模式 `runtime-*.guling.internal`）。
- **4.7 / 4.8 尚未合入**：对应清单行标为"随该步骤启用"，覆盖判定只计入被测拓扑中实际存在的行。
- **客户自带 PKI**：`pki-internal/` 可以是客户 CA 签名的中间 CA。
- **WireGuard 内核模块缺失**（多节点）：k3s 的 `wireguard-native` 后端启动失败，安装前检查拒绝。

## 不做

- **国密 TLS / TLCP**：8.2。
- **服务网格与 cert-manager**：见设计"被否决的更简单方案"。
- **A 类证书的吊销**：24 小时的短期证书不进入 CRL。
- **OCSP**：CRL 足够。
- **浏览器 ↔ edge、模型网关 → 外部后端、Alertmanager → 外部接收方**：不在 NFR-SEC-007 范围。
- **OpenBao 的 TLS 客户端证书认证**：重新评估后仍不采用。
- **以签发身份续期 90 天证书**：→ 8.5 复议（edge 与 runtime-host 已由 `guling-cert-auto` 自动续期）。
- **每个 DSH 实例的独立证书身份**：7.1。
- **连接器的日志与指标收集**：7.7。
- **任何宿主范围的 Docker 清理**：工具只删除自己命名的容器与 `.tmp/` 下的文件。

## 修订记录

- 2026-11-15 初稿（draft）。
- 2026-11-15 协调者决定接受偏离并直接修订 NFR-SEC-007；DSH 的 `NODE_EXTRA_CA_CERTS` 为带既定退路的 T001 验证项（AC5）。
- 2026-11-15 按文档审查（5 项）修订：ADR-0033 增加对 ADR-0014 / 0018 / 0020 / 0024 / 0030 / 0031 的修订文本；`ALLOWED_ENV` 与 `runtime-images.test.ts`（AC5）；路线图 4.12 行文重写（含 REQ-OPS-002），7.7、8.5 补注；规格 021 原语清单增补；runtime-host 日志经 server 拉取（AC17）；验收标准 → 测试逐行命名；NFR-CMP-001 映射到 AC16。
- 2026-11-15 按安全复审（通过，以 T001 第 2、3、5、9 项为条件）修订：N1 postgres CRL 的每日刷新与 `tls.crl-stale`；N2 edge 与 runtime-host 证书由 `guling-cert-auto` 每 10 天自动换新；N3 ADR-0033 文本更正。
- 2026-11-15 按安全审查（1 高 4 中 4 低）修订：H1 身份按名称（`extra_hosts` / `hostAliases`、`allow_ip_sans=false`、带 IP SAN 的证书被拒）；M1 覆盖判定与监听扫描（AC11）；M2 B / C 类可吊销与 CRL、edge 与 runtime-host 30 天（AC3、AC10）；M3 Kubernetes 中 `guling_bao` 必须有客户端证书；M4 多节点须 `wireguard-native`（AC14）；低项：`guling-cert-renew` 窄策略、退路转发只到固定上游、数据库 URL 拒绝 `sslmode`、`pg_hba.prod.conf` 静态测试。
