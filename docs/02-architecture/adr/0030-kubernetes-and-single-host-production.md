---
status: accepted
date: 2026-11-15
related: [REQ-OPS-002, REQ-EGR-001, NFR-PRIV-002, REQ-OPS-004, REQ-TEN-003, NFR-SEC-007, ADR-0009, ADR-0014, ADR-0017, ADR-0018, ADR-0021, ADR-0024]
amends: [ADR-0014, ADR-0021]
---

# ADR-0030 生产部署形态：不带 operator 的 Helm chart；集群内以固定 ClusterIP 与 NetworkPolicy 分区，不依赖 DNS；OpenBao Kubernetes 认证；k3s 以容器在本机验证；单机生产 compose 以 `DOCKER-USER` 规则封闭 edge 出站

## 背景

路线图 4.6 要求交付两种生产形态：Helm chart（REQ-OPS-002）与单机生产 compose。同时要求在网络层关闭 R21，即"只有模型网关能出外网"必须对 edge 也成立（REQ-EGR-001、NFR-PRIV-002）。

约束：

- **compose 的现有设计**：固定地址；每个监听只绑定一个网络（ADR-0018）；DNS 被视为外带通道（规格 015）；按服务的 AppRole 绑定 /32 来源地址，`pg_hba` 按角色限定来源（ADR-0024）。
- **本机环境**：开发机为 macOS 加 Docker Desktop。规格 015 已实测，Docker Desktop 上关闭 masquerade 拦不住出站。
- **项目规则**：不做全局安装；不使用付费服务；总下载量须 < 5 GB；新增组件须说明理由（宪章第 5 条）。

## 决策驱动因素

- 网络论证必须可以在运行的系统上测试，不能只停留在模板上。
- 业务密钥只在 OpenBao（REQ-OPS-004）。
- 两种形态共用同一套镜像、策略文件与服务配置项（arc42 7.5）。
- 新增组件最少，并可在本机验证。

## 考虑过的方案

1. **集群内服务发现**：
   - a. 使用集群 DNS（CoreDNS），服务按名称互访：最常见。但每个 Pod 都要放行 kube-dns，而 CoreDNS 会把外部查询转发到上游，DNS 外带通道随之打开。
   - b. 固定 ClusterIP（service CIDR 的静态分配段），不放行 DNS（只有需要解析后端主机名的模型网关可选放行）：与 compose 的固定地址一致。代价是部署时须给出 service CIDR 内的地址。
2. **集群内密钥交付**：
   - a. Kubernetes Secret（配合静态加密）：最简单，但违背"密钥全部在 KMS"，并在数据存储中留下副本。
   - b. OpenBao Agent Injector / CSI：新增有准入权限的控制器；而古灵的服务本身已是 OpenBao 客户端。
   - c. 服务以 OpenBao Kubernetes 认证直接取值。非 OpenBao 客户端（SeaweedFS、Keycloak）由同一 Pod 中复用 server 镜像的初始化容器渲染到内存。Secret 只留三个有理由、有生命周期的例外。
3. **数据库与证书**：
   - a. CloudNativePG、cert-manager 等 operator：功能完整，但都是新的特权控制器与 CRD。
   - b. chart 内的单副本 StatefulSet；内部证书由已有的 OpenBao PKI 签发；高可用留到 8.3。
4. **本机 Kubernetes**：
   - a. 虚拟机（Lima、colima、multipass）：需要全局安装，下载 0.5–1 GB 的镜像；
   - b. k3d：多一个二进制；
   - c. kind：节点镜像较大，而且不是单机版的目标发行版；
   - d. 以 compose 运行官方 `rancher/k3s` 镜像（privileged 容器），`kubectl` 用 k3s 内置版本，Helm 与 kubeconform 也以容器运行。
5. **单机 Linux 上封闭 edge 出站**：
   - a. 只关闭 masquerade：出站包保留容器源地址，能否得到回应取决于上游路由。不是控制手段。
   - b. edge 网络设为 internal，由宿主反向代理发布端口：宿主上多一个部署产物之外的进程。
   - c. Docker 网关模式 `isolated` / `routed`：`isolated` 只能用于 internal 网络，无法发布端口；`routed` 不阻止出站。
   - d. 固定 edge 网桥名，并在 `DOCKER-USER` 链中丢弃从该网桥发起、去往其他接口的新连接，在 `INPUT` 链中丢弃从该网桥发往宿主本机的新连接（IPv4 与 IPv6）。同时关闭 masquerade 作为纵深防御。systemd 单元在 Docker 启动之前创建链与规则；定时核对发现规则缺失即停止 edge。

## 决策

- **发现**：选 1b。
- **密钥**：选 2c，四个 Secret 例外：
  1. edge 对外主机名的 TLS 证书（让面向互联网的 edge 不接触 OpenBao）；
  2. 只在迁移窗口内存在的数据库所有者口令（所有者凭据离线保管，ADR-0024）；
  3. server ↔ runtime-host 的共享密钥（kernel 分区不得访问 OpenBao，步骤 4.12 以 mTLS 取代）；
  4. Helm 的发布记录（values 中没有密钥字段，部署后以全部秘密值扫描）。
- **数据库与证书**：选 3b。
- **本机 Kubernetes**：选 4d。
- **单机出站**：选 5d，并在 Docker-in-Docker（真实的 Linux Docker Engine 与 iptables）中实测；试点 Linux 主机上的复测属于 4.9。
- **其余要点**：
  - 全部应用组件固定 1 个副本（多副本在 7.1）；
  - 每个 DSH 版本一个运行时 StatefulSet；
  - DSH 状态目录放在内存型卷中；
  - 每实例一个 Pod 推迟到 7.1。
- **Kubernetes 中按端口的隔离**：一个 Pod 只有一个 IP，ADR-0018 的"每个监听只绑定一个网络地址"在集群中改由 NetworkPolicy 的"对端 × 端口"表达。
- **身份的前提**：Kubernetes 认证只核对服务账号，能在命名空间内创建 Pod 的主体即能冒充服务。安装与升级前以 `kubectl auth can-i` 检查，除 cluster-admin、内置控制器与登记的部署身份外没有主体具备该能力，否则拒绝；另以 OpenBao 审计日志核对登录 Pod 是否属于预期工作负载。
- **单节点**：服务之间的传输加密（步骤 4.12，NFR-SEC-007）合入之前，chart 只允许单节点，或在多节点时要求 CNI 加密。

## 后果

- **正面**：
  - 网络分区在两种生产形态中都可以测试：`k8s:netcheck` 逐对穷举；R21 有实测记录。
  - 集群中没有 DNS 外带通道。
  - 业务密钥不进入集群的数据存储。
  - 不新增控制器与 CRD。
  - 本机只需下载约 0.3 GB 的工具镜像。
- **负面 / 代价**：
  - 部署时须规划 service CIDR 内的固定地址；地址冲突时安装失败。
  - OpenBao 令牌只能绑定到 Pod 网段，不能绑定 /32；`pg_hba` 失去按角色的来源绑定，由 NetworkPolicy 补偿（R41，4.12 以客户端证书恢复）。
  - seaweedfs 与 keycloak 的主容器与其初始化容器共用网络策略，能连到 OpenBao（没有令牌）。
  - OpenBao 服务账号需要 `system:auth-delegator`。
  - 单机形态依赖运维在宿主上安装防火墙规则与 systemd 单元；Docker 使用 nftables 防火墙后端时脚本拒绝执行。
  - k3s 以 privileged 容器运行，只用于本机验证，不作为生产形态。
  - 单副本意味着没有高可用（8.3）。

## 对既有 ADR 的修订（本 ADR 接受时写入被修订的 ADR）

两条补充已经以"ADR-0030 接受时生效"的标注写入被修订的 ADR；本 ADR 接受时把标注中的日期填为接受日期。

- **ADR-0021**（"决策"中"发起"一条）：
  - 原文：状态 Cookie"`HttpOnly`、`SameSite=Lax`、路径限定该租户回调"。
  - 修订为：启用安全 Cookie 时，状态 Cookie 名为 `__Host-guling_oidc`，会话 Cookie 名为 `__Host-guling_session`；两种模式下状态 Cookie 的路径都改为 `/`（`__Host-` 前缀要求 `Path=/`、`Secure`、无 `Domain`）。其余属性不变。
  - 安全模式下只读取带前缀的名称，不回退读取旧名；请求带旧名时按其原路径清除。
  - 理由：防止兄弟主机写入 Cookie（4.1 安全审查 L4）。代价：同一浏览器的两个并发登录中后发起者覆盖先发起者；状态 Cookie 在 10 分钟内随同源请求发送（已加密、`HttpOnly`）。
- **ADR-0014**（"根治"一条）：
  - 原文："根治：Kubernetes 启动器改为每实例一个 Pod（步骤 4.6）；compose 单机形态保留此风险并在部署文档中说明。"
  - 修订为："根治：每实例一个 Pod 的启动器推迟到步骤 7.1（NFR-SEC-001）。步骤 4.6 的 Kubernetes 形态为每个 DSH 版本一个运行时 StatefulSet，同容器同 uid 的残余风险（R11）在 compose 与 Kubernetes 中都保留。试点约束为一套部署一个租户；运行时状态目录改为内存型，运行时池按年龄回收实例（规格 025）。"
  - 理由：需要新增有权创建 Pod 的启动器组件，并改动运行时池与启动计划的投递；这与 7.1 的自动扩缩、按模型分实例是同一套机制。

## 验证方式

- `pnpm chart:check`：`helm lint`、values JSON Schema 与负例、kubeconform、渲染结果的策略检查（没有 Secret 对象、每个工作负载都有 NetworkPolicy、只有白名单内的 `ipBlock`、restricted 安全上下文）。
- `pnpm k8s:smoke`、`pnpm k8s:netcheck`（本机 k3s）。
- `pnpm stack:r21-measure` → `experiments/results/r21-linux.json`。
- `tools/stack/test/prod-override.test.ts`；`pnpm stack:smoke --prod`。
- 详见规格 025。

## 修订（ADR-0043，规格 038，2026-11-16）

- 新服务与网络的 Helm / NetworkPolicy / 单机生产形态交接给 4.6：插件运行容器在 Kubernetes 中的形态、监督进程的形态 B 边车（`set*id` 参数过滤的 seccomp、不可转储）与 `hostPath` 规则沿用规格 034 第 4.2 节；单机生产要求 `userns-remap`；chart 禁止 `RUNNER_KEY_CHECK=shape` 与 `GULING_ALLOW_DEV_PLUGIN_HOST`。

## 补充（2026-11-22，步骤 4.8，规格 027，ADR-0032）

> 步骤 4.8（规格 027，ADR-0032）起：连接器分区到 OpenBao 只允许 `connector-lake` → `openbao` 的专用端口 `8203`（TLS，SAN 为 OpenBao 的固定 ClusterIP），不允许访问 `8200`；其他连接器到 OpenBao 一律不通。`connector-lake` 以自己的服务账号经 Kubernetes 认证；其配置（`LAKE_SOURCES`、`LAKE_TENANTS`、目录文件）以 ConfigMap 渲染，不含口令；values schema 拒绝 `synthetic: true` 与通配租户绑定，副本固定为 1，`statistical` 按连接器名强制。
>
> 4.8 只交付本地 compose；上述 Helm 部分由 4.6 实施（规格 025 实现清单）。
