---
status: accepted
date: 2026-11-15
related: [NFR-SEC-007, REQ-OPS-004, REQ-OPS-002, REQ-KER-005, REQ-KER-006, NFR-SEC-003, NFR-PERF-002, ADR-0002, ADR-0018, ADR-0020, ADR-0024, ADR-0026, ADR-0030, ADR-0031, ADR-0032]
amends: [ADR-0014, ADR-0018, ADR-0020, ADR-0024, ADR-0030, ADR-0031]
---

# ADR-0033 服务间传输加密：OpenBao 内部 PKI、按名称身份授权的 TLS 1.3、数据库客户端证书叠加 SCRAM

## 背景

路线图 4.12（规格 028）要满足 NFR-SEC-007：域内服务之间与到数据库的连接全部加密，抓包中没有明文，伪造或缺失客户端证书的连接全部被拒。它是任何使用真实数据的试点的硬前置；在它合入之前，chart 只允许单节点或 CNI 加密（ADR-0030）。

现状：

- 只有到 OpenBao 的连接（TLS 1.3，`pki/` 签发）与 SeaweedFS gRPC（mTLS，`pki-seaweed/`）是加密的（ADR-0024）。
- 服务令牌、连接器令牌、启动计划中的实例模型凭据、运行时主机共享密钥、数据库查询结果在内部网络上明文（R17）。
- Kubernetes 中 Pod 地址不固定，`pg_hba` 无法按来源地址绑定角色（R41）。
- DSH 是不可修改的第三方内核（ADR-0002），它的 MCP 与模型客户端不能出示客户端证书。

## 决策驱动因素

- 失败即拒绝、数据不出域（宪章 3、4）。
- 简单优先（宪章 5）：不新增组件与第三方依赖；compose 与 Kubernetes 同一套机制。
- 恢复按角色的数据库绑定（R41）。
- 不碰 DSH 内部（硬规则）。
- 不阻塞国密 TLCP（8.2）。

## 考虑过的方案

### 一、加密放在哪一层

1. **CNI 加密（WireGuard）**：只在 Kubernetes 中有效，同节点流量不经隧道，不提供服务身份。保留为可选的纵深防御。
2. **服务网格**：新增控制面与代理；compose 中不可用；与固定 ClusterIP、不依赖 DNS 的设计冲突。
3. **应用层 TLS 1.3，每条连接**（选定）。

### 二、签发者

1. **cert-manager**：新控制器，只在 Kubernetes 中可用。
2. **step-ca 等新 CA 组件、宿主 `openssl` 脚本**：新增组件或受宿主工具影响（规格 019 已否决）。
3. **OpenBao PKI 的 `pki-internal/` 挂载**（选定）：4.3a 已运行两个 PKI 根，规格 025 已为 Keycloak 规划 `pki-internal/`；客户 CA 可作为其上级。

### 三、证书的投放

1. **全部由部署工具签发文件**：OpenBao 客户端本可自行签发；文件扩大 R40。
2. **扩展规格 025 的签发身份 `guling-issuer` 续期全部证书**：免去仪式，但签发身份会能签出 postgres、runtime-host 等服务端身份，Kubernetes 中还需要 Secret 更新与 `exec` 权限。
3. **按类别**（选定）：A 类（OpenBao 客户端）进程内签发 24 小时证书、私钥只在内存、不进入 CRL；B / C 类（不能访问 OpenBao 的古灵进程与第三方组件）可吊销：edge 与 runtime-host 30 天，由只能签发这两个角色、绑定宿主一次性服务地址（Kubernetes 中为专用服务账号）的 `guling-cert-auto` 每 10 天自动换新；其余 90 天，以只能签发与吊销 B / C 类身份的 `guling-cert-renew` 令牌（仪式签发，15 分钟）续期。

### 三之二、吊销

1. **不吊销，只靠短期证书**（初稿）：90 天证书泄露后长期有效。
2. **OCSP**：需要在线响应服务。
3. **B / C 类 `no_store=false`，OpenBao 发布 CRL，校验方周期加载，过期或超时未刷新即拒绝**（选定）。

### 四、身份

1. **按地址判定**：Kubernetes 中客户端地址不固定。
2. **按 IP 连接、IP SAN 作为地址、DNS SAN 作为身份**（初稿）：PKI 角色不能约束 IP SAN，服务能签出带他人地址的证书。
3. **按名称连接与校验**（选定）：客户端一律以 `<身份>.guling.internal` 连接，名称由 compose `extra_hosts` / Kubernetes `hostAliases` 固定到地址（不经 DNS）；每个校验方（Node、nginx、Go、JDBC、node-postgres）按名称核对；`pki-internal` 角色 `allow_ip_sans=false`，带 IP SAN 的证书被拒；每个监听一个允许列表。数据库客户端的 CN 为角色名。

### 五、DSH 发起的连接

1. **runtime-host 回环转发并发起 mTLS**：多一跳；客户端证书只能代表整个运行时容器（R11）。作为退路。
2. **服务端认证的 TLS 1.3，DSH 以 `NODE_EXTRA_CA_CERTS` 信任内部 CA，客户端仍以会话上下文令牌与实例模型凭据认证**（选定）。kernel 网络没有出口，全局信任不扩大攻击面。

### 六、数据库认证

1. **只用 `cert`**：返工 4.3a 的口令轮换，且证书与口令同源，不更安全。
2. **只用 SCRAM over TLS**：恢复不了 R41。
3. **`hostssl` + `scram-sha-256` + `clientcert=verify-full`（CN = 角色名），客户端支持时 SCRAM-SHA-256-PLUS**（选定）：被盗口令单独不可用。所有者与第三方组件的数据库连接为 TLS + SCRAM。

### 七、OpenBao 的 TLS 客户端证书认证（ADR-0024 方案 3 的重新评估）

- 证书认证方法需要首次登录前就有私钥文件，比 48 小时、限次、地址绑定的 `secret_id` 更差；Kubernetes 中已有投射令牌认证。仍不采用。
- 监听级强制客户端证书：主监听无法引导；专用监听（ADR-0032）的威胁是持有证书的连接器本身。不采用。

### 八、验证

1. **在每个容器 / Pod 的网络命名空间内抓包**：Kubernetes 中需要带 `NET_RAW` 的临时容器，与 Pod Security `restricted` 冲突。
2. **在 compose 网桥与 k3s 节点的 `cni0`（多节点另加隧道与节点网卡）上抓包，配合哨兵值、协议检测、TLS 1.3 合规检查与正对照；清单中每一行必须被观察到 TLS 1.3 流；每个非回环监听都必须在清单中**（选定）。

### 九、多节点

1. **传输加密之后解除 CNI 加密要求**（初稿）：未认证的 VXLAN 允许底层网络上的主机注入或观察封装流量。
2. **多节点须 WireGuard CNI 加密（k3s `wireguard-native`），schema 与安装前检查强制**（选定）。

## 决策

- 应用层 TLS 1.3（最低与最高都为 1.3）覆盖每一条域内连接；古灵控制两端的连接为 mTLS 并按允许列表授权，DSH 发起的连接与以逐请求凭据认证的第三方组件为服务端认证。没有明文目标，也没有关闭 TLS 的配置项。
- 签发者为 OpenBao `pki-internal/`，每个身份一个角色、每个服务只能签发自己的身份，不签发 IP SAN；客户端按名称连接与校验；A / B / C 三类证书如上，B / C 类可吊销（CRL）。
- 数据库为 `hostssl` + SCRAM + `clientcert=verify-full`；server 只采信 edge 身份连接上的转发头。
- TLS 参数只在 `packages/tls` 中设置，签发者在 `CertificateIssuer` 接口之后，8.2 可替换为 TLCP 与 SM2 签发者。
- 多节点须 `wireguard-native` CNI 加密（修订 ADR-0030，把"4.12 之前"的临时约束改为常设约束）。

## 后果

- 正面：R17 消除；R41 在 Kubernetes 中恢复；运行时主机共享密钥退役；转发头信任不再依赖地址；证书身份不依赖地址，ClusterIP 变化不需要重签。
- 负面 / 代价：90 天证书约每 60 天一次续期仪式；宿主 root 可借 `guling-cert-auto` 签出 edge 与 runtime-host 证书（等同宿主已被攻破，R45 同类）；postgres 的 CRL 过期会使全部数据库连接失败（每日刷新与告警）；Kubernetes 中多出几个 TLS Secret 例外，节点能读取其上 Pod 的 Secret；每个客户端都要维护 hosts 映射；剩余风险 R51（DSH 连接无 TLS 层客户端认证、运行时私钥可被同容器实例读取、部分第三方客户端不能加载 CRL、仪式频率、Collector 与 valkey 只核对证书链、obs 内部与可能的 S3 只有服务端认证、`pki/` 与 `pki-seaweed/` 的单一用途证书仍按地址、节点读取 Secret）。

## 对既有 ADR 的修订（本 ADR 接受时写入被修订的 ADR）

下列文本在本 ADR 改为 accepted 时，作为带日期的修订记录写入被修订的 ADR；正文中被更正的句子按"原文 → 改为"替换。

### ADR-0014（运行时实例隔离）

- 修订记录追加：
  > 2026-11-15（规格 028，ADR-0033）：运行时镜像的 `ALLOWED_ENV` 增加 `NODE_EXTRA_CA_CERTS`，方言的 `launch.env` 把它设为镜像内公开的 `internal-ca.pem` 路径，使 DSH 以服务端认证的 TLS 1.3 访问 data-plane MCP 与模型网关。该变量只增加一个信任锚、不开启任何能力；kernel 网络没有出口，DSH 能连到的只有 data-plane 与模型网关。内部 CA 为全部内部身份签发证书，并不只为这两者作证；防护来自 DSH 按固定名称（`data-plane.guling.internal`、`model-gateway.guling.internal`，由 hosts 映射固定地址）校验服务端证书的 DNS 名，而每个服务只能签出自己的名称。runtime-host 的证书路径与私钥不进入 `launch.env`。单测 `runtime-images.test.ts` 继续保证镜像白名单覆盖方言环境变量。决策本身不变。

### ADR-0018（工具总线与地址绑定）

- 第 56 行附近，原文"4.6 以 mTLS / NetworkPolicy 消除。" → 改为"4.6 以 NetworkPolicy 收窄，4.12（规格 028，ADR-0033）以 mTLS 消除：data-plane ↔ server 与 data-plane → 连接器的服务令牌只在 mTLS 连接内传输。"
- 修订记录追加：
  > 2026-11-15（规格 028，ADR-0033）：MCP 监听（kernel 地址）改为服务端认证的 TLS 1.3；内部接口与连接器调用改为 mTLS，按允许列表核对对端身份。各监听只绑定一个网络地址的做法不变。

### ADR-0020（模型网关）

- 修订记录追加：
  > 2026-11-15（规格 028，ADR-0033）：网关在 kernel 地址上的模型端（8090）改为服务端认证的 TLS 1.3，DSH 以 `NODE_EXTRA_CA_CERTS` 信任内部 CA，客户端仍以实例模型凭据认证；复核接口（规格 022）改为 mTLS，只允许 data-plane 身份。携带 `instanceSecrets` 的启动计划此后只经 server → runtime-host 的 mTLS 连接传输（R17 中"启动计划在 kernel 网络上明文"一项消除）。网关对外部后端的请求仍只信任系统 CA；后端条目的 `caFile` 只用于该后端。

### ADR-0024（OpenBao 生产形态）

- 第 77 行附近，原文"被否决（4.6 统一处理内部 mTLS 时再评估）。" → 改为"被否决。4.12（规格 028，ADR-0033）重新评估后仍不采用：首次登录前必须预先投放私钥文件，比限时、限次、地址绑定的 `secret_id` 更差；Kubernetes 中已有投射令牌认证。监听级强制客户端证书也不采用（主监听无法引导；专用监听的威胁是持有证书的连接器本身）。"
- 第 83 行附近（"TLS 信任"方案 1），原文末尾"被否决。" → 改为"对服务进程被否决。唯一例外是 DSH 进程（规格 028）：kernel 网络没有出口，DSH 只能连到 data-plane 与模型网关，二者的证书正由内部 CA 签发，因此 `NODE_EXTRA_CA_CERTS` 只允许出现在 DSH 的 `launch.env` 中（ADR-0014 修订）；古灵自己的服务仍只把 CA 交给具体连接。"
- 第 199 行附近，原文"SCRAM 没有通道绑定（数据库连接未加密，R17，4.6）" → 改为"SCRAM 没有通道绑定（数据库连接未加密，R17；4.12 以 TLS 1.3、客户端证书与通道绑定消除，规格 028）"。
- 修订记录追加：
  > 2026-11-15（规格 028，ADR-0033）：新增 PKI 挂载 `pki-internal/`（与规格 025 的定义相同，先到先建），每个身份一个角色；每个服务的策略只增加 `path "pki-internal/issue/<本身份>" { capabilities = ["update"] }`，角色一律 `allow_ip_sans=false`；新策略 `guling-cert-renew` 只能签发与吊销不访问 OpenBao 的组件的身份，以仪式签发的 15 分钟令牌使用，`guling-ops` 不获得任何 `pki-internal/issue`；公共拒绝片段显式拒绝 `sign*`、`sign-verbatim*`、`root*`、`intermediate*`、`roles*`、`config*`、`issuer*`、`tidy*`，服务策略另拒绝 `revoke*`；B / C 类角色 `no_store=false`，CRL 7 天、自动重建，A 类服务可读 `pki-internal/crl/pem`。OpenBao 的两个监听维持服务端认证的 TLS 1.3，客户端只为 OpenBao 连接信任 `openbao_ca`。

### ADR-0030（生产部署形态）

- "单节点"后果，原文"服务之间的传输加密（步骤 4.12，NFR-SEC-007）合入之前，chart 只允许单节点，或在多节点时要求 CNI 加密。" → 改为"多节点须 WireGuard CNI 加密（k3s flannel `wireguard-native`），不允许未认证的 VXLAN：`cluster.multiNode: true` 时 schema 要求 `cniEncryption: wireguard-native`，安装前检查核对每个节点的 flannel 后端注解，非 k3s 的多节点部署在登记等价检查之前拒绝；安装后增加 `k8s:tlscheck`（步骤 4.12，规格 028）。每个节点都能读取它所运行 Pod 引用的 Secret（含 TLS 私钥）。"
- 修订记录追加：
  > 2026-11-15（规格 028，ADR-0033）：Kubernetes Secret 例外清单改为：`guling-edge-tls`；`guling-db-owner`（迁移窗口）；`guling-runtime-host-tls`（取代共享密钥 `guling-runtime-host`）；Helm 发布记录；新增 `guling-edge-internal-tls`、`guling-postgres-tls`、`guling-obs-tls`（随 4.7）与不访问 OpenBao 的连接器的 `guling-connector-<名称>-tls`。理由：这些组件不访问 OpenBao（edge 为 R21，runtime 与连接器为分区约束，postgres 与 obs 为第三方且需要零停机重新加载），私钥只能由部署工具以运维令牌投放。server 只采信 edge 证书身份连接上的 `X-Forwarded-For`，`TRUSTED_PROXIES` 与 `TRUSTED_PROXIES_EXCLUDE` 删除。服务之间以 `<身份>.guling.internal` 连接，每个 Pod 以 `hostAliases` 把名称固定到 ClusterIP（不依赖 DNS 的原则不变）。Keycloak 证书只含名称（不再含固定 IP）。`pg_hba` 的服务角色行改为 `hostssl … scram-sha-256 clientcert=verify-full`，以证书 CN 恢复按角色的绑定（R41）。

### ADR-0031（可观测）

- 第 47 行附近，原文"两者的日志不收集（偏离，后续 4.12）。" → 改为"runtime-host 的日志自 4.12 起由 server 经 server → runtime-host 的 mTLS 连接拉取后代为导出（`service=runtime-host`，同一字段白名单与清洗）；连接器的日志与指标不收集（偏离，后续 7.7：由 data-plane 经已有的 mTLS 连接拉取）。"
- 第 130 行附近，原文"runtime-host 与连接器只有部分遥测（偏离，后续 4.12）。" → 改为"连接器只有链路（偏离，后续 7.7）；runtime-host 的指标与日志由 server 代为导出（4.12）。"
- 修订记录追加：
  > 2026-11-15（规格 028，ADR-0033）：服务 → Collector 的 OTLP 接收端改为 mTLS（`client_ca_file` 为内部 CA，TLS 1.3），每接收端令牌不变，身份仍由令牌决定；obs 内部为服务端认证的 TLS 1.3（共用 `obs` 证书；VictoriaMetrics / VictoriaLogs 单机版的客户端证书校验属于企业版）。直接导出的重新评估：kernel、connectors 网络上仍不放遥测接收端（runtime-host 私钥能被同容器的 DSH 实例读取，R51），改为 server 拉取 runtime-host 的日志。

## 验证方式

规格 028 的 `pnpm tls:capture`（compose 与 k3s，含两节点；覆盖判定与监听扫描）、负例矩阵（含带 IP SAN 与已吊销的证书）（`pnpm test:isolation`、`pnpm k8s:tlscheck`）、`openbao-policies.isolation.test.ts` 的签发矩阵、契约测试中的 DSH HTTPS 用例、`pgTlsCheck` 与 `pnpm bench:pep`。

## 修订记录

- 2026-11-15 初稿（proposed），随规格 028 起草。
- 2026-11-15 按安全复审修订：edge 与 runtime-host 证书改由 `guling-cert-auto` 自动续期；ADR-0014 修订文本更正——内部 CA 为全部身份签发，防护来自 DSH 按固定名称校验。
- 2026-11-15 按安全审查修订：按名称身份与 `allow_ip_sans=false`（四）；B / C 类吊销与 CRL、`guling-cert-renew`（三、三之二）；覆盖判定与监听扫描（八）；多节点须 `wireguard-native`（九，ADR-0030 修订文本相应改写）。
- 2026-11-15 按文档审查修订：增加"对既有 ADR 的修订"（ADR-0014 / 0018 / 0020 / 0024 / 0030 / 0031 的引用文本），`amends` 同步；runtime-host 日志改由 server 经 mTLS 拉取。

## 修订（ADR-0043，规格 038，2026-11-16）

- 新增的三类明文连接（server → 插件运行容器控制接口、data-plane → 运行器 MCP、server / data-plane → 监督进程）交接给 4.12（改为 mTLS 后控制密钥文件退出）。

## 修订（ADR-0044 / ADR-0046，2026-11-17，开发阶段接受）

- 按 [ADR-0044](0044-personal-instances-gvisor-network-boundary.md)、[ADR-0046](0046-data-plugins-and-data-gateway.md)"对既有 ADR 的修订"写入。原决策正文保留供追溯；新决策随步骤 9.1、9.6 实施落地，落地前现有实现的行为不变。Linux / 生产形态的前提见上述 ADR 的"前提"一节。
- ADR-0044：中继 → 模型网关 / 数据平面 / 内部包源为 mTLS（中继出示运行时宿主的客户端证书，上游按名称身份核对；连接须复用）。
- ADR-0046：数据平面 → 数据插件运行器为 mTLS 加 `aud` 为安装 id 的服务令牌；中继 → 数据源使用数据源自身的 TLS（古灵不终止），列入连接清单并写明理由。

## 注记（规格 044，步骤 9.6 实施，2026-11-21）

- 连接清单加入 server → 数据插件运行器（mTLS，客户端身份 `server`，控制密钥）与 data-plane → 运行器（mTLS，客户端身份 `data-plane`，一次性调用令牌 `typ: data-call`，签名 kid `data-plane`）；两者都核对服务端证书 SAN 中的租户（`tenant-<租户>.data-runner`），不跟随重定向。
- 运行器 → OpenBao（运行器专用 TLS 监听，证书含该 IP SAN）；中继 → 数据源使用数据源自身的 TLS（古灵不终止）。
