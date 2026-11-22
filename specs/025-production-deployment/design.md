---
status: approved (autonomous, 2026-11-15)
spec: 025-production-deployment
adrs: [ADR-0030, ADR-0006, ADR-0009, ADR-0018, ADR-0021, ADR-0023, ADR-0024]
---

# 生产部署形态 设计

## 现状盘点

| 项 | 现状（4.3a 合入后的目标状态） | 本步 |
|---|---|---|
| 部署形态 | 只有本地 compose（`deploy/compose/docker-compose.yml`），固定子网 172.30.x 与固定地址，`pnpm stack:up` 多阶段引导 | 增加 Helm chart（`deploy/helm/guling`）与单机生产覆盖文件 |
| 网络 | app、kernel、connectors、sso、archive 为 internal；edge、devports 因发布端口保留出站（R21）；只有 model-gateway 接 egress | Kubernetes 用 NetworkPolicy；Linux 单机用 `DOCKER-USER` 规则封闭 edge 出站 |
| 身份 | 按服务 AppRole，`secret_id` 与令牌绑定 /32 来源地址；`pg_hba` 按角色限制来源 | compose 不变；Kubernetes 改用 Kubernetes 认证 |
| 引导 | 本地引导（1/1 份额，从 `.env` 播种） | 增加生产引导 `pnpm secrets:bootstrap` |
| Cookie | `guling_session`；`guling_oidc` / `__Secure-guling_oidc`，路径限于回调 | 安全模式改用 `__Host-` |
| Keycloak | `start-dev`、H2、profile `sso` | 生产模式、HTTPS、独立数据库 |
| DSH 状态目录 | 命名卷 `dsh-instances`（磁盘明文，R12 扩展） | 内存 |
| CI | `.github/workflows/ci.yml` 只跑 `pnpm check` 与契约（参考用，无运行器） | `pnpm ci:local` |
| 基准 | `bench:pep` 在高负载宿主上数值不稳定 | `pnpm bench:quiet`，固定协议 |

## 方案

### 1. 工具与版本

全部以容器运行，按摘要锁定，不做全局安装，也不依赖宿主上已有的 `kubectl`。摘要为 2026-11-15 从镜像仓库读取，T001 拉取时核对。参照 `pnpm-workspace.yaml` 的供应链规则（发布满 3 天），只选发布 ≥ 3 天的标签。

| 工具 | 镜像与版本 | 摘要（索引） | 压缩大小 arm64 / amd64 | 用途 | 为什么需要 |
|---|---|---|---|---|---|
| k3s | `rancher/k3s:v1.36.6-k3s1`（2026-11-03；`stable` 通道为 1.37，取 N-1） | `sha256:88d3fac10eb4a429d3c5275f4868fe4b13620f6bbca5bdb5dca0627ac76ae2a0` | 82 / 90 MB | 本机单节点 Kubernetes；也是 arc42 7.6 单机版的目标发行版 | REQ-OPS-002 要求实际部署验证；内置 `kubectl` 与 NetworkPolicy 控制器 |
| Helm | `alpine/helm:4.3.1`（2026-10-15；4.3.2 发布不足 3 天） | `sha256:e3f8d5c462d75470fbb1fce79ad5c20063657096d1f98c0fcea869e2600e2e5e` | 36 / 38 MB | `lint`、`template`、`upgrade --install` | 路线图与 REQ-OPS-002 指定 Helm chart；values JSON Schema 校验由 Helm 自身执行 |
| kubeconform | `ghcr.io/yannh/kubeconform:v0.8.0`（scratch 版） | T001 记录（`-alpine` 版索引为 `sha256:6b90a5f2…`，不使用） | 约 10 MB（T001 实测） | 按 Kubernetes OpenAPI schema 离线校验渲染结果 | `helm lint` 不校验资源字段；不需要运行中的集群，可进入 `pnpm ci:local` 的早期阶段 |
| Docker-in-Docker | `docker:29.9.2-dind`（2026-10-22） | `sha256:9e79b879b177fbd72c34376a3dd3d91747da5db49e1f560f76aea59561471977` | 约 113 / 123 MB | R21 的 Linux 测量：在真实的 Linux Docker Engine 与 iptables 中验证 `DOCKER-USER` 规则 | 本机是 macOS + Docker Desktop，规格 015 已实测其网络栈与 Linux 不同 |
| GnuPG（只用于测试） | `alpine:3.22.<补丁>@sha256:<T001>`，构建一次性测试镜像 `guling-test-gpg:<版本>`，其中 `apk add --no-cache gnupg=<x.y.z-rN>` 锁定包版本（Alpine 3.22 仓库中的确切版本由 T001 填入） | T001 填入 | 约 4 MB + 6 MB | 生成一次性测试 PGP 公钥，验证 3/5 引导仪式 | OpenBao 的 `-pgp-keys` 只接受 OpenPGP 公钥；宿主没有 gpg |
| k3s 系统镜像 | coredns、local-path-provisioner、pause、local-path 辅助镜像，版本为 k3s v1.36.6 自带清单中的版本 | 逐个由 T001 填入 | 约 50 MB | 集群自带组件 | 见下文：按摘要拉取后以离线镜像目录交给 k3s，k3s 自己不联网拉取 |

k3s 的系统镜像也按摘要锁定（安全审查 M5）：

- `pnpm k3s:up` 以 `docker pull <仓库>@sha256:<摘要>` 拉取，按 k3s 清单期望的标签重新打标签，`docker save` 成一个 tar 放进 k3s 数据卷的离线镜像目录（`/var/lib/rancher/k3s/agent/images/`）。k3s 首次启动时从该目录导入，不再联网拉取。
- traefik、servicelb、metrics-server 关闭，不拉取。
- 清单中的镜像与 T001 记录不一致时（例如升级了 k3s），`k3s:up` 拒绝启动。

**摘要锁定是硬性前置（T001 的闸门）**：

- 本表与第 3 节 values 中的每一个第三方镜像引用（含 kubeconform、alpine、Keycloak 基础镜像、k3s 系统镜像、compose 中的 postgres / valkey / openbao / nginx / seaweedfs / keycloak）都必须在首次使用前由 T001 填入摘要。
- 测试 `tools/chart-check/test/pinning.test.ts`（`REQ-OPS-002 / NFR-SEC-006 每个第三方镜像引用都按摘要锁定`）扫描以下位置，任何没有 `@sha256:` 的第三方引用即失败：
  - `deploy/compose/*.yml`；
  - `deploy/k3s/docker-compose.yml`；
  - `deploy/docker/*.Dockerfile` 的 `FROM`；
  - `tools/k8s/src/tools.ts` 的工具镜像与 k3s 系统镜像清单；
  - chart 以 `values-k3s-local.yaml` 与 `ci/production-example.yaml` 渲染出的全部 `image:`，含 `runtime.versions[].image`、`connectors[].image`、初始化容器；
  - `netcheck` 的调试镜像。
  - 古灵自己构建的镜像（`guling-*`）在本地与 CI 中按标签引用，属于例外；在 `profile: production` 下同样必须带摘要。

**下载预算**：上表合计约 300–330 MB。kubeconform 的 schema 缓存在 `.tools/kubeconform-cache/`，只含用到的资源类型，小于 5 MB。

- 古灵镜像与第三方基础设施镜像（postgres、openbao、seaweedfs、keycloak、nginx）从本机 Docker 以 `docker save | ctr images import` 导入 k3s，不重复下载。导入后 k3s 内另占约 3.5 GB 磁盘，这是本地副本，不是下载。
- 自定义 Keycloak 镜像以本机已有、按摘要锁定的 `quay.io/keycloak/keycloak:26.4.7` 为基础构建。
- 总下载量远低于 5 GB 的上限。

**运行方式**（`tools/k8s/src/tools.ts` 统一封装，镜像引用只在这一处）：

```
helm:        docker run --rm -v <repo>/deploy/helm:/charts:ro [-v <kubeconfig>:/kube/config:ro --network container:<k3s 项目>-server-1 -e KUBECONFIG=/kube/config] alpine/helm@sha256:… <子命令>
kubeconform: helm template … | docker run --rm -i -v <repo>/.tools/kubeconform-cache:/cache ghcr.io/yannh/kubeconform@sha256:… -strict -summary -kubernetes-version 1.36.6 -cache /cache -
kubectl:     docker exec -i <k3s 项目>-server-1 kubectl …   （k3s 二进制内置）
```

- **kubeconfig**：从 k3s 容器读出，写到 `.tmp/k3s/kubeconfig`，权限 0600，`k3s:down` 时删除。它只用于本地测试集群，内含管理员客户端证书。
- **Helm 访问 API**：Helm 容器加入 k3s 容器的网络命名空间访问 `127.0.0.1:6443`，因此 API server 不必发布到宿主。

### 2. 本机 k3s：容器而不是虚拟机

决策见 ADR-0030。`deploy/k3s/docker-compose.yml`，项目名默认 `guling-k3s`。项目名可由 `K3S_PROJECT` 指定：`pnpm ci:local --with-k3s` 使用自己的 `guling-ci-k3s`，从不使用也从不删除 `guling-k3s`。下文的 `guling-k3s` 均指当前项目名。

- 服务 `server`：`rancher/k3s@sha256:…`；
  - `privileged: true`（k3s 在容器中运行的前提，与 k3d 相同）；
  - `tmpfs: [/run, /var/run]`；
  - 命令 `server --disable=traefik,servicelb,metrics-server --secrets-encryption --write-kubeconfig-mode=600 --node-name=guling-k3s --kube-apiserver-arg=service-node-port-range=30000-30100`；
  - 卷 `<项目>-data:/var/lib/rancher/k3s`（含离线镜像目录）；
  - 端口只发布 edge 的 NodePort：`127.0.0.1:${K3S_EDGE_PORT:-18443}:30443`。
- **命令**（`tools/k8s`）：
  - `pnpm k3s:up`：前置检查（见下）→ 准备按摘要锁定的系统镜像 tar → `compose up -d --wait` → 等节点 Ready → 导入镜像（逐个镜像名，`docker save <名称> | docker exec -i … ctr -n k8s.io images import -`）→ 创建命名空间 `guling`，标签 `pod-security.kubernetes.io/enforce|audit|warn=restricted`。
  - `pnpm k3s:down [--purge]`：`docker compose -p guling-k3s down`；`--purge` 另加 `-v`，只删除本项目的卷；删除 `.tmp/k3s/`。
- **前置检查**：
  - 项目 `guling`、`guling-ci` 或另一个 k3s 项目有运行中的容器 → 拒绝，并提示 `pnpm stack:down`。原因是共用 Docker Desktop 虚拟机的 8 GiB 内存；
  - Docker 可用内存 < 6 GiB → 拒绝。
- **被否决的方案**：
  - k3d：多一个二进制，它的增值（多节点、镜像仓库辅助）本步用不到；
  - 虚拟机（Lima、colima、multipass）：需要 Homebrew 等全局安装，虚拟机镜像 0.5–1 GB，启动慢；
  - kind：节点镜像较大，而且与单机版的目标发行版 k3s 不同。

### 3. Chart 结构

```
deploy/helm/guling/
  Chart.yaml                     apiVersion: v2；name: guling；version 与古灵版本一致；kubeVersion: ">=1.30.0-0"
  values.yaml                    默认 profile: production（不完整：缺主机名与 TLS 时 schema 失败，安全的默认）
  values.schema.json             JSON Schema draft-07
  values-k3s-local.yaml          本机 k3s：profile local、固定 IP、测试主机名 app.guling.test / sso.guling.test
  ci/production-example.yaml     生产示例（全部必填项、按摘要锁定的镜像），只用于 lint 与 kubeconform
  ci/invalid/*.yaml              负例：每个文件首行注释写明预期的错误
  files/openbao/*.hcl            OpenBao 配置与策略：构建时从 deploy/compose/openbao 复制（单一来源，chart-check 比对一致）
  templates/
    _helpers.tpl                 标签、镜像引用、restricted 安全上下文片段、固定 ClusterIP 校验
    networkpolicy-default-deny.yaml
    networkpolicies.yaml         每个组件一个策略，由流量矩阵渲染
    edge.yaml                    Deployment + Service（NodePort / LoadBalancer / ClusterIP）+ ConfigMap（nginx 模板）
    server.yaml  data-plane.yaml  model-gateway.yaml
    runtime.yaml                 每个 DSH 版本一个 StatefulSet（replicas 1）+ 固定 ClusterIP Service
    archiver-cronjob.yaml
    migrate-job.yaml             只在 migrate.run=true 时渲染（由部署工具驱动，不用 Helm hook）
    postgres.yaml  openbao.yaml  seaweedfs.yaml  keycloak.yaml  keycloak-db.yaml
    local-only.yaml              sim-model、connector-synthetic（profile local）
    connectors.yaml              values.connectors[] 渲染的真实连接器
    serviceaccounts.yaml         每个 OpenBao 客户端一个；openbao 的 auth-delegator ClusterRoleBinding
    configmaps.yaml              模型后端清单、内部 CA 公钥、渲染清单
```

**values 结构**（节选；完整定义以 `values.schema.json` 为准）：

```yaml
profile: production            # production | local
cluster:
  multiNode: false             # 4.12 之前：false，或 true 且 cniEncryption 不为 none（安全审查 M3）
  cniEncryption: none          # none | wireguard | ipsec（运维声明，部署工具核对 k3s 的 flannel 后端）
  swapEncrypted: false         # 节点启用了交换分区时必须为 true（运维声明），否则拒绝部署
rbac:
  deployers: []                # 允许创建工作负载的部署身份（用户或服务账号），见第 7 节的 RBAC 检查
phase: apps                    # infra | apps（部署工具驱动，见第 7 节）
global: { imageRegistry: "", pullPolicy: IfNotPresent }
images:                        # production 下每项必须为 <仓库>@sha256:<64 hex>
  server: …; dataPlane: …; modelGateway: …; edge: …; keycloak: …; postgres: …; openbao: …; seaweedfs: …
network:
  serviceCidr: 10.43.0.0/16    # 只用于校验固定 IP
  podCidr: 10.42.0.0/16        # pg_hba 与 OpenBao 令牌的来源网段
  apiServer: { cidr: 172.18.0.2/32, port: 6443 }   # OpenBao TokenReview 的出站目标
  clusterIPs: { edge: 10.43.0.100, server: 10.43.0.101, dataPlane: 10.43.0.102, modelGateway: 10.43.0.103,
                postgres: 10.43.0.120, openbao: 10.43.0.121, seaweedfs: 10.43.0.122, keycloak: 10.43.0.123,
                keycloakDb: 10.43.0.124, simModel: 10.43.0.130, connectorSynthetic: 10.43.0.131 }
hosts: { app: guling.example.cn, sso: sso.guling.example.cn }
edge: { service: { type: NodePort, nodePort: 30443 }, tlsSecretName: guling-edge-tls }
runtime:
  versions: [{ dshVersion: 0.2.2, clusterIP: 10.43.0.110, image: … }]
  stateDirSizeMiB: 1024        # 内存型 emptyDir（第 13 节）
  instanceRecycle: { drainAfterDays: 30, stopAfterDays: 60 }   # stopAfterDays ≤ 180
modelGateway:
  backendsFile: {…}            # 规格 022 的后端清单（不含密钥）
  egress: [{ cidr: 10.20.0.0/24, ports: [443], note: 院内推理集群 }]   # 不允许 /0
  dns: false
connectors: [{ name: his-readonly, image: …, port: 9101, clusterIP: 10.43.0.140, domain: in-domain, egress: [{cidr, ports}] }]
archive:
  storage: inCluster           # inCluster（SeaweedFS）| external（客户的对象锁存储）
  external: { endpoint: https://…, bucket: …, caConfigMap: … }   # 访问密钥对存于 OpenBao platform/archiver/s3-external，不进 values
  retentionDays: 186
  schedule: "17 * * * *"
sso:
  enabled: true
  providers: [{ tenantCode, realm, clientId, loginClaim }]   # 渲染 OIDC_PROVIDERS（发现走 Keycloak 固定 IP，HTTPS）
  keycloak: { egress: [] }     # 目录联邦（LDAP 636 等），默认无
crypto: { suite: intl }        # intl | sm（规格 021）
storage: { className: "", sizes: { postgres: 50Gi, openbao: 5Gi, baoaudit: 20Gi, seaweedfs: 100Gi, keycloakDb: 5Gi, workspaces: 20Gi } }
resources: { … 每个组件的 requests / limits … }
```

**schema 约束**（每条都有 `ci/invalid/` 负例）：

- 每个对象 `additionalProperties: false`。
- 副本数不出现在 values 中：模板写死 1，schema 不提供该字段，写了即失败。
- 不提供 `networkPolicy.enabled`，因此无法关闭。
- `modelGateway.egress[].cidr`、`connectors[].egress[].cidr`、`sso.keycloak.egress[].cidr`、`archive.external` 的出站地址（安全审查 M2）：
  - 满足 IPv4 CIDR 格式，前缀长度 ≥ 8（不得 `/0`）；
  - 不得落在 `127.0.0.0/8`、`169.254.0.0/16`（云元数据）之内（JSON Schema 的 `not` + `pattern`）；
  - 不得与 `network.podCidr`、`network.serviceCidr`、`network.apiServer.cidr` 重叠：JSON Schema 不能计算网段重叠，由模板辅助函数 `guling.cidrOverlap`（以 Sprig 的整数运算比较 IPv4 起止地址）检查，重叠即 `fail`。
- **不得出现类似密钥的字段**（安全审查 M4）：属性名匹配 `(?i)(password|passwd|secret|token|accesskey|privatekey|apikey|credential)` 的字段在 schema 中一律不存在；`tools/chart-check/test/schema-secrets.test.ts`（`REQ-OPS-004 values schema 中没有类似密钥的字段`）遍历 schema 断言这一点。允许的例外只有引用名：`edge.tlsSecretName`。
- `cluster.multiNode: true` 时 `cluster.cniEncryption` 不得为 `none`（`if/then`）；新 4.12 合入后放宽。
- `profile: production`（`if/then`）时：
  - `images.*`、`runtime.versions[].image`、`connectors[].image` 必须匹配 `@sha256:[0-9a-f]{64}$`；
  - `hosts.app`、`hosts.sso` 必须是主机名，且不得以 `.test` / `.local` / `.localhost` 结尾；
  - `edge.tlsSecretName` 必填；
  - 不得出现 `simModel`、`connectorSynthetic` 字段。
- `runtime.instanceRecycle.stopAfterDays` 为 1–180 的整数，`drainAfterDays` 为 1–179；"排空天数 < 停止天数"由模板 `fail` 检查（JSON Schema 不能比较两个字段）。
- `crypto.suite` 取值 `intl` / `sm`；`archive.storage` 取值 `inCluster` / `external`；`external` 时 `endpoint` 必须以 `https://` 开头。
- `archive.retentionDays` ≥ 186，与 `AUDIT_ARCHIVE_RETENTION_DAYS` 的下限一致。

**模板中写死的安全上下文**（`_helpers.tpl` 的 `guling.restricted`，每个容器包括初始化容器都使用）：

- `runAsNonRoot: true`，以及镜像对应的固定 `runAsUser` / `runAsGroup` / `fsGroup`（T001 核对）：postgres 999、openbao 100、seaweedfs 1000、keycloak 1000、edge 101、Node 应用与运行时按镜像内用户。
- `allowPrivilegeEscalation: false`；`capabilities: { drop: [ALL] }`；`readOnlyRootFilesystem: true`；`seccompProfile: { type: RuntimeDefault }`。
- 需要写的目录一律用 `emptyDir`（`/tmp` 为 `medium: Memory`）。
- Pod 级 `automountServiceAccountToken: false`。需要 OpenBao 登录的容器单独挂载投射令牌卷（第 6 节）。

compose 中 postgres、openbao、valkey、dev-ports、edge 需要补回的能力（`SETUID` 等）都是"以 root 启动后降权"所需。Kubernetes 中直接以目标用户启动，因此不需要任何能力。

### 4. 地址：固定 ClusterIP，不依赖集群 DNS

- **为什么不用 DNS**：
  - 规格 015 把 DNS 视为外带通道：外部域名解析失败是必需的。CoreDNS 会把外部查询转发到上游，放行 kube-dns 即放行该通道。
  - compose 与 ADR-0018 已经用固定地址，服务之间一律用固定地址。
- **做法**：
  - 每个 Service 设 `spec.clusterIP` 为 values 中的固定地址，取在 service CIDR 的**静态分配段**内。Kubernetes ≥ 1.26 把 CIDR 的低段留给静态分配，/16 的静态段为前 256 个地址；k3s 中 `.1` 是 API server，`.10` 是 kube-dns。
  - 固定地址经环境变量传给各服务：`DATA_PLANE_INTERNAL_URL`、`TOOL_BUS_URL`、`MODEL_GATEWAY_URL`、`RUNTIME_HOSTS`、`OPENBAO_ADDR`、`DATABASE_URL`、OIDC 发现地址、edge 的 `proxy_pass` 目标等。
  - 固定 IP 不在 `serviceCidr` 内时，模板以 `fail` 拒绝。
- **只有模型网关可能需要 DNS**：后端写成主机名时（规格 022 的域内地址钉住仍然适用），values `modelGateway.dns: true` 放行它到 kube-dns 的 53 端口。其他组件无论如何都没有 DNS。
- **监听地址**：一个 Pod 只有一个 IP，无法像 compose 那样"每个监听只绑定一个网络的地址"（ADR-0018）。
  - Kubernetes 中按端口与对端由 NetworkPolicy 隔离（ADR-0018 已预见）。
  - 服务绑定 Pod IP（经 downward API 的 `status.podIP` 注入 `HOST` / `MCP_HOST` 等）。健康检查用 `exec` 访问该地址，不依赖 kubelet 到 Pod 的网络。
- **`TRUSTED_PROXIES`**：
  - edge 的 Pod IP 不固定，因此 server 信任 `network.podCidr`。
  - 成立的前提是只有 edge 能连到 server 的 8080 端口。NetworkPolicy 管住其他 Pod；但节点上的进程与 `hostNetwork` Pod 的流量经 `cni0` 网关地址进入 Pod，源地址同样落在 Pod 网段内（安全审查低项）。
  - 因此 server 另设 `TRUSTED_PROXIES_EXCLUDE`：由部署工具填入每个节点的 `cni0` 网关地址（Pod 网段中各节点子网的 `.1`）与节点地址。来自这些地址的 `X-Forwarded-For` 一律不采信，来源记为对端地址本身。
  - `k8s:netcheck` 覆盖两条：其他 Pod 到 server:8080 一律失败；以 `kube-system` 中的 `hostNetwork` 探测 Pod 带伪造的 `X-Forwarded-For` 访问 server，要么连接被拒，要么 server 记录的来源是节点地址而不是伪造值（以登录限流与审计中的来源核对）。
  - 同一问题适用于 Keycloak：见第 12 节。

### 5. 流量矩阵与 NetworkPolicy

命名空间先有一条默认拒绝策略（`podSelector: {}`，`policyTypes: [Ingress, Egress]`，无规则）。然后每个组件一条策略，同时写入站与出站，严格按下表。表中端口为容器端口：策略在服务地址转换之后按 Pod 地址匹配，T001 核对。

| 来源 | 目标 | 端口 | 用途 | compose 对应 |
|---|---|---|---|---|
| 任意（集群外） | edge | 8443 | 用户 HTTPS（两个主机名，按 SNI 区分） | 发布端口 |
| edge | server | 8080 | `/api` | app |
| edge | keycloak | 8443 | IdP 独立源（`sso.enabled`） | sso |
| server | postgres | 5432 | `guling_app` | app |
| server | openbao | 8200 | 密钥、Transit | app |
| server | runtime-* | 7070 | 驱动实例 | kernel |
| server | data-plane | 8092 | 内部接口 | app |
| server | keycloak | 8443 | OIDC 后端通道 | sso |
| data-plane | server | 8081 | 内部接口 | app |
| data-plane | postgres / openbao | 5432 / 8200 | — | app |
| data-plane | connector-* | 各自端口 | 连接器调用 | connectors |
| data-plane | model-gateway | 8091 | 监督复核接口（规格 022） | app |
| runtime-* | data-plane | 8091 | MCP 工具总线 | kernel |
| runtime-* | model-gateway | 8090 | 模型请求 | kernel |
| model-gateway | postgres / openbao | 5432 / 8200 | — | app |
| model-gateway | sim-model | 18900 | 仅 `profile: local` | app |
| model-gateway | `modelGateway.egress[]` | 各自端口 | 后端（域内推理、云端） | egress |
| model-gateway | kube-dns | 53 UDP / TCP | 仅 `modelGateway.dns: true` | — |
| archiver | postgres / openbao | 5432 / 8200 | — | app |
| archiver | seaweedfs（或 `archive.external` 地址） | 8333 / 443 | S3 | archive |
| migrate | postgres | 5432 | 所有者迁移 | app |
| openbao | postgres | 5432 | 数据库引擎（`guling_bao`） | app |
| openbao | `network.apiServer` | 6443 | Kubernetes 认证的 TokenReview | —（新增） |
| seaweedfs、keycloak、keycloak-db 的初始化容器 | openbao | 8200 | 渲染证书与口令（第 6 节） | —（compose 由宿主渲染） |
| keycloak | keycloak-db | 5432 | Keycloak 数据库 | sso |
| keycloak | `sso.keycloak.egress[]` | 各自端口 | 目录联邦（默认无） | — |

除上表外一律拒绝。几点说明：

- 初始化容器与主容器共用 Pod 的网络策略，因此 seaweedfs、keycloak、keycloak-db 的主容器也能连到 OpenBao 8200。它们没有令牌：投射令牌只挂载给初始化容器，OpenBao 令牌只存在于初始化容器的内存型临时目录中，初始化容器退出后即消失。这一点登记为剩余风险。
- 运行时（kernel 分区）**不能**访问 OpenBao。运行时主机密钥因此作为第三个 Secret 例外（第 6 节），直到新 4.12 改为 mTLS。
- 规则以 `podSelector`（`app.kubernetes.io/component`）表达，不用 IP。集群外地址只出现在 `ipBlock` 中，而 `ipBlock` 只允许出现在表中带白名单的四行：网关后端、OpenBao → API server、外部对象存储、Keycloak 目录联邦。`tools/chart-check` 检查这一点。
- **与 compose 的交叉核对**（`tools/k8s/test/flows.test.ts`，单测）：
  - 以 `tools/stack/src/network-checks.ts` 的 `SERVICE_NETWORKS` 与各服务的监听地址推出 compose 中的可达关系；
  - 断言 Kubernetes 矩阵的每一行在 compose 中都可达，标"新增"的两行除外；
  - 反方向的差异（compose 可达而 Kubernetes 不放行）列为清单，由测试快照固定，变化须评审。

**网络探测 `pnpm k8s:netcheck`**（`tools/k8s/src/netcheck.ts`）：

- **探测容器不接触目标的进程与令牌**（安全审查 H1）：
  - 以 `kubectl debug <Pod> --image=<按摘要锁定的调试镜像> --profile=restricted` 附加临时容器；
  - **不带 `--target`**：不共享目标容器的进程命名空间，看不到它的 `/proc` 与环境变量；
  - 不挂载任何卷：投射令牌卷只挂载在登录容器中，临时容器拿不到；
  - 临时容器只共享 Pod 的网络命名空间，网络策略与目标 Pod 完全相同，这正是要测的。
  - 单测断言命令构造器从不产生 `--target`、`--share-processes` 或卷挂载（`NFR-SEC-002 网络探测容器不共享目标进程与令牌`）。
- **探测项**：
  - 矩阵内每条允许流量连接成功；
  - 每个 Pod 到其余每个组件端口逐对穷举，全部失败；
  - 外部 TCP 目标与外部域名解析全部失败（模型网关对白名单目标成功，作为对照）；
  - **集群内的敏感地址**（安全审查 M2）：`169.254.169.254:80`（云元数据）、每个节点的 `:10250`（kubelet）、`10.43.0.1:443`（API server 的服务地址）与节点的 `:6443`，对每个 Pod 都必须失败；唯一例外是 OpenBao 到 `network.apiServer`（TokenReview）；
  - 不带任何组件标签的探测 Pod 什么都连不上；
  - `X-Forwarded-For` 伪造（第 4 节）：`kube-system` 中的 `hostNetwork` 探测 Pod，只在本机 k3s 与预生产集群中运行。
- **生产集群**：附加临时容器需要 `pods/ephemeralcontainers` 权限，只有部署身份有（第 6 节的 RBAC 检查）。临时容器在 Pod 重建前保留在规格中，因此 `k8s:netcheck` 结束时滚动重启被探测的工作负载。

### 6. 密钥与 Pod 身份

**OpenBao Kubernetes 认证**（替换 AppRole，策略不变，ADR-0024 已预见）：

- **引导配置**：`secrets:bootstrap --target k8s` 执行：
  - `auth/kubernetes/config`：`kubernetes_host=https://<network.apiServer>`，使用 OpenBao 自身的服务账号令牌与集群 CA；
  - OpenBao 的服务账号经 chart 中的 ClusterRoleBinding 获得 `system:auth-delegator`。这是 chart 中唯一的集群级对象，`chart-check` 把它列为已知例外。
- **角色**：`server`、`data-plane`、`model-gateway`、`archiver`，以及渲染用的 `render-seaweedfs`、`render-keycloak`、`render-keycloak-db`：
  - `bound_service_account_names=<组件>`，`bound_service_account_namespaces=guling`，`audience=openbao`；
  - `token_policies` 与 compose 的 AppRole 相同；
  - `token_ttl=1h`、`token_max_ttl=24h`、`token_no_default_policy=true`；
  - `token_bound_cidrs=<network.podCidr>`：Pod 的 IP 不固定，只能绑定到网段，不能像 compose 那样绑定 /32。
- **投射令牌**：
  - 卷 `serviceAccountToken`，`audience: openbao`，`expirationSeconds: 600`，只挂载进需要登录的容器的 `/var/run/secrets/openbao/token`；
  - kubelet 自动轮换，客户端每次登录时重新读取文件。
- **客户端**：`packages/secrets` 增加登录方式 `OPENBAO_AUTH=kubernetes`，配合 `OPENBAO_K8S_ROLE`、`OPENBAO_K8S_TOKEN_FILE`。
  - 续期、宽限期与"失败即拒绝"的状态归类沿用规格 019 AC10。
  - 登录被拒（角色不符、受众不符、Pod 已删除）→ 拒绝启动。
  - `OPENBAO_AUTH` 未设置时为 `approle`，compose 行为不变。
- **创建 Pod 即可冒充服务（安全审查 H1）**：Kubernetes 认证只核对服务账号。能在 `guling` 命名空间创建 Pod（或任何会创建 Pod 的工作负载）、为服务账号申请令牌（`serviceaccounts/token`）或附加临时容器（`pods/ephemeralcontainers`）的主体，都能以某个服务的身份登录 OpenBao。两道控制：
  1. **安装与升级前的 RBAC 检查（失败即拒绝）**：`k8s:deploy` 第 1 步枚举命名空间与集群范围的全部 RoleBinding / ClusterRoleBinding 的主体，对每个主体以 `kubectl auth can-i --as=<主体>`（组以 `--as-group`）检查下列动作：
     - `create` pods、deployments、statefulsets、daemonsets、replicasets、replicationcontrollers、jobs、cronjobs；
     - `create` serviceaccounts/token；
     - `update` / `patch` pods/ephemeralcontainers；
     - `patch` / `update` 上述工作负载与 `serviceaccounts`（改模板或改绑定的服务账号同样能冒充）。
     
     允许的主体只有：
     - 组 `system:masters` 与绑定了 `cluster-admin` 的主体；
     - Kubernetes 内置控制器（`system:kube-controller-manager`，以及 `kube-system` 命名空间中名称以 `-controller` 结尾的服务账号）；
     - values `rbac.deployers` 中列出的部署身份。
     
     出现任何其他主体即拒绝安装或升级，并列出该主体与动作。检查逻辑在 `tools/k8s/src/rbac-check.ts`，单测以夹具覆盖允许、拒绝与组展开（`NFR-SEC-002 只有部署身份能在 guling 命名空间创建工作负载`）。
  2. **登录与工作负载核对（告警）**：
     - 投射令牌带绑定的 Pod 声明（`kubernetes.io.pod.name`、`kubernetes.io.pod.uid`）。首选：OpenBao 2.4.4 的 Kubernetes 认证在别名元数据中带出 Pod 名与 UID（T001 核对）。若不支持，改用 OpenBao 的 JWT 认证：以集群服务账号签发者的公钥离线校验，`bound_claims` 限定 `kubernetes.io.namespace`、`kubernetes.io.serviceaccount.name` 与 Pod 名前缀（如 `guling-server-*`），`claim_mappings` 把 Pod 名与 UID 写进别名元数据。代价是删除 Pod 后令牌在其剩余有效期（≤ 600 秒）内仍可登录。二者择一的结论写回本节；若采用 JWT 退路，该 600 秒窗口记入风险登记（R42–R45 之后的下一个编号）（安全复审低 3）。
     - CronJob `openbao-login-check`（每 5 分钟）：
       - 以只读方式挂载 OpenBao 审计卷，读取新增的 `auth/kubernetes/login`（或 `auth/jwt/login`）响应中的元数据；
       - 以只读服务账号（只有本命名空间 pods 的 `get` / `list`）列出当前 Pod 及其所属工作负载；
       - Pod 名或 UID 不属于该角色预期的工作负载（server 的 Deployment、archiver 的 CronJob 派生的 Job 等）→ 记 `openbao.login-unexpected-pod` 告警（`level: alert`，只含角色、Pod 名、UID 与时间）。
       - 入口为 `apps/server/src/openbao-login-check-main.ts`，使用 server 镜像。
       - 单测以审计日志夹具覆盖：预期 Pod、未知 Pod、UID 不符、审计日志轮转（`NFR-SEC-002 以非预期 Pod 登录 OpenBao 产生告警`）。
     - `k8s:smoke` 以一个带 server 服务账号、不属于任何工作负载的裸 Pod 登录一次，断言 5 分钟内出现该告警，然后删除该 Pod。为此 smoke 以部署身份临时执行，并在报告中注明。

**初始化容器渲染**（SeaweedFS 与 Keycloak 不是 OpenBao 客户端）：

- 使用 server 镜像，新入口 `apps/server/src/render-secrets-main.ts`。复用 `packages/secrets` 客户端（TLS CA、Kubernetes 认证、失败即退出），不新增镜像，也不依赖 shell 解析 JSON。
- 渲染清单来自 ConfigMap，只是声明，不含任何值。条目有两种：
  - `{ kv: "platform/keycloak/db", field: "password", file: "/render/db-password", mode: "0400" }`；
  - `{ pki: "pki-internal/issue/keycloak", commonName, ipSans, certFile, keyFile }`。
- 输出到 `emptyDir`（`medium: Memory`），主容器以只读方式挂载。OpenBao 令牌写在初始化容器自己的内存型临时目录中，退出前删除。
- **新增策略**：
  - `guling-render-seaweedfs`：读 `platform/data/seaweedfs/jwt`；`pki-seaweed/issue/seaweedfs`、`pki-seaweed/issue/seaweedfs-s3`；
  - `guling-render-keycloak`：读 `platform/data/keycloak/db`；`pki-internal/issue/keycloak`；
  - `guling-render-keycloak-db`：读 `platform/data/keycloak/db`。
  - 三者都带规格 019 的服务策略显式拒绝。
- **证书续期**：证书 90 天。`pnpm secrets:renew <组件> --target k8s` 在剩余不足 30 天时重启对应 Pod，与 compose 的 `secrets:renew seaweedfs` 一致；运维文档写明每月执行。

**Kubernetes Secret 的四个有记录的例外**（除此之外集群中没有古灵的 Secret，`k8s:smoke` 检查）：

1. **`guling-edge-tls`**（`kubernetes.io/tls`）：edge 对外主机名的证书与私钥。
   - 由运维或客户的证书工具创建。
   - 理由：让面向互联网的 edge 不接触 OpenBao，edge 的出站因此只有 server 与 Keycloak（R21）；客户的证书工具普遍以这种 Secret 交付。
   - 本机 k3s 由部署工具以测试 CA 生成。
2. **`guling-db-owner`**：数据库所有者口令。
   - 只在安装与迁移窗口内存在：部署工具从标准输入读入并创建（生产由保管人输入，本机自动生成），postgres 首次初始化（`POSTGRES_PASSWORD_FILE`）与 migrate Job 使用，窗口结束即删除。
   - postgres 引用它的卷为 `optional: true`：数据目录已初始化后不再需要。
   - 理由：规格 019 要求所有者凭据离线保管，只在迁移窗口取出。
3. **`guling-runtime-host`**：server ↔ runtime-host 的共享密钥。
   - 部署工具以运维令牌从 OpenBao `platform/server/runtime-host` 读出，经管道创建；只挂载给运行时。
   - 理由：kernel 分区不得访问 OpenBao（运行时只挂载 Secret，不经初始化容器取值）。新 4.12 以 mTLS 取代它。
4. **`sh.helm.release.v1.guling.v<N>`**（安全审查 M4）：Helm 保存的发布记录，内含渲染后的清单与 values。
   - values 中没有任何密钥字段（第 3 节 schema 约束），因此发布记录里也没有密钥。
   - `k8s:smoke` 解码每个版本的发布记录，以规格 019 AC11 的扫描集合（全部 KV 值、口令、令牌、`secret_id`）扫描，出现 0 次（`NFR-SEC-002 Helm 发布记录中没有任何密钥`）。

**静态加密要求**：k3s 以 `--secrets-encryption` 启动；客户集群要求为 Secret 配置静态加密（运维文档的安装前检查项）。

**`pg_hba`（Kubernetes）**：

- 由 values 渲染：四个服务角色、`guling_owner` 与 `guling_bao` 只允许来自 `network.podCidr` 的 `scram-sha-256`；`local` 只允许所有者经套接字连接（与 compose 相同）；其余一律 `reject`。
- 失去的东西：compose 中按角色绑定固定来源地址（规格 019 AC8）在 Pod 地址动态的集群中做不到。
- 替代控制：NetworkPolicy 只允许表中 6 类 Pod 访问 5432。被盗的服务口令只能从这些 Pod 使用；而攻击者要拿到某服务的口令，本就需要先攻破该服务。
- 剩余风险更新到 R41。新 4.12 的数据库客户端证书（CN = 角色名，`clientcert=verify-full`）会恢复按角色的绑定。

**生产引导 `pnpm secrets:bootstrap`**（`tools/stack/src/bootstrap-cli.ts`；规格 019 推迟项）：

- **传输**：
  - 抽象为"在 OpenBao 容器内执行 `bao`"的执行器：compose 用 `docker compose exec -T openbao`，Kubernetes 用 `kubectl exec -i -n guling openbao-0`。两者都连容器内的 `127.0.0.1:8201` 监听（规格 019 AC1）。
  - 这与规格 019 设计中"经外部 TLS 监听运行"的设想不同，本规格修订：
    1. 复用本地引导已经实现并测试过的执行路径（标准输入传值、容器内 tmpfs 令牌文件）；
    2. Kubernetes 中 8200 只对 OpenBao 客户端 Pod 开放，运维主机不经端口转发就无法访问，而 `exec` 走 API server 的已认证通道；
    3. 运维令牌只经标准输入进入容器。
  - 规格 019 设计将在本规格批准时加一条修订记录指向这里（"需要同步的文档"）。
- **令牌只经标准输入**（安全审查 M1）：根令牌与运维令牌一律从工具的标准输入读入，从不读取宿主文件，也不接受 `--token-file` 参数；读入后经标准输入写进容器内 tmpfs 文件，用完即删。
- **初始化**：`bao operator init -key-shares=5 -key-threshold=3 -pgp-keys=<5 个文件，经标准输入以 base64 传入> -root-token-pgp-key=<文件>`。输出（加密的份额与根令牌）写到运维指定的目录，0600。工具不解密任何份额。
- **解封**：`pnpm secrets:unseal --target …` 由每位保管人分别执行，从标准输入读入自己的份额，经标准输入交给 `bao operator unseal -`。
- **配置**：
  - 根令牌持有人解密根令牌后，经标准输入交给工具；
  - 执行与本地引导相同的步骤（规格 019 设计第 7–15 步，Kubernetes 另加认证角色），差别：
    - 随机类平台密钥（句柄主密钥、OIDC 主体与状态密钥、SeaweedFS JWT、Keycloak 数据库口令、运行时主机密钥）在容器内以 `bao write -field=random_bytes sys/tools/random/32 format=hex | bao kv put <路径> <字段>=-` 生成并写入，值不离开 OpenBao 容器；
    - 服务令牌的 Ed25519 密钥对在一次性容器中生成：server 镜像，`--network none`、只读、`--rm`，以 `node -e` 生成，输出经管道直接进入 `bao kv put … privatePem=-`。公钥另行输出给工具，用于写 `peer-public-keys`。私钥只在两个容器之间的管道中流过运维主机的内存，不写文件；
    - 所有者口令：生产由保管人输入（第 2 个 Secret 例外的来源）；
    - 不读取、不生成任何宿主上的 `.env` 或 `.generated` 托管副本（这些只属于本地）。
- **收尾**：
  - `bao token revoke -self`（根令牌）；
  - 写安装记录 `deploy-records/<时间>.json`（位置由运维指定），只含访问器、公钥指纹、证书指纹与 PGP 公钥指纹；
  - 打印所有者口令与快照的离线保管清单。
- **幂等**：已初始化即跳过初始化；已有 KV 值、Transit 密钥、角色一律不覆盖（与本地相同）。
- **运维令牌的签发（`pnpm secrets:ops-token`，安全审查 M1）**：引导之后不存在根令牌。需要运维令牌的操作（证书续期 `secrets:renew <组件>`、第 7 节第 9 步创建运行时主机 Secret、`secrets:rotate`（含轮换签发身份）、策略变更等；单机生产的日常 `secret_id` 投递不在其列，见第 9 节）一律按下列仪式取得令牌：
  1. 根令牌持有人以 `bao operator generate-root -init -pgp-key=<其公钥>` 开始；
  2. 至少 3 位解封份额保管人各自经标准输入提交份额；
  3. 持有人解密得到临时根令牌，经标准输入交给工具；
  4. 工具立即以它签发运维令牌：`bao token create -orphan -policy=guling-ops -ttl=15m -explicit-max-ttl=15m -use-limit=<该操作所需次数>`；
  5. 吊销临时根令牌（`revoke -self`），再执行运维操作；运维令牌到期即失效。
  - 每次仪式写入记录（时间、发起人、参与保管人数量、运维令牌访问器、用途），并记 `secrets.ceremony` 日志；OpenBao 审计设备另有 `generate-root` 与令牌签发的记录。
  - 单测：命令序列、吊销在运维操作之前、令牌从不出现在参数与环境变量中（`REQ-OPS-004 运维令牌只经仪式签发且根令牌立即吊销`）。
- **测试**：
  - `tools/stack/test/bootstrap.test.ts`（`REQ-OPS-004 生产引导 3/5 仪式、平台密钥在 OpenBao 内生成、秘密值不进参数`）：假执行器断言命令序列、份额与阈值、PGP 参数、任何秘密值都不出现在参数中，且工具不读取任何令牌文件；
  - k3s 中完整执行一次 3/5 仪式：测试 PGP 密钥由 GnuPG 容器生成，私钥只在 `.tmp/` 的测试目录中，用后删除；
  - 规格 019 的 `cmdline-leak` 并发采样扩展到本命令。

### 7. 部署顺序（`pnpm k8s:deploy`）

与 `pnpm stack:up` 相同的"任一步失败即停止、应用最后启动"：

1. 前置检查（任一不满足即拒绝，失败即拒绝）：
   - 命名空间存在并带 `restricted` 标签；
   - `guling-edge-tls` 存在且 SAN 覆盖两个主机名；
   - 固定 ClusterIP 未被占用（`kubectl get svc -A`）；
   - **RBAC**：第 6 节的 `can-i` 检查（安全审查 H1）；
   - **节点数**（安全审查 M3）：新 4.12 合入之前，`kubectl get nodes` 必须恰为 1 个节点；`cluster.multiNode: true` 时改为要求 `cluster.cniEncryption` 不为 `none`，且在 k3s 上核对节点注解中的 flannel 后端为 `wireguard-native`（其他发行版以运维声明为准，写入安装记录）。
   - **交换分区**（安全审查低项）：以每个节点的 `/api/v1/nodes/<节点>/proxy/stats/summary` 读取交换容量；容量大于 0 且 `cluster.swapEncrypted` 不为 true 即拒绝。DSH 状态目录在内存中（第 13 节），交换会把它写到磁盘。
2. 创建所有者 Secret（窗口开始）。
3. `helm upgrade --install guling --set phase=infra`：
   - 渲染 postgres、openbao（引导配置）、seaweedfs（不含证书时只渲染 PVC）、keycloak-db；
   - 渲染全部 NetworkPolicy：策略在任何工作负载之前生效。
4. **NetworkPolicy 生效探测**：
   - 起一个不带组件标签的探测 Pod，连接 postgres:5432 必须失败；
   - 连上即停止部署：集群不执行 NetworkPolicy 时，一切网络论证都不成立。
5. `secrets:bootstrap --target k8s` 第一段：初始化、解封、PKI、OpenBao TLS 证书，然后切换到正式配置并重启、再次解封。
6. `helm upgrade --set phase=infra,migrate.run=true,migrate.id=<时间戳>` → 等待 migrate Job 完成。
7. `secrets:bootstrap` 第二段：`guling_bao` 口令、数据库引擎、KV、Transit、策略、Kubernetes 认证角色、SeaweedFS 与 Keycloak 的渲染策略。
8. 删除所有者 Secret（窗口结束）。
9. 创建运行时主机 Secret（第 6 节例外 3）：以第 6 节仪式签发的运维令牌读取（安全审查 M1）。
10. `helm upgrade --set phase=apps`：全部组件。
11. 等全部就绪，打印审计签名公钥指纹（与 compose 相同）。

**升级**（已有部署）：第 1、2、6、8、10 步。第 1 步的全部前置检查在每次升级时重新执行；第 2 步由所有者凭据保管人输入口令。

### 8. 存储与有状态组件

| 组件 | 形态 | 持久化 | 备注 |
|---|---|---|---|
| postgres | StatefulSet，1 副本 | PVC `pgdata` | `pg_hba` 由 ConfigMap 提供（第 6 节）；主从与时间点恢复见 8.3 |
| openbao | StatefulSet，1 副本 | PVC `baodata`（raft、TLS 证书）、`baoaudit` | 监听 `0.0.0.0:8200`（TLS，证书 SAN 为固定 ClusterIP）与 `127.0.0.1:8201`；`cluster_addr` 由 `POD_IP` 注入；生产人工解封 |
| seaweedfs | StatefulSet，1 副本 | PVC `seaweed-archive` | 启动参数与 compose 相同；S3 改为 TLS（证书来自 `pki-seaweed`，archiver 以内部 CA 校验）；`archive.storage: external` 时不渲染 |
| keycloak-db | StatefulSet，1 副本 | PVC | 复用 pgvector 镜像；只与 keycloak 互通 |
| workspaces | PVC（RWO） | 是 | server 读写、运行时只读；运行时以 `requiredDuringScheduling` 的 Pod 亲和与 server 调度到同一节点（多节点集群也成立；RWX 存储不作为前提） |
| 运行时实例目录 | `emptyDir`，`medium: Memory` | 否 | 第 13 节 |

archiver 为 CronJob：

- `schedule: "17 * * * *"`，`concurrencyPolicy: Forbid`，`startingDeadlineSeconds: 600`，`activeDeadlineSeconds: 3000`，`backoffLimit: 0`；
- 命令 `node src/archiver-main.ts --once`；
- compose 中的心跳健康检查在这里由 Job 的成功与失败代替。失败告警属于 4.7；归档滞后告警（`AUDIT_ARCHIVE_MAX_LAG_DAYS`）照旧。

### 9. 单机生产 compose 覆盖文件

**基础文件的改动**（本地行为不变）：

- dev-ports、valkey、sim-model、connector-synthetic 加 `profiles: [dev]`。`tools/stack` 的本地模式始终启用 `dev`，所以本地照旧启动它们。
- `runtime-dsh` 的实例目录由命名卷改为 tmpfs（第 13 节）。
- 镜像标签改为 `${GULING_IMAGE_TAG:-dev}`，供 CI 使用独立标签（第 15 节）。
- edge 改为以非 root 运行，监听 8080（HTTP）。TLS 模式为 8443，按 SNI 区分两个主机名，由 `EDGE_TLS=1` 与主机名环境变量经 nginx 官方镜像的模板机制渲染。本地 `127.0.0.1:${EDGE_PORT}` 改为映射到 8080。

**`deploy/compose/docker-compose.prod.yml`**（需要 Docker Engine ≥ 27、Compose ≥ 2.24，以支持 `!reset` / `!override`；`stack:up --prod` 先检查版本）：

- **网络 `edge`**：

  ```yaml
  driver_opts:
    com.docker.network.bridge.name: gl-edge
    com.docker.network.bridge.enable_ip_masquerade: "false"
  enable_ipv6: false
  ```

- **edge**：
  - 端口 `${EDGE_BIND:-0.0.0.0}:443:8443`；
  - 挂载运维提供的 TLS 证书目录（宿主文件，R40）；
  - `EDGE_TLS=1`、`EDGE_APP_HOST`、`EDGE_SSO_HOST`；
  - 去掉 8081 的发布：IdP 改为同端口的第二个主机名。
- **server**：
  - `COOKIE_SECURE: "true"`、`NODE_ENV: production`；
  - `GULING_ALLOW_INSECURE_COOKIE: !reset`、`GULING_ALLOW_INSECURE_OIDC: !reset`；
  - `OIDC_PROVIDERS` 来自运维配置 `prod.env`；
  - `OIDC_CA_FILE`：内部 CA，只用于 OIDC 客户端的连接。
- **model-gateway**：
  - `GULING_ALLOW_SIM_MODEL: !reset`；
  - `depends_on: !override`，不再依赖 sim-model；
  - `MODEL_BACKENDS_FILE` 指向运维的后端清单。
- **data-plane**：`CONNECTORS` 来自运维配置。
- **archiver**：
  - `NODE_ENV: production`；
  - `GULING_ALLOW_PLAINTEXT_ARCHIVE: !reset`、`GULING_ALLOW_INSECURE_S3: !reset`；
  - `ARCHIVE_S3_ENDPOINT=https://172.30.50.10:8333`、`ARCHIVE_S3_CA_FILE`。
- **seaweedfs**：S3 TLS 证书（由 `pki-seaweed` 签发，`stack:up --prod` 渲染为宿主文件，同 `security.toml`）。
- **postgres**：挂载 `postgres/pg_hba.prod.conf`。它与本地文件只差两行：dev-ports 的 `guling_owner` 与 `guling_app`。
- **migrate**：命令改为只迁移（`--migrate-only`）。首个租户与平台管理员由运维以 `pnpm ops:bootstrap-tenant` 创建，口令经标准输入输入；不创建演示租户与 SSO 演示成员。
- **keycloak**（profile `sso`）：
  - 镜像 `guling-keycloak`，`start --optimized`；
  - 证书与数据库口令由 `stack:up --prod` 从 OpenBao 渲染为宿主文件；
  - 去掉演示 realm 的挂载。
- **keycloak-db**（profile `sso`）：sso 网络固定地址 172.30.40.20，卷 `keycloak-db`。
- **AppRole `secret_id` 的投递（安全审查 H2；规格 019 安全审查 I3 的 4.6 生产项；协调者决定 2026-11-15）**：本地的 `secret_id_ttl: 0` 与不限使用次数不进入生产。生产中由一个窄权限的签发身份按日投递，重启与日常更新都不需要仪式：
  - **服务角色参数**：`secret_id_ttl=48h`、`secret_id_num_uses=40`；`secret_id_bound_cidrs` 与 `token_bound_cidrs` 仍为该服务的固定地址 /32；令牌 TTL 与续期沿用规格 019（1 小时、最长 24 小时，到期前以 `secret_id` 重新登录）。每 12 小时投递一次、有效 48 小时：一次定时器失败或 OpenBao 短暂封存不会导致停机，40 次覆盖两个投递周期内的重新登录与容器重启（安全复审低 1）。
  - **签发身份 `guling-issuer`**（AppRole，由 `secrets:bootstrap --target compose` 创建）：
    - 运行形态：一次性 compose 服务 `secret-issuer`（profile `issuer`，server 镜像，入口 `apps/server/src/secret-issuer-main.ts`），只接 app 网络，固定地址 172.30.10.17。宿主到 OpenBao 的唯一路径就是这个容器，因此"绑定宿主地址"在 compose 中即绑定该地址：`secret_id_bound_cidrs` 与 `token_bound_cidrs` 为 172.30.10.17/32。
    - 令牌：`token_no_default_policy=true`、`token_ttl=5m`、`token_max_ttl=15m`、`token_num_uses=<服务数 + 2>`。
    - 自身的 `secret_id`：宿主上唯一的长期凭据，`/etc/guling/issuer/secret_id`，属主 root、0400，目录 0700；`secret-issuer` 以 root 运行（`cap_drop: [ALL]`，只补回写入各服务目录所需的 `CHOWN`、`DAC_OVERRIDE`），只读挂载该文件。轮换：`secrets:rotate approle-issuer`（运维令牌）。
    - 策略 `guling-issuer`（`deploy/compose/openbao/policies/issuer.hcl`），**只有**：
      ```hcl
      # One block per service role; nothing else.
      path "auth/approle/role/guling-server/secret-id" {
        capabilities      = ["update"]   # T001 confirms the capability OpenBao 2.4.4 needs for generation (create / update)
        min_wrapping_ttl  = "1m"
        max_wrapping_ttl  = "1h"
        allowed_parameters = { "metadata" = [] }
        denied_parameters  = { "cidr_list" = [], "token_bound_cidrs" = [], "ttl" = [], "num_uses" = [] }
      }
      # … guling-data-plane, guling-model-gateway, guling-archiver 同上
      ```
      加上规格 019 服务策略的全部显式拒绝。它不能读 KV、不能签发令牌（`auth/token/create*` 拒绝）、不能读写其他角色（含自身角色与 `role-id`）、不能列出或销毁 `secret_id`。必须带响应包装：未带包装的请求被策略拒绝。
  - **投递**：`secret-issuer` 为每个服务签发 `secret_id`，以响应包装（`wrap_ttl=1h`）取得包装令牌，写入宿主 tmpfs `/run/guling/approle/<服务>/wrapped`（`/run` 为内存文件系统，重启即清空），属主为该服务的容器用户，0400。它从不解包，看不到 `secret_id` 本身。每次运行追加一行到 `/run/guling/issuer-runs.log`（时间、触发方式、各服务的包装访问器）。
  - **服务端（`packages/secrets`）**：
    - 宿主目录 `/run/guling/approle/<服务>/` 以读写绑定挂载进容器（不是 compose `secrets`），因此内容只在内存中。
    - 启动时：有未消费的 `wrapped` → 在容器内解包（`sys/wrapping/unwrap`），把 `secret_id` 写入同目录的 `secret_id`（0400，仍在宿主 tmpfs），删除 `wrapped`；否则使用已有的 `secret_id`。两者都没有或已失效 → 拒绝启动（失败即拒绝）。
    - 运行中每 30 秒检查一次新的 `wrapped`，按同样方式替换，使 `secret_id` 始终是最新一次投递的。
    - 解包失败（已被他人解包或已过期）→ 记 `secrets.unwrap-failed` 告警（可能是投递路径被拦截）；若已有未过期的 `secret_id` 则继续使用，否则拒绝启动。
  - **重启**：容器在 `secret_id` 的有效期与次数内重启，直接复用宿主 tmpfs 中的 `secret_id`，无需任何人工操作；compose 重启策略保持 `unless-stopped`。宿主重启后 tmpfs 清空，而 OpenBao 本就需要人工解封；解封后 `stack:up --prod` 先运行一次 `secret-issuer` 再启动服务。
  - **按日更新**：宿主 systemd 定时器 `guling-approle-renew.timer`（每天 03:17 与 15:17，`Persistent=true`）运行 `pnpm secrets:renew approle --prod`，即 `docker compose run --rm secret-issuer`。服务因停机超过 48 小时而 `secret_id` 过期时，运维执行同一命令后再启动，不需要仪式。证书续期（`secrets:renew <组件>`）与策略变更仍用运维令牌（第 6 节）。
  - **签发身份的审计告警**：OpenBao 审计设备记录每一次 `guling-issuer` 登录与签发。宿主定时器 `guling-issuer-audit.timer`（每 15 分钟）运行一次性服务 `openbao-audit-check`（与第 6 节的登录核对共用入口 `openbao-login-check-main.ts`，`--mode compose`，只读挂载审计卷与 `issuer-runs.log`）：
    - 签发时间不在固定计划窗口（03:17 与 15:17 各 ±10 分钟）内 → `openbao.issuer-unexpected-use`——以固定计划为准，不以宿主上可被伪造、重启即清空的 `issuer-runs.log` 为准；运维手工执行 `secrets:renew approle --prod` 或 `stack:up --prod` 同样触发该告警（预期内，由运维确认）。告警须送到宿主之外（4.7 可观测接入前，至少写入 OpenBao 审计之外的另一处只追加目标；4.7 交付后改为外发）（安全复审低 2）；
    - 来源地址不是 172.30.10.17（包括被拒的登录尝试）→ 同一告警；
    - 告警为 `level: alert`，只含时间、来源地址、目标角色与访问器。
  - **剩余风险 R45**：宿主 root 被攻破 ⇒ 读到签发身份的 `secret_id` ⇒ 可以为服务签发新的 `secret_id`。但这些 `secret_id` 只能从服务容器的固定地址使用，攻击者还必须能以这些地址运行进程——这等同于宿主已被攻破（R24、R40 同类）。签发身份本身读不到任何密钥，也不能扩大地址绑定。
  - `role_id` 文件不是秘密，仍以宿主文件挂载。
  - **测试**：
    - `packages/secrets/test/openbao-policies.isolation.test.ts`（真实 OpenBao）：`REQ-OPS-004 签发身份只能为服务角色签发带包装的 secret_id`——能签发带包装的服务 `secret_id`；不带包装被拒；读 KV、创建令牌、读写其他角色或自身角色、`role-id`、销毁 `secret_id`、传入 `cidr_list` / `ttl` / `num_uses` 均被拒；从 172.30.10.17 以外的地址登录被拒。
    - `tools/stack/test/approle-delivery.test.ts`：`REQ-OPS-004 生产 AppRole secret_id 48 小时、40 次、经响应包装投递到宿主 tmpfs`——角色参数、包装、文件路径、权限与属主、签发方从不解包、运行日志。
    - `packages/secrets/test/approle-unwrap.test.ts`（假 OpenBao，可注入时钟）：`NFR-SEC-003 secret_id 的解包、重启复用与过期拒绝`——启动时解包并落到 tmpfs 文件、重启复用已有 `secret_id`、运行中替换为新投递、48 小时后或次数用尽即拒绝启动、包装已被消费时告警。
    - `apps/server/test/openbao-login-check.test.ts`：`NFR-SEC-002 签发身份在定时窗口外或从非预期地址使用时告警`（审计日志与运行日志夹具）。
    - `stack:smoke --prod`：每个服务的 `secret_id` 访问器显示 TTL 48 小时、次数 40；重启一个服务后它不经人工操作恢复；宿主上 `/run/guling` 与 `/etc/guling/issuer` 之外没有 AppRole 凭据文件。
- **compose `secrets` 文件的属主与容器用户一致**（规格 019 安全审查 I1）：Linux 主机上，基于文件的 compose `secrets` 以绑定挂载呈现宿主文件的 uid 与权限（Docker Desktop 会改写为容器用户，因此本地看不出问题）。
  - 生产覆盖文件为每个读取 secret 的服务写明数字 `user:`（server、data-plane、model-gateway、archiver、runtime-dsh、keycloak、keycloak-db、postgres）。
  - `stack:up --prod` 与 `secrets:bootstrap --target compose` 按"服务 → 容器 uid"表 `chown` 每个 secret 文件，权限 0400。同一文件被 uid 不同的两个服务使用时拒绝（例如 OpenBao CA 为每个服务各写一份）。
  - T001 核对 compose 对文件型 `secrets` 长语法中的 `uid` / `mode` 是否生效。生效则同时写明，作为第二道保证。
  - **测试**：
    - `tools/stack/test/prod-override.test.ts`（`REQ-OPS-004 生产 compose 每个 secret 的属主等于其使用者的容器用户`）：每个挂载 secret 的服务都有数字 `user:`；`chown` 表覆盖全部挂载；
    - R21 的 Docker-in-Docker 环境（真实 Linux 绑定挂载语义，第 10 节）增加一步：以生产覆盖文件启动 server 一次（不连数据库，只到读取 secret 文件为止），断言能读自己的文件；以另一个 uid 的容器挂载同一文件读取失败。

**`tools/stack` 的生产模式**（`--prod`）：

- compose 参数加 `-f docker-compose.prod.yml --env-file deploy/compose/prod.env`；
- 不生成任何本地密钥；要求已执行 `secrets:bootstrap`，否则拒绝；
- 启动服务前运行一次 `secret-issuer` 投递 `secret_id`（使用签发身份，不需要运维令牌）；
- **交换分区检查**（安全审查低项）：读取 `/proc/swaps`；有启用的交换且不是 dm-crypt 设备（`dmsetup table` 的类型为 `crypt`）即拒绝启动；
- 不启用 profile `dev`。

**静态测试**（`tools/stack/test/prod-override.test.ts`）：以 `docker compose config --format json` 的输出为输入。CI 中执行；单测使用提交的夹具，不依赖 Docker。逐项断言规格 AC7 的清单。

### 10. R21：Linux 主机上封闭 edge 出站

**为什么不只关 masquerade**：关闭 masquerade 只是让出站包保留容器源地址。包能否得到回应取决于上游路由器：很多网关会对任意源地址做 NAT，或按路由回程。所以它不是控制手段。规格 015 已实测，Docker Desktop 上关闭 masquerade 拦不住出站。可靠的控制点是本机的转发链。

**规则**（`deploy/compose/prod/egress-lock.sh`，以 root 运行，幂等）：

```sh
for t in iptables ip6tables; do
  $t -N DOCKER-USER 2>/dev/null || true
  # Forwarded traffic: edge must not open new connections to anything outside its own bridge.
  $t -C DOCKER-USER -i gl-edge ! -o gl-edge -m conntrack --ctstate NEW -j DROP 2>/dev/null \
    || $t -I DOCKER-USER 1 -i gl-edge ! -o gl-edge -m conntrack --ctstate NEW -j DROP
  # Traffic to the host itself (bridge gateway address, host DNS, sshd …): not forwarded, so DOCKER-USER never sees it.
  $t -C INPUT -i gl-edge -m conntrack --ctstate NEW -j DROP 2>/dev/null \
    || $t -I INPUT 1 -i gl-edge -m conntrack --ctstate NEW -j DROP
done
```

- **`INPUT` 规则**（安全审查 H3）：从 edge 发往宿主本机地址（含 `gl-edge` 网桥的网关地址）的包走 `INPUT`，不经 `FORWARD` / `DOCKER-USER`。宿主上监听 0.0.0.0 的服务（DNS 解析器、sshd、Docker API 等）因此不可从 edge 访问。Docker 的内置 DNS 在容器自己的网络命名空间内（127.0.0.11），不受影响。

- 只丢弃"从 edge 网桥发起、去往其他接口"的**新**连接：
  - 入站经发布端口转发进来的连接走 `-o gl-edge`，不受影响；回包为 `ESTABLISHED`，同样不受影响；
  - edge 到 server 与 Keycloak 的流量走 app、sso 网桥（`-i br-<app>`），也不受影响。
- 先检查 `docker info --format '{{.FirewallBackend}}'`：不是 `iptables`（例如 nftables 后端）即退出非零，不做部分配置。
- **systemd 单元**（安全审查 H3）：
  - `guling-egress-lock.service`：`Before=docker.service`、`WantedBy=multi-user.target`，开机时在 Docker 启动之前创建 `DOCKER-USER` 链并插入规则。Docker 发现链已存在时保留其内容，只在 `FORWARD` 中加入跳转，因此规则从 Docker 启动的第一刻起生效，没有空窗。
  - `guling-egress-lock-check.timer`（每 30 秒）运行 `egress-lock.sh --check`：任一规则缺失 → 立即 `docker stop` 生产项目的 edge 容器，记 `egress-lock.missing` 告警（syslog 与 `/var/log/guling/egress-lock.log`），并重新插入规则。edge 不会自动重新启动，由运维确认原因后执行 `pnpm stack:up --prod edge`（失败即拒绝）。
- **与 `firewalld` / `ufw` 的关系**（运维文档写明）：
  - `firewall-cmd --reload` 与 `ufw reload` 会清空直接写入的 iptables 规则，Docker 自己的链由 Docker 重建，本规则不会。检查定时器会在 30 秒内发现并停止 edge。
  - 使用 firewalld 的主机，应把同样的规则写成 firewalld 的直接规则（`firewall-cmd --permanent --direct --add-rule ipv4 filter DOCKER-USER 0 …` 与 `INPUT` 对应项），使其随重载恢复；使用 ufw 的主机写入 `/etc/ufw/before.rules` 与 `before6.rules`。
  - 无论哪种方式，检查定时器都保留，作为最后一道。
- 宿主级产物的安装由运维执行，运维文档给出步骤。`stack:up --prod` 不替运维修改主机防火墙，但会探测规则是否存在：没有规则即拒绝启动 edge（失败即拒绝）。

**R21 测量步骤**（`pnpm stack:r21-measure`，`tools/stack/src/r21-measure.ts`；全部资源以 `guling-r21-` 前缀命名，结束时只删除这些资源）：

1. `docker run -d --privileged --name guling-r21-dind -e DOCKER_TLS_CERTDIR= docker@sha256:9e79b879…`。等待内部 `docker info` 可用，记录 `FirewallBackend`、内核与 iptables 版本。
2. 导入镜像：`docker save guling-edge:<标签> | docker exec -i guling-r21-dind docker load`；探测用镜像同样导入（edge 镜像内的 busybox）。
3. 把 `deploy/compose/` 复制进容器（`docker cp`；`.generated` 以空占位文件代替，不复制任何密钥）。在其中以 `-f docker-compose.yml -f docker-compose.prod.yml` 执行 `up -d --no-deps --no-build edge`，以生产配置创建 edge、app、sso 网络与 edge 容器。
4. 在 app 网络 172.30.10.20:8080 与 sso 网络上的 Keycloak 地址:8443 各起一个桩监听（`busybox nc -lk`），代替 server 与 Keycloak。
5. 外部目标：沿用冒烟的 `SMOKE_PROBE_TARGETS`（默认 `223.5.5.5:53,1.1.1.1:443,114.114.114.114:53`）与一个外部域名。
6. **配置 A**（对照）：网络选项去掉 masquerade 关闭与网桥名，即 Docker 默认。在 edge 的网络命名空间（`docker run --rm --network container:<edge> --entrypoint sh guling-edge -c …`）探测：
   - TCP `nc -w 3 -z`；
   - UDP 53：`nslookup <域名> 223.5.5.5`；
   - 经内置 DNS 的外部域名解析；
   - `ping -c 1 -W 3`。

   期望能出网。不能出网则判定"测试环境无外网"，整次测量作废。
7. **配置 B**：生产网络选项（masquerade 关闭），无规则。同样四项探测，如实记录。
8. **配置 C**：B 加 `egress-lock.sh`（在 dind 内执行）。断言：
   - 四项外部探测全部失败；
   - edge → 桩 server:8080、桩 Keycloak:8443 成功；
   - 入站：从 dind 默认网桥上的另一容器（模拟外部客户端）经 dind 的地址访问发布端口 443，TLS 握手成功（测试证书）；
   - `docker compose down && up` 之后重复上面三项，结果不变（Docker 不清空 `DOCKER-USER`）；
   - `ip6tables -S DOCKER-USER` 与 `ip6tables -S INPUT` 含对应规则；
   - **宿主地址**（安全审查 H3）：在 dind 的宿主命名空间起桩监听 `0.0.0.0:53`（UDP 与 TCP）与 `0.0.0.0:22`，edge 访问 `gl-edge` 网关地址的 53、22 端口与 dind 的 Docker API 端口全部失败；去掉 `INPUT` 规则后（对照）至少 53 端口可达，证明 `INPUT` 规则是必要的。
   - **链被清空**：在 dind 中执行 `iptables -F DOCKER-USER`（模拟防火墙重载），然后运行一次 `egress-lock.sh --check`，断言 edge 容器已停止、告警日志有记录、规则已恢复。
   - **先于 Docker 创建**：停止 dind 内的 dockerd，删除 `DOCKER-USER` 链，按 systemd 单元的顺序先运行 `egress-lock.sh` 再启动 dockerd，断言链与规则保留、`FORWARD` 中有跳转、edge 外部探测失败。
   - **secret 文件属主**（第 9 节，规格 019 I1）。
9. 内置 DNS 的转发路径（Docker 可能在宿主命名空间而不是容器命名空间转发外部查询）：若 C 下经内置 DNS 的外部解析仍成功，则给 edge 加 `dns: [127.0.0.1]`（容器内无监听，外部查询失败），并重测 C。edge 不需要任何名称解析（nginx 只用固定 IP），这一改动没有功能代价。结论写回本设计。
10. 结果写入 `experiments/results/r21-linux.json`：环境、每个配置每项探测的结果、耗时与命令。退出码只由 C 的断言决定。
11. 清理：`docker rm -f guling-r21-dind` 与本次创建的、以 `guling-r21-` 命名的卷。

**生产冒烟**：`--prod` 下，`allContainersNoInternetCheck` 对 edge 的处理由"剩余风险"改为"必须失败"。宿主为 Docker Desktop（`docker info` 的 `OperatingSystem`）时，该项跳过并注明"Docker Desktop 无法施加主机规则，见 R21 测量"。

**Linux 实机**：试点 Linux 主机上以同一脚本（去掉 dind 步骤，`--host` 模式）复测，归 4.9。

### 11. `__Host-` Cookie

**`apps/server/src/context.ts`**：

```ts
export const sessionCookie = (secure: boolean) => (secure ? '__Host-guling_session' : 'guling_session');
export const oidcStateCookie = (secure: boolean) => (secure ? '__Host-guling_oidc' : 'guling_oidc');
export const LEGACY_COOKIES = ['guling_session', 'guling_oidc', '__Secure-guling_oidc'] as const;
```

- **读取**：认证读取 `request.cookies[sessionCookie(options.cookieSecure)]`。不回退到其他名称；回退会让兄弟主机写入的 `guling_session`（可以带 `Domain=<父域>`）重新生效，等于没改。
- **写入**：
  - 会话 Cookie 的属性不变：`HttpOnly`、`SameSite=Strict`、`Secure` 跟随模式、`Path=/`、无 `Domain`。
  - 状态 Cookie 由 `Path=/api/auth/oidc/<租户>/callback` 改为 `Path=/`，其余不变。`__Host-` 要求 `Path=/`；为使两种模式行为一致，非安全模式同样改为 `/`。
  - 代价：状态 Cookie 在 10 分钟内随同源请求发送。它已加密、`HttpOnly`；日志已去掉 Cookie 头（规格 016 的日志脱敏测试覆盖）；回调时清除。
- **清除旧名**：安全模式下，`onRequest` 钩子发现请求带 `LEGACY_COOKIES` 中的任一名称时，在响应上追加 `Set-Cookie: <名称>=; Max-Age=0; Path=<原路径>; Secure`。原路径对会话为 `/`，对旧状态 Cookie 为回调路径，按租户代码构造。只清除，不读取其值。
- **登出、会话吊销、SSO 回调**：清除时使用同一名称函数。
- **接口文档**：`docs/04-api/openapi/internal.yaml` 的 `cookieAuth.name` 改为 `__Host-guling_session`，描述注明本地 HTTP 模式为 `guling_session`；然后运行 `pnpm gen:contracts`。
- **edge**：去掉古灵 Cookie 的 `map` 已匹配 `__Host-` 前缀（`deploy/compose/edge/nginx.conf`）。增加回显桩测试的用例：`__Host-guling_session` 与 `__Host-guling_oidc` 被去掉。
- **升级说明**：
  - 安全模式部署升级后，浏览器中的旧会话 Cookie 不再被读取，全部用户需要重新登录一次；
  - 旧会话在数据库中按原有效期自然失效，管理员可在控制台吊销；
  - 写入运维文档的升级章节。
- **测试**：
  - `apps/server/test/oidc.test.ts`、`auth` 相关单测：两种模式的名称与属性；安全模式下只带旧名 → 401，且响应清除旧名；
  - 隔离测试的 `cookieOf` 辅助函数按模式取名；
  - `k8s:smoke` 在真实 TLS 下核对两个 `Set-Cookie`；
  - 浏览器端到端在 k3s 上运行登录用例。Chromium 以 `--host-resolver-rules="MAP *.guling.test 127.0.0.1"` 解析测试主机名，信任测试 CA。另加"兄弟主机抛入 Cookie"用例：以 `context.addCookies` 写入 `guling_session=<攻击者会话>; Domain=guling.test`，断言访问工作台仍是未登录状态，不会以攻击者身份登录。

### 12. 生产 Keycloak

- **镜像** `deploy/docker/keycloak.Dockerfile`：
  - `FROM quay.io/keycloak/keycloak:26.4.7@sha256:<T001>`；
  - `RUN /opt/keycloak/bin/kc.sh build --db=postgres --health-enabled=true --http-management-scheme=http`（最后一项的可用性由 T001 核对；不可用时健康检查改用 HTTPS 管理端口）；
  - 镜像标签 `guling-keycloak:26.4.7-<古灵版本>`。
- **启动**：`start --optimized --config-file=/render/keycloak.conf`。
  - 环境变量：`KC_HOSTNAME=https://<sso 主机名>`、`KC_HOSTNAME_BACKCHANNEL_DYNAMIC=true`、`KC_PROXY_HEADERS=xforwarded`、`KC_HTTP_ENABLED=false`、`KC_HTTPS_PORT=8443`、`KC_HTTPS_CERTIFICATE_FILE=/render/tls.crt`、`KC_HTTPS_CERTIFICATE_KEY_FILE=/render/tls.key`、`KC_DB_URL=jdbc:postgresql://<keycloak-db>:5432/keycloak`、`KC_DB_USERNAME=keycloak`。
  - 数据库口令写在渲染出的 `keycloak.conf` 中（`db-password=…`，0400，内存型目录），不进环境变量。
- **只读根文件系统**：优化构建之后运行时不再写 `/opt/keycloak/lib`；`/opt/keycloak/data` 与 `/tmp` 用 `emptyDir`。T001 核对。
- **管理员**：不设 `KC_BOOTSTRAP_ADMIN_*`。运维文档写明步骤：
  1. `kubectl exec`（或 `docker compose exec`）运行 `kc.sh bootstrap-admin user --username:env … --password:env …`，值经标准输入导入环境；
  2. `kubectl port-forward` 到 8443 打开管理控制台，配置 realm、客户端与目录联邦；
  3. 删除临时管理员。
  - 管理控制台路径不经 edge（edge 的白名单只含授权与登录交互路径，规格 016）。
- **edge 转发**：`proxy_pass https://<keycloak 固定地址>:8443`，`proxy_ssl_verify on`，`proxy_ssl_trusted_certificate /etc/guling/internal-ca.pem`（ConfigMap，公开），`proxy_ssl_name keycloak.guling.internal`（证书 SAN 同时含该名称与固定 IP）。
- **转发头只信 edge**（安全审查低项）：
  - Keycloak 设 `KC_PROXY_TRUSTED_ADDRESSES`：compose 中为 edge 在 sso 网络上的固定地址（新增 172.30.40.30/32）；Kubernetes 中为 `network.podCidr`（NetworkPolicy 只允许 edge 与 server 访问 8443；节点地址与 `cni0` 网关的问题同第 4 节，由 `k8s:netcheck` 的 `hostNetwork` 探测覆盖）。
  - edge 对两个源都**覆盖**而不是追加转发头：`X-Forwarded-For $remote_addr`、`X-Forwarded-Proto https`、`X-Forwarded-Host $host`、`X-Forwarded-Port 443`，并清除客户端带来的 `Forwarded`。
  - edge 拒绝未知的 SNI 与 Host：默认 `server` 块 `ssl_reject_handshake on`（未知 SNI 直接拒绝握手）；Host 不是 `hosts.app` / `hosts.sso` 时返回 421；SNI 与 Host 不一致（`$ssl_server_name != $host`）时返回 421，防止以一个主机名的证书访问另一个主机名的路由。
  - 测试：edge 的回显桩测试增加用例，覆盖客户端伪造的 `X-Forwarded-*` 被覆盖、未知 SNI 握手失败、未知 Host 与 SNI / Host 不一致得 421（`REQ-TEN-003 edge 覆盖转发头并拒绝未知主机名`）。
- **server 后端通道**：
  - 发现地址 `https://<keycloak 固定地址>:8443/realms/<realm>/.well-known/openid-configuration`；
  - 新环境变量 `OIDC_CA_FILE`：内部 CA，只交给 OIDC 客户端的 `fetch` 调度器（undici `Agent` 的 `connect.ca`），不进 `NODE_EXTRA_CA_CERTS`。做法与规格 019 AC2 的 OpenBao CA 相同；
  - 规格 016 的同源与发行者校验不变。
- **持久**：keycloak-db 使用 PVC。备份以 `pg_dump` 加离线保管（运维文档）；主从见 8.3。
- **本机 k3s 的 realm**：部署工具以 Keycloak 管理接口导入演示 realm（复用 `tools/stack/src/keycloak-realm.ts` 的生成逻辑），主机名与回调改为测试主机名，导入后删除临时管理员。生产不导入任何 realm。

### 13. DSH 运行时状态目录只在内存，运行时池回收

**内存型状态目录**：

- ADR-0017 已说明："runtime-host 自身重启后实例记录丢失，原地重启返回 404，池在 3 次尝试后放弃并中断会话"。所以状态目录跨 runtime-host 重启保留并没有功能价值。放进内存不损失任何恢复能力，还能保证对话原文不落盘，同时限制 R26 的内核侧副本只存活到 runtime-host 重启为止。
- compose：`runtime-dsh` 的 `volumes` 删除 `dsh-instances`，改为 `tmpfs: ["/var/lib/guling/instances:rw,noexec,nosuid,size=${RUNTIME_STATE_MIB:-1024}m,mode=0700,uid=<运行时用户>"]`。`mem_limit` 已经包含 tmpfs 页。顶层卷 `dsh-instances` 删除；存量卷由 `stack:up` 提示运维按名称删除，不自动删除。
- Kubernetes：`emptyDir: { medium: Memory, sizeLimit: <runtime.stateDirSizeMiB>Mi }`，容器内存上限须大于该值加进程用量（模板 `fail` 检查）。
- **交换分区**：内存页可能被换出到磁盘。生产部署以失败即拒绝的前置检查保证交换已关闭或已加密：Kubernetes 见第 7 节第 1 步，单机 compose 见第 9 节 `--prod` 模式（安全审查低项）。
- **不碰 DSH 内部**：只改变 runtime-host 实例根所在的文件系统类型，不读、不写、不解析其中的任何文件。
- **默认大小**：T001 测量单实例 20 个会话后状态目录的大小，默认值取其 4 倍并向上取整到 256 MiB 的倍数。

**运行时池回收**（`packages/core` 运行时池，与内核无关）：

- **配置**：`RUNTIME_INSTANCE_DRAIN_AFTER_DAYS`（默认 30）、`RUNTIME_INSTANCE_STOP_AFTER_DAYS`（默认 60）。server 启动时校验：`1 ≤ 排空 < 停止 ≤ 180`，否则拒绝启动。180 < 186，即最短会话保留期。
- **行为**：池的周期任务（沿用对账周期）检查每个实例的创建时间（`kernel_instances.created_at`，数据库时间）：
  - 超过排空天数且状态为 `ready`：改为 `draining`。复用规格 003 AC8 的排空：不再分配新会话，同路由的新会话启动新实例。
  - 超过停止天数：停止实例。仍在其上的会话按现有"实例停止"流程中断并告知（含现有的审计事件），另记 `instance.recycled` 告警（实例 id、年龄、中断的会话数）。
  - 排空中的实例在没有活动会话时立即停止（现有逻辑）。
- **测试**：
  - `packages/core/test/runtime-pool.test.ts`：注入时钟，覆盖排空、停止、配置校验、排空中的实例不接新会话、停止后的会话中断；
  - `apps/server/test/recovery.isolation.test.ts` 新增一例：以真实数据库把实例的 `created_at` 改到停止天数之前，断言会话被中断且有审计。

### 14. 其他规格的部署需求

| 规格 | chart / 生产覆盖文件中的处理 |
|---|---|
| 018 审计归档 | archiver CronJob（第 8 节）；`AUDIT_ARCHIVE_RETENTION_DAYS` ≥ 186；`archive.storage: external` 时 archiver 只出站到该地址，SeaweedFS 不部署；运维文档按 R24 建议生产使用经第三方验证的对象锁存储 |
| 019 OpenBao 与数据库角色 | 第 6 节；策略文件单一来源（`deploy/compose/openbao/policies/*.hcl`，chart 打包时复制并由 `chart-check` 比对） |
| 020 信封加密 | 无新组件：DEK 经 Transit，策略增量随策略文件同步。回填不在 chart 中（台账第 23 条）。`GULING_ALLOW_PLAINTEXT_ARCHIVE` 在 chart 中不可设置（schema 无此字段） |
| 021 国密模式 | `crypto.suite` 渲染 `GULING_CRYPTO`，`sm` 时使用 `policies/sm/*.hcl`；单向切换的步骤仍按规格 021 的运维命令（`kubectl exec` 执行器） |
| 022 本地监督与出域加固 | `modelGateway.backendsFile` 渲染为 ConfigMap，挂载给 server 与网关；网关内部监听 8091 只对 data-plane 开放；`IN_DOMAIN_HOSTS` 由 `modelGateway.egress[]` 中 `inDomain: true` 的条目生成；推理硬件选型 → 4.9 |
| 023 句柄显示 | 无新组件；单副本（台账第 15 条） |
| 024 执行者会话 | `connectors[].domain` 渲染进 `CONNECTORS`；执行模型路由由模型目录与后端清单决定，无部署项 |

任一规格在本步之后才合入时，在其步骤内补齐上表对应项，并由 `pnpm chart:check` 与 `prod-override.test.ts` 把关。实现时只按 `KernelCapabilities` 与配置分支，不按 DSH 版本分支。

### 15. CI：`pnpm ci:local`

**决策**：CI 是仓库内的一个本地可运行脚本（`tools/ci/src/cli.ts`），不使用托管 CI 服务。理由：

1. 隔离套件、冒烟与契约需要 Docker、真实 DSH 包与本地栈，托管运行器上无法在本地验证；规格 015 正因为"本地无法验证 CI 工作流"才推迟到本步。
2. 仓库托管在云效 Codeup，没有已配置的运行器；约束是不使用付费服务、不向外部服务交付运行环境。
3. 一个脚本可以在任何具备 Docker 的机器上运行，以后接入自建运行器时，工作流只需调用它（`.github/workflows/ci.yml` 改为参考实现：`pnpm ci:local --skip-k3s`）。

**隔离与独立数据库**：

- **worktree**：`git worktree add --detach .tmp/ci/wt-<短哈希> <提交>`。它有自己的 `deploy/compose/.env` 与 `.generated`（都已忽略），因此 CI 栈的全部密钥、数据库与卷都与开发栈分开。只测已提交的代码。
- **compose 项目名**：`COMPOSE_PROJECT_NAME=guling-ci`（`tools/stack/src/compose.ts` 增加 `-p`），卷为 `guling-ci_pgdata` 等。隔离套件连接的是这个新建、用后即删的数据库。
- **镜像标签**：`GULING_IMAGE_TAG=ci-<短哈希>`，不覆盖开发栈的 `:dev` 镜像。
- **冒烟与网络检查**：网络名、容器名改由项目名推导（`network-checks.ts` 中写死的 `guling_` 前缀改为参数）。
- **互斥**：compose 的固定子网（172.30.x）与固定地址使两个项目不能同时存在。CI 发现项目 `guling` 或 `guling-k3s` 有容器时拒绝开始，打印 `pnpm stack:down` 的提示，不自动停止。`stack:down` 保留数据卷，开发数据不受影响。

**阶段**（每阶段计时；失败即停止后续阶段，但总会执行清理）：

1. 前置检查：Docker 可用；无冲突项目；工作区干净与否不影响（只测提交）。
2. worktree 与 `pnpm install --frozen-lockfile`（使用同一 pnpm store）。
3. `pnpm check`。
4. `pnpm chart:check`。
5. `pnpm test:contract`。
6. `COMPOSE_PROFILES=sso pnpm stack:up`（干净数据卷）。
7. `pnpm test:isolation`。
8. `pnpm stack:smoke`。
9. 可选 `--with-k3s`：`pnpm stack:down`（CI 项目）→ `K3S_PROJECT=guling-ci-k3s` 的 `k3s:up`（CI 自己的 k3s 项目，从不使用、也从不删除开发者的 `guling-k3s`） → `k8s:deploy --env k3s-local` → `k8s:smoke` → `k8s:netcheck` → `k3s:down --purge`（只针对 `guling-ci-k3s`）。
10. 清理（`finally`）：
    - `docker compose -p guling-ci down -v --remove-orphans`；
    - 按完整名称删除 `guling-*:ci-<短哈希>` 镜像；
    - `git worktree remove --force`。

**报告**：`.tmp/ci/reports/<短哈希>.json`，含提交、开始结束时间、每阶段状态、耗时与用例计数。末行打印 `ci:local <短哈希> 通过 | check ✓ chart ✓ 契约 51 隔离 2xx 冒烟 3x/3x`，供进展日志引用。

**完成的定义**：合并主干前运行 `pnpm ci:local`（改了 chart 或网络策略时加 `--with-k3s`），进展日志引用报告的摘要行。这仍是流程约束，不是平台强制，如实写入运维文档与 NFR-SEC-001 的注。

### 16. 静默基准：`pnpm bench:quiet`

`e2e/bench/quiet.ts` 包装现有的 `pep.bench.ts`，不改它的测量逻辑与判据。

**前置检查**（任一不满足即拒绝开始，并说明原因）：

1. Docker 中只运行基准所需的容器：项目 `guling` 的 postgres、dev-ports，以及 dev-ports 依赖的 valkey、seaweedfs（以 `pnpm stack:up postgres valkey seaweedfs dev-ports` 启动，数据库已迁移）。没有其他项目，k3s 已停止。
2. 宿主 1 分钟负载 ≤ 0.15 × 逻辑核数（12 核为 1.8），连续 60 秒，每 5 秒采样。
3. Docker 虚拟机的 1 分钟负载 ≤ 1.0：以 `docker run --rm --entrypoint cat guling-edge:dev /proc/loadavg` 读取，使用本地已有镜像。
4. 交流电源（macOS `pmset -g batt`；不满足只警告并记录）。

**运行**：

- 场景依次为 `plain`、`handles`、`break-glass`，各 3 次。每次之间间隔 30 秒，并重新检查前置条件 2、3。
- 运行中每秒采样宿主负载。任一样本 > 2 × 门限即作废该次运行并重跑，最多重跑 3 次。仍作废则该场景记为"无有效窗口"。
- **计时测试**：`vitest run packages/core/test/egress-guard.test.ts packages/core/test/injection-guard.test.ts` 单独运行 3 次，另跑 1 次全量 `pnpm test`，同样采样负载。
- **往返时延**（解释多出的一跳）：
  - 宿主经 dev-ports 执行 1000 次 `select 1`，取 P50 / P95；
  - postgres 容器内经套接字执行同样的 `pgbench -n -t 1000 -f select1.sql`，取平均。
- **4.11 已合入时**：在同一会话中用 4.11 之前的提交（worktree）运行 `handles` 3 次作为基线，计算 P50 增量。

**记录**：`experiments/results/quiet-bench-4.6.json`：

```json
{ "commit": "…", "startedAt": "…", "host": { "model": "…", "cpus": 12, "memGiB": …, "os": "…", "power": "ac" },
  "docker": { "version": "27.4.0", "vmCpus": 12, "vmMemGiB": 7.65 }, "node": "v24.x", "postgresImage": "pgvector/pgvector:0.8.1-pg17",
  "dbPath": "宿主 → Docker Desktop 端口转发 → dev-ports → postgres", "rtt": { "viaDevPorts": { "p50": …, "p95": … }, "inContainerAvgMs": … },
  "runs": [{ "scenario": "plain", "attempt": 1, "valid": true, "load": { "min": …, "max": … }, "p50": …, "p95": …, "p99": …, "max": …, "pass": true }],
  "timingTests": [{ "kind": "isolated", "attempt": 1, "pass": true, "load": {…} }, { "kind": "full", "pass": true }],
  "verdict": { "nfrPerf002": "pass|fail|no-window", "breakGlassDiffMs": …, "timingTests": "pass|fail|no-window", "handlesP50DeltaMs": … } }
```

进展日志写一条摘要，引用该文件。

**判据**：见规格 AC13。经 dev-ports 的路径比生产多一跳，结果是生产的上界：通过即可下结论；未通过不做"扣除一跳"的推算，记为未通过（拿不准就拒绝）。若差值接近往返时延，在 4.9 于试点 Linux 主机上以网络内方式复测。

### 17. 资源清理约束（对实现者的硬性要求）

- 任何工具、测试、文档步骤都**不得**执行宿主范围的清理：`docker system prune`、`docker volume prune`、`docker image prune -a`、`docker network prune`、`docker builder prune` 一律禁止。
- 只按完整名称删除本项目自己命名的资源：
  - compose 项目 `guling-ci`、`guling-k3s`、`guling-prodtest` 的 `down [-v]`；
  - 容器 `guling-r21-dind`；
  - 镜像 `guling-*:ci-<短哈希>`；
  - 本项目的 git worktree。
- 一切文件只写在 `guling/` 之内；临时文件只写在 `.tmp/` 下（`.tools/` 只放工具缓存）。
- `tools/k8s` 与 `tools/ci` 的单测断言这些命令构造器不会产生上面列出的禁止命令。

## 接口改动

- `docs/04-api/openapi/internal.yaml`：`components.securitySchemes.cookieAuth.name` 改为 `__Host-guling_session`；`info.description` 中的认证说明注明本地 HTTP 模式为 `guling_session`。然后运行 `pnpm gen:contracts`。
- 不新增或修改任何操作与错误码。

## 数据改动

无迁移、无表结构改动。实例回收使用已有的 `kernel_instances.created_at` 与状态。

## 安全与隐私影响

| 方面 | 影响 | 验证 |
|---|---|---|
| 租户隔离 | 无变化。试点约束为一套部署一个租户（R11、R38 推迟到 7.1 的前提），写入运维文档与 R11 | 隔离套件（CI 中运行） |
| 令牌 / 身份 | Kubernetes 认证：服务账号 + 命名空间 + 受众绑定，投射令牌 600 秒、只挂载进登录容器；OpenBao 令牌只能从 Pod 网段使用（不能像 compose 那样绑定 /32）。能创建 Pod 即能冒充服务：安装前 RBAC 检查失败即拒绝，登录与工作负载核对告警（H1）。单机生产的 AppRole `secret_id` 48 小时、40 次、经窄权限签发身份每 12 小时以响应包装投递到宿主 tmpfs，重启复用（H2）；运维令牌只经仪式签发（M1） | AC5、AC6、AC7 测试；`k8s:smoke` |
| 数据库凭据 | Kubernetes 中 `pg_hba` 失去按角色的来源绑定，由 NetworkPolicy 限定到 6 类 Pod（R41 更新；新 4.12 以客户端证书恢复） | `k8s:netcheck` 负例 |
| PEP | 无变化 | — |
| 出域 | Kubernetes：默认拒绝 + 矩阵；除网关外无出站，无 DNS；出站白名单不得与集群网段、API server、元数据地址、回环重叠（M2）。单机 Linux：`DOCKER-USER` 与 `INPUT` 规则封闭 edge 出站与对宿主的访问，开机先于 Docker 生效、定时核对并在缺失时停止 edge（H3），dev-ports 不进生产。R21 在这两种生产形态中关闭；本地开发栈仍保留（仅本地） | AC4、AC8 |
| 审计 | 无变化；archiver CronJob 的失败与归档滞后告警照旧 | `k8s:smoke` 归档项 |
| 敏感数据 | DSH 状态目录（含对话原文）只在内存（R12 扩展关闭，前提是生产节点关闭交换或使用加密交换）；运行时池回收限制内核侧副本的存活时间（R26） | AC11 |
| 密钥 | Kubernetes 中业务密钥只在 OpenBao；四个 Secret 例外（edge TLS、迁移窗口的所有者口令、运行时主机共享密钥、不含密钥的 Helm 发布记录）均有理由与生命周期；values 中没有类似密钥的字段；k3s 静态加密 Secret；初始化容器渲染到内存 | AC1、AC5 |
| Cookie | `__Host-` 防兄弟主机抛入 Cookie 与登录 CSRF；拒绝旧名；一次性重新登录 | AC9 |
| Keycloak | 生产模式、HTTPS、持久数据库；无常驻管理员；管理控制台不经 edge | AC10 |

**新增或变更的剩余风险**（同步到 arc42 第 11 章）：

- **R21**：在 Kubernetes 与 Linux 单机生产形态中关闭；Docker Desktop 上无法关闭（只用于开发）；规则依赖运维安装 systemd 单元，缺失时生产冒烟失败。
- **R17**：网络层缓解为 NetworkPolicy 与全部 Pod 无 `NET_RAW`。传输加密归新 4.12（NFR-SEC-007）。在 4.12 合入之前（安全审查 M3）：chart 只允许单节点（schema 与安装前节点数检查），多节点必须启用 CNI 加密；**4.12 是任何使用真实数据的试点的硬前置**，写入路线图 4.9 与 4.12 行。
- **R42（新）**：seaweedfs、keycloak、keycloak-db 的主容器能连到 OpenBao 8200（与初始化容器共用网络策略），但没有令牌；OpenBao 的未认证接口（`sys/health` 等）对它们可见。
- **R43（新）**：OpenBao 服务账号具有 `system:auth-delegator`（可发起 TokenReview）；OpenBao 被攻破时可借此确认集群中任意服务账号令牌的有效性。
- **R44（新）**：能在命名空间内执行 `kubectl exec` 的人即能进入 openbao 与 postgres 容器。集群 RBAC 由客户管理，运维文档给出最小 RBAC 建议：只有运维角色可以对这两个 Pod 执行 `exec`。
- **R40**：Kubernetes 中缩小为持久卷与 edge 的 TLS Secret；单机 compose 不变。
- **R12 扩展**：关闭，前提为交换已关闭或已加密（前置检查强制）。
- **R45（新）**：单机生产的签发身份 `guling-issuer` 是宿主上唯一的长期凭据；宿主 root 被攻破即可为服务签发新的 `secret_id`，但只能从服务容器的固定地址使用（等同于宿主已被攻破）。缓解：策略只允许带包装的签发、不能放宽地址绑定；审计核对签发是否在定时窗口内、来自预期地址。
- **R43 补充**：若 T001 结论为改用 JWT 认证，被删除 Pod 的投射令牌在其剩余有效期（≤ 600 秒）内仍可登录。
- **R26**：运行时池回收保证实例存活时间 ≤ 180 天，小于 186 天。

## 被否决的更简单方案

- **只出 compose，不做 Kubernetes**：REQ-OPS-002 与路线图要求 Helm chart。
- **普通清单或 kustomize 代替 Helm**：输入（values）没有 schema 校验；路线图指定 Helm。
- **只做模板校验、不实际部署**：NetworkPolicy 是否生效只能在运行的集群中证明（REQ-EGR-001 的网络测试）。
- **k3d / kind / 虚拟机**：见第 2 节。
- **以 `kubectl apply --dry-run=server` 代替 kubeconform**：需要运行中的集群，不能作为早期静态检查；实际部署时等于已经做了。
- **放行 kube-dns、服务按名称互访**：DNS 外带通道；固定地址与 compose 一致。
- **引入 operator**：
  - CloudNativePG 是新的有特权控制器与 CRD，高可用属于 8.3；
  - OpenBao Agent Injector / CSI 是有变更准入权限的组件，而服务本身已是 OpenBao 客户端；
  - cert-manager 是新控制器，内部证书由已有的 OpenBao PKI 签发。
  - 客户已有这些组件时可以通过 values 接入，不作为前提。
- **全部密钥放 Kubernetes Secret（配合静态加密）**：违背 REQ-OPS-004"生产密钥全部在 KMS"，并在数据存储中留下副本；Secret 的读取权限在多数集群中过宽。
- **Kubernetes 中继续用 AppRole**：`secret_id` 需要以文件或 Secret 分发；Pod 地址不固定，无法绑定 /32。
- **只关闭 masquerade**：效果取决于上游路由，不是控制手段（第 10 节）。
- **edge 网络设为 internal、由宿主反向代理发布**：宿主上多一个部署产物之外的进程，同样需要主机级配置。
- **Docker 的 `gateway_mode_ipv4=isolated` / `routed`**：`isolated` 只能用于 internal 网络，无法发布端口；`routed` 不做 NAT 但不阻止出站。
- **生产 Keycloak 继续 `start-dev` + H2**：Keycloak 不支持；重建容器即丢数据。
- **Keycloak 使用主 postgres**：Keycloak 将能接触业务数据库（违背规格 016 的分区）。
- **Keycloak 只开 HTTP、由 edge 终结 TLS**：后端通道（客户端密钥、授权码换令牌）在集群内明文；多签一张内部证书的代价很小。
- **保留 Cookie 名、只靠 `SameSite`**：`SameSite` 挡不住兄弟主机写入 Cookie。
- **新名称读取失败时回退读旧名**：攻击者可以写入旧名，保护失效。
- **状态目录用持久卷加磁盘加密**：依赖客户存储能力；而持久化本身没有功能价值（第 13 节）。
- **托管 CI**：见第 15 节。
- **CI 与开发栈并行（参数化全部子网与地址）**：compose 文件、`pg_hba`、OpenBao 证书 SAN、冒烟中有数十处固定地址；改为互斥运行更简单，代价是 CI 期间需要停开发栈。

## 待决问题（T001 实测，结论写回本设计）

1. k3s v1.36.6 在 Docker Desktop 27.4（arm64、cgroup v2）中以 privileged 容器启动，节点 Ready。
2. k3s 内置的 NetworkPolicy 控制器（kube-router）在该环境中生效：
   - 默认拒绝；
   - 按端口放行；
   - 出站规则按服务地址转换之后的 Pod 地址匹配，含经 `10.43.0.1:443` 访问 API server 的情况；
   - kubelet 的 `exec` 探针不受影响。

   不生效即停止本规格的 Kubernetes 网络测试部分，修订设计（候选：在 Docker-in-Docker 的 Linux 引擎中运行 k3s），不降级为只做静态校验。
3. 固定 ClusterIP 在静态分配段内被接受；与 k3s 自带 Service 不冲突。
4. `kubectl debug --profile=restricted` 的临时容器在 `restricted` 命名空间中可用，并能执行 busybox 的 `nc` 与 `nslookup`。
5. 各基础设施镜像以非 root、`drop: [ALL]`、只读根文件系统运行，确认需要的可写目录：
   - postgres（999）；
   - openbao（100，2.4.4 入口脚本在非 root 时不调用 su-exec）；
   - seaweedfs（1000）；
   - keycloak（1000，优化构建）；
   - edge（nginx 101，8080 / 8443）；
   - Node 应用与运行时。
6. Keycloak 26.4.7：
   - `kc.sh build` 的参数；
   - `--config-file` 中的 `db-password`；
   - `--http-management-scheme=http` 是否可用；
   - `bootstrap-admin` 子命令；
   - PEM 证书文件；
   - 后端通道动态地址下发现文档的端点同源。
7. OpenBao 2.4.4 的 Kubernetes 认证：
   - TokenReview 与受众；
   - `token_bound_cidrs` 为 Pod 网段时的行为；
   - 删除 Pod 后其投射令牌登录被拒。
8. Docker-in-Docker 29.9.2：
   - `DOCKER-USER` 存在，`FirewallBackend` 为 iptables；
   - 内置 DNS 的外部转发在哪个网络命名空间发生（第 10 节第 9 步）。
9. DSH 状态目录大小（单实例 20 个会话）。确定 tmpfs 默认值；确认 tmpfs 下原地重启与恢复契约测试通过。
10. SeaweedFS 4.53 的 S3 TLS 参数（`-s3.cert.file` / `-s3.key.file`），以及 archiver 以自定义 CA 访问 HTTPS 端点（是否需要新增 `ARCHIVE_S3_CA_FILE`）。
11. Chromium 在 `--host-resolver-rules` 与测试 CA 下接受并回送 `__Host-` Cookie；`context.addCookies` 能写入带父域 `Domain` 的旧名 Cookie。
12. kubeconform v0.8.0 的镜像摘要与大小、schema 缓存大小；k3s 首次启动拉取的系统镜像大小。
13. GnuPG 容器生成测试 PGP 公钥，OpenBao `-pgp-keys` 接受；记录 Alpine 3.22 中 `gnupg` 的确切包版本。
14. OpenBao 2.4.4 的 Kubernetes 认证是否把投射令牌的 Pod 名与 UID 带进别名元数据，以及审计日志中登录响应的元数据是否为明文（第 6 节 H1，决定用 Kubernetes 认证还是 JWT 认证）。
15. compose 对文件型 `secrets` 长语法中的 `uid` / `mode` 是否生效（第 9 节，规格 019 I1）。
16. kube-router 是否放行节点与 `hostNetwork` Pod 到 Pod 的流量（第 4 节 `X-Forwarded-For`）。
17. 节点统计接口中交换容量的字段（第 7 节）；k3s 离线镜像目录的导入行为与系统镜像清单（第 1 节）。
18. Keycloak 26.4.7 的 `proxy-trusted-addresses` 选项与 CIDR 写法（第 12 节）。

**T001 是硬闸门**：上表与第 1、3 节中每一个"由 T001 填入"的摘要与版本（kubeconform、alpine 与 gnupg、Keycloak 基础镜像、k3s 系统镜像、compose 中的第三方镜像）在首次使用前全部填入；`pinning.test.ts` 在任何未锁定引用存在时失败，因此后续任务无法在未锁定的状态下通过 `pnpm chart:check`。

## 需要同步的文档

**本次修订已写入**（2026-11-15，文档审查第 10 条）：

- **路线图**行文（不改状态）：
  - 4.6：生产引导改为经 OpenBao 容器内执行，引用本规格的推迟项台账；
  - 新增 **4.12 ∥**（todo）：服务间与数据库传输加密，NFR-SEC-007，完成标准为抓包测试通过；它是任何使用真实数据的试点的硬前置；
  - 4.9：试点 Linux 主机复测 R21、推理硬件选型（规格 022）、4.6 无静默窗口时的基准复测；4.12 已完成是真实数据试点的前提；
  - 7.1：每实例一个 Pod（NFR-SEC-001）、按模型分实例（REQ-KER-003）、多副本与 valkey、按租户的网关实例（R38）；
  - 8.2：国密 TLS / TLCP；
  - 8.3：OpenBao、PostgreSQL 与 Keycloak 高可用。
- **需求**：`docs/01-requirements/NFR.md` 新增 NFR-SEC-007（传输加密，抓包测试）。
- **ADR**：ADR-0030（proposed）；ADR-0014 与 ADR-0021 的补充已写入正文，标注"ADR-0030 接受时生效"（ADR-0030"对既有 ADR 的修订"一节为准）。

**本规格批准时写入**：

- **arc42 第 7 章**：
  - 7.1 增加"Kubernetes 列"（NetworkPolicy 与流量矩阵引用本设计）；
  - 7.2 实例目录改为 tmpfs，dev-ports 等改为 profile `dev`；
  - 7.3 重写：每个版本一个运行时 StatefulSet，状态目录为内存型，每实例 Pod 推迟到 7.1，4.12 之前只允许单节点；
  - 7.5 test 环境改为 `pnpm ci:local`；
  - 7.6 单机版增加 Linux 主机出站规则。
- **arc42 第 11 章**：
  - R11、R16：→ 7.1，并写明试点约束；
  - R12：扩展项关闭；
  - R17：网络层缓解，传输加密 → 新 4.12（NFR-SEC-007），单节点约束；
  - R21：关闭条件；
  - R24：外部对象锁存储选项；
  - R26：回收已交付；
  - R38：→ 7.1；
  - R40：Kubernetes 中缩小；
  - R41：Kubernetes 中按角色的来源绑定缺失；
  - 新增 R42、R43、R44、R45。
- **ADR-0024 补充**：采用 Kubernetes 认证；生产引导与运维令牌仪式；生产 AppRole 的 `secret_id`（48 小时、40 次）与签发身份 `guling-issuer`。
- **ADR-0009 补充**：生产 compose 覆盖文件与 Linux 出站规则。
- **规格修订记录**（只追加修订记录，不改它们的正文）：
  - 规格 016：`__Host-` 与状态 Cookie 的路径；
  - 规格 019：生产引导经容器内执行，见第 6 节；生产 AppRole 参数，关闭 I1 与 I3，见第 9 节；
  - 规格 015：R21 的关闭方式。
- **需求注**：REQ-OPS-002、REQ-EGR-001、NFR-PRIV-002、NFR-SEC-001（流程约束的说明）、NFR-PERF-002（静默基准结果）。
- **运维文档**：
  - Kubernetes 部署：安装前检查（RBAC、节点数、交换、Secret 静态加密）、部署顺序、引导与运维令牌仪式、解封、证书续期、Keycloak 管理员、最小 RBAC、登录核对告警；
  - 单机生产：覆盖文件、`prod.env`、签发身份与 `secret_id` 的按日投递、两个定时器、`egress-lock` 与 systemd 单元、firewalld / ufw；
  - Cookie 升级说明；
  - CI 与静默基准的使用。
- **CLAUDE.md 完成的定义**：加入 `pnpm chart:check`（改 chart 时）与 `pnpm ci:local`（合并主干前；改 chart 或网络策略时加 `--with-k3s`）。
- **术语表**：固定 ClusterIP、投射令牌、初始化容器渲染、`DOCKER-USER`、静默窗口、运维令牌仪式、响应包装。
- **进展日志**：本步每个阶段。

## 验收标准 → 测试

测试名以需求编号开头（docs/README.md 的约定）。

| AC | 需求 | 测试文件 / 命令与测试名 |
|---|---|---|
| AC1 | REQ-OPS-002、REQ-OPS-004、REQ-EGR-001 | `tools/chart-check/test/policy.test.ts`：`REQ-OPS-002 渲染结果满足 restricted 安全上下文、无 Secret 对象、每个工作负载有 NetworkPolicy`；`tools/chart-check/test/schema-secrets.test.ts`：`REQ-OPS-004 values schema 中没有类似密钥的字段`；`tools/chart-check/test/invalid-values.test.ts`：`REQ-OPS-002 每个 schema 负例都渲染失败且错误符合预期`、`REQ-EGR-001 出站白名单与集群网段或元数据地址重叠时渲染失败` |
| AC2 | REQ-OPS-002、NFR-SEC-006 | `pnpm chart:check`；`tools/chart-check/test/pinning.test.ts`：`REQ-OPS-002 / NFR-SEC-006 每个第三方镜像引用都按摘要锁定` |
| AC3 | REQ-OPS-002、REQ-AUD-003、NFR-SEC-003 | `pnpm k8s:smoke`（`tools/k8s/src/smoke.ts`）：`REQ-OPS-002 k3s 部署后登录、会话、工具调用、审批与 SSO 可用`、`REQ-AUD-003 archiver CronJob 生成检查点并写入对象锁归档`、`NFR-SEC-003 封存 OpenBao 后服务 10 秒内退出、解封后恢复` |
| AC4 | REQ-EGR-001、NFR-PRIV-002、NFR-SEC-002 | `tools/k8s/test/flows.test.ts`：`REQ-EGR-001 Kubernetes 流量矩阵与 compose 网络一致`；`tools/k8s/test/netcheck-cmd.test.ts`：`NFR-SEC-002 网络探测容器不共享目标进程与令牌`；`pnpm k8s:netcheck`：`REQ-EGR-001 逐对穷举只放行矩阵内的流量`、`NFR-PRIV-002 除模型网关外每个 Pod 都不能出外网与解析外部域名`、`NFR-PRIV-002 元数据地址、kubelet 与 API server 对工作负载不可达`、`REQ-TEN-003 节点与 hostNetwork 伪造的 X-Forwarded-For 不被采信` |
| AC5 | REQ-OPS-004、NFR-SEC-002、NFR-SEC-003 | `packages/secrets/test/kubernetes-auth.test.ts`：`REQ-OPS-004 Kubernetes 认证登录、每次重读令牌、被拒即拒绝启动`；`apps/server/test/render-secrets.test.ts`：`REQ-OPS-004 初始化容器只把声明的值写入内存目录且不留令牌`；`packages/secrets/test/openbao-policies.isolation.test.ts`：`REQ-OPS-004 渲染策略只允许声明的路径`；`tools/k8s/test/rbac-check.test.ts`：`NFR-SEC-002 只有部署身份能在 guling 命名空间创建工作负载`；`apps/server/test/openbao-login-check.test.ts`：`NFR-SEC-002 以非预期 Pod 登录 OpenBao 产生告警`；`k8s:smoke`：`REQ-OPS-004 集群中只有四类例外 Secret`、`NFR-SEC-002 Helm 发布记录中没有任何密钥`、`NFR-SEC-002 他服务的投射令牌与错误受众被拒` |
| AC6 | REQ-OPS-004、NFR-SEC-002 | `tools/stack/test/bootstrap.test.ts`：`REQ-OPS-004 生产引导 3/5 仪式、平台密钥在 OpenBao 内生成、秘密值不进参数`、`REQ-OPS-004 运维令牌只经仪式签发且根令牌立即吊销`；`packages/secrets/test/cmdline-leak.isolation.test.ts`：`NFR-SEC-002 引导与运维仪式期间进程表与环境中没有秘密值`；k3s 中的 3/5 仪式（T013） |
| AC7 | REQ-OPS-001、REQ-OPS-004、REQ-EGR-001 | `tools/stack/test/prod-override.test.ts`：`REQ-OPS-001 生产覆盖文件不含仅本地组件与开关`、`REQ-OPS-004 生产 compose 每个 secret 的属主等于其使用者的容器用户`；`tools/stack/test/approle-delivery.test.ts`：`REQ-OPS-004 生产 AppRole secret_id 48 小时、40 次、经响应包装投递到宿主 tmpfs`；`packages/secrets/test/approle-unwrap.test.ts`：`NFR-SEC-003 secret_id 的解包、重启复用与过期拒绝`；`packages/secrets/test/openbao-policies.isolation.test.ts`：`REQ-OPS-004 签发身份只能为服务角色签发带包装的 secret_id`；`apps/server/test/openbao-login-check.test.ts`：`NFR-SEC-002 签发身份在定时窗口外或从非预期地址使用时告警`；`pnpm stack:smoke --prod`（项目 `guling-prodtest`） |
| AC8 | REQ-EGR-001、NFR-PRIV-002 | `tools/stack/test/egress-lock.test.ts`（记录型假 iptables）：`REQ-EGR-001 出站规则幂等、含 INPUT、先于 Docker 创建、缺失时停止 edge`；`pnpm stack:r21-measure`：`NFR-PRIV-002 Linux 单机 edge 无外部出站且宿主地址不可达` → `experiments/results/r21-linux.json` |
| AC9 | REQ-TEN-003 | `apps/server/test/auth-cookie.test.ts`：`REQ-TEN-003 安全模式 Cookie 使用 __Host- 前缀、只认当前名称、按原路径清除旧名`；`apps/server/test/oidc.test.ts`：`REQ-TEN-003 状态 Cookie 为 __Host-guling_oidc 且 Path=/`；edge 回显桩测试：`REQ-TEN-003 edge 去掉 __Host- 古灵 Cookie`；浏览器端到端（k3s）：`REQ-TEN-003 兄弟主机抛入的 Cookie 不生效` |
| AC10 | REQ-TEN-003 | `k8s:smoke`：`REQ-TEN-003 生产 Keycloak 的 SSO 登录、重启后持久、HTTP 不可用`；`apps/server/test/oidc-ca.test.ts`：`REQ-TEN-003 OIDC 内部 CA 只用于 OIDC 客户端`；edge 回显桩测试：`REQ-TEN-003 edge 覆盖转发头并拒绝未知主机名` |
| AC11 | REQ-SES-009、REQ-OPS-002 | `packages/core/test/runtime-pool.test.ts`：`REQ-SES-009 运行时实例按年龄排空与停止、配置非法时拒绝启动`；`apps/server/test/recovery.isolation.test.ts`：`REQ-SES-009 回收停止的实例中断会话并写审计`；冒烟 `runtimeStateTmpfsCheck`：`REQ-SES-009 运行时状态目录为 tmpfs`；`tools/k8s/test/preflight.test.ts`：`REQ-OPS-002 交换未加密、节点数超限或 RBAC 不合格时拒绝部署`；契约测试（原地重启与恢复） |
| AC12 | NFR-SEC-001 | `tools/ci/test/cli.test.ts`：`NFR-SEC-001 本地 CI 阶段编排、互斥检查与只清理自己的资源`；`pnpm ci:local --with-k3s` |
| AC13 | NFR-PERF-002 | `e2e/bench/test/quiet.test.ts`：`NFR-PERF-002 静默基准的负载采样与作废判定`；`pnpm bench:quiet` → `experiments/results/quiet-bench-4.6.json` |
| AC14 | — | `pnpm docs:check`；文档一致性审查 |

## 验证方式

- `pnpm check`（含新增单测）；`pnpm chart:check`；`pnpm test:contract`（运行时状态目录改为 tmpfs）；`pnpm test:isolation`。
- `pnpm stack:up && pnpm stack:smoke`（本地，确认 profile `dev` 与 tmpfs 不改变本地行为）。
- `pnpm stack:up --prod && pnpm stack:smoke --prod`（项目 `guling-prodtest`，开发栈停止时）。
- `pnpm stack:r21-measure`。
- `pnpm k3s:up && pnpm k8s:deploy --env k3s-local && pnpm k8s:smoke && pnpm k8s:netcheck && pnpm k3s:down --purge`。
- `pnpm e2e`（compose）与 k3s 上的浏览器登录用例。
- `pnpm ci:local --with-k3s` 一次完整通过。
- `pnpm bench:quiet`。
- 审查：安全审查（身份、密钥例外、网络矩阵、Cookie）、文档一致性审查；改动运行时池时另做内核边界审查（确认只依赖通用状态与配置）。

## 修订记录

- 2026-11-15 初稿（draft）。
- 2026-11-15 按文档审查（10 条）与安全审查（3 高 5 中 4 低）修订：
  - **文档审查**：
    - 风险编号对齐登记册：网关读全部租户密钥 R38、宿主明文密钥 R40、`pg_hba` 来源绑定 R41；新风险 R42–R44。
    - 单机生产补上 AppRole `secret_id` 的有效期与次数（规格 019 I3）与 secret 文件属主（规格 019 I1），均有测试（第 9 节）。
    - TLCP 写入 8.2 行。
    - 新增 NFR-SEC-007 与路线图 4.12 行；7.1 的条目标注 REQ-KER-003 与 NFR-SEC-001。
    - ADR-0030 增加 `amends` 与"对既有 ADR 的修订"，`related` 去掉 ADR-0006；ADR-0014、ADR-0021 的补充已写入。
    - 初始化容器统一为 server 镜像。
    - AC9 按原路径清除旧 Cookie。
    - 验收标准 → 测试表改为带需求编号的测试名；AC7、AC10 标注需求；front matter 加 REQ-AUD-003。
    - GnuPG 锁定镜像与包版本；T001 成为填入全部摘要的硬闸门，并有未锁定引用即失败的测试。
    - 路线图行文在本次修订中写入（"需要同步的文档"与 T017 随之调整）。
  - **安全审查**：
    - H1：安装前 RBAC 检查、登录与工作负载核对告警、探测容器不带 `--target` 也不挂卷（第 5、6、7 节）。
    - H2：生产 `secret_id` 24 小时、响应包装（第 9 节）。
    - H3：`INPUT` 规则与宿主地址探测、先于 Docker 的 systemd 单元、定时核对缺失即停止 edge、firewalld / ufw 说明（第 10 节）。
    - M1：令牌只经标准输入；运维令牌经 `generate-root` 仪式签发、15 分钟、随即吊销根令牌并记录（第 6 节）。
    - M2：出站白名单不得与集群网段、API server、元数据、回环重叠；探测敏感地址（第 3、5 节）。
    - M3：4.12 之前只允许单节点或 CNI 加密；4.12 是真实数据试点的硬前置（路线图 4.9、4.12）。
    - M4：Helm 发布记录列为第四个例外并扫描；values 中没有类似密钥的字段，外部对象存储的访问密钥改存 OpenBao。
    - M5：运行时、连接器、调试镜像与 k3s 系统镜像都按摘要锁定，并由未锁定引用测试覆盖。
    - 低项：`X-Forwarded-For` 的节点伪造；Keycloak 只信 edge 的转发头，edge 拒绝未知 SNI / Host；交换分区改为失败即拒绝的前置检查；`ci:local --with-k3s` 使用自己的 k3s 项目。
- 2026-11-15 H2 按协调者决定再修订：取消"一次一用 + 每次启动经仪式投递"（意外重启须召集份额保管人，可用性不可接受）。改为窄权限签发身份 `guling-issuer`（只能签发带包装的服务 `secret_id`，绑定 172.30.10.17/32，`secret_id` 以 root 0400 存于宿主）；服务 `secret_id` 24 小时、20 次，按日由定时器投递到宿主 tmpfs，在容器内解包，重启复用；审计核对签发是否在定时窗口内；新增剩余风险 R45。周期令牌的偏离一并撤销，令牌参数沿用规格 019（第 9 节）。
- 2026-11-15（安全复审通过后，协调者）：低 1——服务 `secret_id` 改为 48 小时、40 次、每 12 小时投递；低 2——签发告警以固定计划为准并须送出宿主；低 3——JWT 退路的 600 秒窗口若被采用即记入风险登记。
- 2026-11-15 增补（规格 027，步骤 4.8，ADR-0032 修订 ADR-0030；先合入者负责实现）：
  - **values**：`connectors[]` 中 `lake` 条目增加 `config`（`sources`、`tenants`、`catalog`，以 ConfigMap 渲染，不含口令）、`serviceAccount` 与 OpenBao Kubernetes 认证角色 `connector-lake`；副本固定 1；`statistical: true` 与 `l0Tools: ['icd_lookup']` 按连接器名强制（values 不能关闭或扩充）；4.10 起 `domain: in-domain`。
  - **schema**：拒绝 `sources[].synthetic: true` 与 `tenants[].tenant: "*"`（`ci/invalid/` 各一个负例）；非合成数据源必须给出 TLS CA 与 `servername`。
  - **流量矩阵**：增加 `connector-lake → openbao:8203`（专用监听，TLS，SAN 为 OpenBao 的固定 ClusterIP）与 `connector-lake → connectors[].egress`（数据湖地址）；其他连接器到 OpenBao 不通，`connector-lake` 不能访问 `openbao:8200`。
  - **单机生产 compose**：不含 `lake-synthetic`；`connector-lake` 不设置 `LAKE_ALLOW_SYNTHETIC`。
- 2026-11-22 注记（规格 027 实施，步骤 4.8）：4.8 只交付本地 compose（`lake-synthetic`、`connector-lake`、网络 `lake` / `connsecrets`、OpenBao 专用监听）；上一条修订记录中的 Helm 部分（`connectors[]` 的 `lake` 配置、ConfigMap、服务账号、`openbao:8203` 与 NetworkPolicy、副本 1、`statistical` 按名强制、schema 拒绝合成与通配）由 4.6 实施。data-plane 启动时另拒绝未声明 `statistical: true` 与 `l0Tools: ["icd_lookup"]` 的 `lake`（安全审查 M3）。本地 dev-ports 的数据湖转发只绑定 devports 地址；单机生产 compose 不含 dev-ports。
