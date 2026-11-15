---
status: approved (autonomous, 2026-11-15)
spec: 025-production-deployment
requirements: [REQ-OPS-002, REQ-EGR-001, NFR-SEC-001, NFR-PRIV-002, NFR-PERF-002, REQ-OPS-001, REQ-OPS-004, REQ-TEN-003, REQ-SES-009, REQ-AUD-003, NFR-SEC-002, NFR-SEC-003, NFR-SEC-006, NFR-SEC-007]
roadmap-step: 4.6
---

# 生产部署形态：Helm chart、NetworkPolicy 与 k3s，单机生产 compose，`__Host-` Cookie，生产 Keycloak，本地 CI 与静默基准

## 目标

- **REQ-OPS-002**：Helm chart（`deploy/helm/guling`）部署与 compose 相同的单元。
  - NetworkPolicy 实现 arc42 7.1 的网络分区。
  - chart 通过模板与 schema 校验：`helm lint`、JSON Schema、`kubeconform`。
  - 在本机以 k3s 实际部署并验证。
- **REQ-EGR-001 / NFR-PRIV-002（R21 收口）**：
  - Kubernetes：edge 只放行入站，没有出站（除 server 与 Keycloak）。
  - 单机生产 compose：去掉 dev-ports，edge 的出站在 Linux 主机上被实际拦截，并实测。
  - 只有模型网关能出外网。
- **单机生产 compose 覆盖文件**：`deploy/compose/docker-compose.prod.yml`，不含 dev-ports、脚本化模型、合成连接器与一切"仅本地"开关。
- **REQ-TEN-003 / 4.1 安全审查 L4**：古灵会话 Cookie 与 OIDC 状态 Cookie 在安全模式下改用 `__Host-` 前缀，防兄弟主机写入。
- **生产 Keycloak**：以生产模式（`start --optimized`）运行；HTTPS；使用持久的独立 PostgreSQL；不暴露管理控制台。
- **REQ-OPS-004（规格 019 推迟项）**：
  - 生产引导命令 `pnpm secrets:bootstrap`：3/5 Shamir、PGP 加密份额、平台密钥在 OpenBao 内生成、完成后吊销根令牌；此后运维令牌只经 `generate-root` 仪式签发；
  - 单机生产的 AppRole `secret_id` 48 小时内有效、限 40 次，由窄权限签发身份每 12 小时以响应包装投递，重启复用（规格 019 安全审查 I3）；secret 文件属主与容器用户一致（规格 019 安全审查 I1）；
  - Kubernetes 中以 OpenBao Kubernetes 认证代替 AppRole，策略不变。
- **NFR-SEC-001**：本地 CI 脚本 `pnpm ci:local` 运行检查、契约、隔离套件与冒烟。隔离套件使用一次性的独立数据库，不与运行中的本地栈共用。
- **NFR-PERF-002**：在静默环境复测 `pnpm bench:pep` 的默认、`handles` 与 `break-glass` 场景。同时复测出域检查与注入检查的计时测试。结果按固定格式记录。
- **R12 扩展（规格 020）**：DSH 运行时状态目录只放在内存（tmpfs / 内存型 `emptyDir`），对话原文不落盘。
- **R26（规格 018）**：运行时池按实例年龄回收，实例存活时间严格低于最短会话保留期（186 天）。
- **REQ-AUD-003 部署（规格 018）**：archiver 在 Kubernetes 中以 CronJob 调用 `--once`。

决策见 [ADR-0030](../../docs/02-architecture/adr/0030-kubernetes-and-single-host-production.md)。

**前置**：

- 步骤 4.3a（规格 019）已合入。Helm values 与 compose 覆盖文件按规格 019 的目标状态设计：OpenBao 生产形态、按服务身份与策略、服务专用数据库角色、`pg_hba`。
- 4.3b、4.3c、4.4、4.10、4.11 不是前置。它们各自引入的配置项见设计"其他规格的部署需求"；先合入者先接入 chart，后合入者在其步骤内补齐 chart 与 compose 覆盖文件，并由 `pnpm chart:check` 把关。

## 推迟项台账（4.6 的范围决定）

以下逐条列出路线图 4.6 行与各规格、风险登记、进展日志中指向 4.6 的条目，以及本规格对它的处置。"新 4.12"指本规格新增的步骤"服务间与数据库传输加密"（NFR-SEC-007，已在本次修订中写入路线图，状态 todo）。

| # | 条目 | 来源 | 处置 | 理由 |
|---|---|---|---|---|
| 1 | Helm chart、NetworkPolicy、k3s | 路线图、REQ-OPS-002 | **4.6** | 本步主体 |
| 2 | edge / dev-ports 出站关闭（Linux 关闭 masquerade 并实测；k8s 只放行入站），R21 | 路线图、规格 015、R21 | **4.6**；另需 Linux 实机复测，归 **4.9** | Linux 机制在 Docker-in-Docker 中实测（AC8）；本机为 macOS，试点 Linux 主机的复测属于 4.9 安全验收 |
| 3 | 单机生产 compose 覆盖文件（不含 dev-ports；`pg_hba` 去掉 dev-ports 两行） | 路线图、规格 015、规格 019 设计 | **4.6** | — |
| 4 | `__Host-` Cookie | 路线图、规格 016、进展日志 | **4.6** | — |
| 5 | 生产 Keycloak（TLS、持久数据库） | 路线图、规格 016、规格 019 设计 | **4.6**；高可用 → **8.3** | — |
| 6 | CI 运行隔离套件与冒烟（独立数据库） | 路线图、规格 015 | **4.6** | — |
| 7 | 静默环境复测 `bench:pep`（默认、`handles`、`break-glass`） | 路线图、规格 010 / 012 / 017 / 023、进展日志 | **4.6**；本机得不到静默窗口时 → **4.9**（试点主机） | 不放宽阈值 |
| 8 | 出域检查与注入检查计时测试的静默复测 | 进展日志（4.5） | **4.6**，与 7 同一次运行 | — |
| 9 | DSH 运行时状态目录明文（R12 扩展） | 规格 020、ADR-0025、进展日志 | **4.6**：状态目录只在内存 | 不碰 DSH 内部也能做到 |
| 10 | 内核侧会话副本：运行时池回收（R26） | 规格 018、ADR-0023 | **4.6** | 运行时池的通用逻辑，与内核无关 |
| 11 | archiver 的 CronJob 形态 | 规格 018、ADR-0023 | **4.6** | — |
| 12 | 生产引导 `pnpm secrets:bootstrap` | 规格 019 设计修订记录 | **4.6** | 部署工具的一部分 |
| 13 | Kubernetes 认证替换 AppRole | 规格 019、ADR-0024、拆分说明 | **4.6** | — |
| 13a | 生产 AppRole `secret_id` 的有效期与使用次数（I3） | 规格 019 设计修订记录（安全审查 I3）、路线图 4.6 行 | **4.6**（AC7） | — |
| 13b | Linux 主机上 compose `secrets` 文件属主与容器用户一致（I1） | 规格 019 设计修订记录（安全审查 I1） | **4.6**（AC7） | — |
| 14 | 两个 server 副本（AppRole 列出全部地址） | 规格 019 | → **7.1** | 本步全部应用服务固定 1 个副本（schema 强制） |
| 15 | 多副本：待办推送扇出、句柄显示预算、监督缓存与别名密钥、执行者台账 | 规格 017、023、022 / ADR-0027、024 | → **7.1** | 同上；7.1 已含多副本的执行者粘滞 |
| 16 | 每实例一个 Pod（R11、R16、ADR-0014 工作目录可读、规格 004 网络身份校验） | R11、R16、ADR-0014、ADR-0020、规格 003 / 004 / 019 | → **7.1**（NFR-SEC-001；按模型分实例为 REQ-KER-003） | 需要新增有权创建 Pod 的启动器组件，并改动运行时池与启动计划的投递，与 7.1 的自动扩缩、按模型分实例共用同一套机制。试点期间的约束：一套部署一个租户（规格 003 的默认值），写入 R11 |
| 17 | 服务令牌明文与服务之间 mTLS、数据库连接 TLS 与 SCRAM 通道绑定、运行时主机共享密钥改 mTLS、TLS 客户端证书认证的重新评估（R17） | R17、规格 010 / 019、ADR-0018 / 0024 | 本步做网络层部分（NetworkPolicy、全部 Pod 无 `NET_RAW`、4.12 之前只允许单节点）；传输加密 → **新 4.12**（NFR-SEC-007，已写入路线图） | 证书签发、轮换与每个客户端的接线是独立的大块工作；4.12 是任何使用真实数据的试点的硬前置 |
| 18 | 国密 TLS / TLCP | 规格 021、ADR-0026 | → **8.2** | 信创适配 |
| 19 | 网关可读全部租户模型密钥（R38） | R38 | → **7.1** | 按租户的网关实例属于多租户扩展；试点一套部署一个租户，影响面限于本租户 |
| 20 | 宿主明文密钥文件（R40） | R40 | **4.6** 部分：Kubernetes 中除持久卷与 edge 的 TLS Secret 外无宿主文件；单机 compose 仍为剩余风险 | 见设计"密钥" |
| 21 | 生产对象存储与拓扑（R24） | R24 | **4.6**：chart 支持外部对象锁存储并给出建议；宿主 root 的威胁仍为剩余风险 | — |
| 22 | 生产推理硬件的选型与部署 | 规格 022 | 配置面（后端清单、出站白名单）**4.6**；硬件选型 → **4.9** | 依赖试点现场 |
| 23 | 回填（规格 020）在 Kubernetes 中的形态 | 规格 020 | **不做** | 新装部署从第一条迁移起即为密文，不需要回填；存量 compose 部署照旧用 compose 回填 |

## 用户故事

- 作为运维人员，我用一个 values 文件与 `helm` 在客户的 Kubernetes 上部署古灵。写错字段或违反安全约束的配置在模板阶段就被 schema 拒绝。
- 作为安全负责人，我要求网络层证明"只有模型网关能出外网"：Kubernetes 用 NetworkPolicy；单机部署用主机防火墙规则；两者都有可重复的网络测试与记录。
- 作为单机试点的运维人员，我用一个覆盖文件启动生产形态的 compose。它不暴露数据库端口，不含演示组件，Cookie 与 OIDC 都要求 HTTPS。
- 作为医院的身份管理员，我在生产模式的 Keycloak 中对接院内目录服务。Keycloak 的数据在独立数据库中持久保存；管理控制台不对外暴露。
- 作为开发者，我在本机运行一个命令完成 CI：它在一次性的独立环境中跑隔离套件与冒烟，不影响我正在用的本地栈。
- 作为评审者，我能在进展日志与结果文件中看到一次有效的静默环境基准：环境条件、负载采样、每次运行的数值与判定。

## 验收标准

- **AC1 chart 结构与 values schema（REQ-OPS-002、REQ-OPS-004、REQ-EGR-001）**：
  - `deploy/helm/guling` 部署的单元与 compose 相同：edge、server、data-plane、model-gateway、每个 DSH 版本一个 runtime、archiver（CronJob）、migrate（Job）、postgres、openbao、seaweedfs、keycloak 与 keycloak-db（`sso.enabled`）。
    - 仅本地的 sim-model 与合成连接器只在 `profile: local` 下渲染。
    - valkey 不部署：目前没有服务使用它。
  - `values.schema.json`：
    - 每个对象都设 `additionalProperties: false`；
    - server、data-plane、model-gateway、每个 runtime 的副本数固定为 1；
    - 不能关闭 NetworkPolicy；
    - 出站白名单（模型网关、连接器、Keycloak 目录联邦、外部对象存储）不得含 `/0`，不得落在 `127.0.0.0/8` 与 `169.254.0.0/16`，不得与 Pod 网段、服务网段、API server 地址重叠（安全审查 M2）；
    - `profile: production` 时：全部镜像（含 `runtime.versions[].image`、`connectors[].image`）必须按摘要锁定；不得启用 sim-model 与合成连接器；必须配置主机名与 edge TLS；
    - 没有任何类似密钥的字段（外部对象存储的访问密钥存于 OpenBao，安全审查 M4）；
    - 新 4.12 之前 `cluster.multiNode` 为 false，或为 true 且声明了 CNI 加密（安全审查 M3）；
    - 实例回收的停止天数 ≤ 180。
  - 每条约束都有负例：违反即 `helm template` 失败（AC2）。
  - 安全上下文写死在模板中，values 不暴露：
    - Pod Security Standard `restricted`：非 root、`drop: [ALL]`、`allowPrivilegeEscalation: false`、seccomp `RuntimeDefault`、只读根文件系统；
    - 不挂载默认服务账号令牌；
    - 无 `hostNetwork`、`hostPath`、`hostPort`；
    - 每个容器都有资源上限。
- **AC2 模板与 schema 校验（`pnpm chart:check`）**：
  - `helm lint --strict` 与 `helm template` 用两个 values 文件运行：`values-k3s-local.yaml` 与 `ci/production-example.yaml`。
  - `kubeconform -strict` 按目标 Kubernetes 版本校验渲染结果。
  - 负例目录 `deploy/helm/guling/ci/invalid/*.yaml` 中每个文件都必须渲染失败，且错误信息与预期一致。
  - 渲染结果的策略检查（`tools/chart-check`）：
    - 没有任何 `Secret` 对象；
    - 每个工作负载有对应的 NetworkPolicy；命名空间有默认拒绝策略；
    - 除设计列出的例外（模型网关后端、OpenBao → API server、外部对象存储、Keycloak 目录联邦）外，没有指向集群外地址的出站规则；
    - AC1 的安全上下文逐项满足。
  - 工具全部以锁定摘要的容器镜像运行，不做全局安装（设计"工具与版本"）。
  - **摘要锁定**：chart（含运行时、连接器、初始化容器）、compose 文件、Dockerfile 的 `FROM`、k3s 系统镜像、工具与调试镜像中的每个第三方镜像都按摘要锁定；任何未锁定的引用使测试失败（安全审查 M5）。摘要由 T001 在首次使用前全部填入。
  - `tools/chart-check` 的单测以 YAML 夹具运行，不依赖 Docker，进入 `pnpm test`。
- **AC3 本地 k3s 部署与功能冒烟（REQ-OPS-002、REQ-AUD-003、NFR-SEC-003）**：
  - `pnpm k3s:up` 在本机 Docker 中以 compose 项目 `guling-k3s` 运行官方 k3s 镜像，不安装 k3d 或任何全局工具。
  - 镜像从本机 Docker 导入 k3s，不重复下载。
  - `pnpm k8s:deploy --env k3s-local` 分阶段安装：基础设施 → OpenBao 引导 → 迁移 → 应用。
  - **安装前检查，失败即拒绝**（每次安装与升级都执行）：
    - RBAC：除 cluster-admin、内置控制器与 values 中登记的部署身份外，没有主体能在 `guling` 命名空间创建 Pod 或工作负载、申请服务账号令牌或附加临时容器（安全审查 H1）；
    - 节点数：4.12 之前为 1，或已声明 CNI 加密（M3）；
    - 交换：节点交换容量为 0，或已声明加密（安全审查低项）；
    - NetworkPolicy 生效。
  - `pnpm k8s:smoke` 全部通过：
    - 经 edge 的 HTTPS 口令登录，Cookie 为 `__Host-guling_session`；
    - 建会话；
    - 真实 DSH 经数据平面调用工具；
    - 审批；
    - 经生产模式 Keycloak 的 SSO 登录，状态 Cookie 为 `__Host-guling_oidc`；
    - 模型网关经目录项与 `key_ref` 调用后端；
    - 由 archiver CronJob 派生一次任务，生成检查点并写入对象锁归档；
    - 封存 OpenBao 后，server、data-plane、网关在 10 秒内退出（不再就绪）；解封后恢复。
- **AC4 NetworkPolicy 与网络测试（REQ-EGR-001、NFR-PRIV-002、R21 Kubernetes 部分）**：
  - 命名空间默认拒绝全部入站与出站。每个组件只放行设计"流量矩阵"中的流量（对端组件、端口）。
  - 不依赖集群 DNS：服务之间使用固定 ClusterIP；只有模型网关在 `modelGateway.dns: true` 时可访问 kube-dns。
  - `pnpm k8s:netcheck` 对每个工作负载 Pod 附加临时调试容器，执行以下探测：
    - 矩阵中的每条允许流量连接成功；
    - 每个 Pod 到其余每个组件端口的连接全部失败（逐对穷举）；
    - 每个 Pod 对外部探测目标（TCP 与外部域名解析）全部失败；例外是模型网关，它对白名单内的探测目标必须成功（对照）；
    - 不带任何组件标签的探测 Pod 什么都连不上；
    - edge 只能访问 server 8080 与 Keycloak 8443；
    - 元数据地址 `169.254.169.254`、各节点的 kubelet `:10250`、API server（`10.43.0.1:443` 与节点 `:6443`）对每个 Pod 都不可达，唯一例外是 OpenBao 到 API server（安全审查 M2）；
    - 节点与 `hostNetwork` Pod 伪造的 `X-Forwarded-For` 不被 server 采信（安全审查低项）。
  - 探测用的临时容器不带 `--target`、不挂载任何卷：只共享目标 Pod 的网络，看不到它的进程与令牌（安全审查 H1）。
  - 流量矩阵与 compose 网络成员关系由单测交叉核对：Kubernetes 中允许的每条流量，在 compose 中也必须可达（共享网络且对端在该网络地址监听）。
- **AC5 密钥与 Pod 身份（REQ-OPS-004、NFR-SEC-002、NFR-SEC-003）**：
  - server、data-plane、model-gateway、archiver 以 OpenBao Kubernetes 认证登录：
    - 每个组件一个服务账号与一个 OpenBao 角色；
    - 角色绑定服务账号名、命名空间与受众 `openbao`；
    - 投射令牌有效期 600 秒，只挂载进需要登录的容器；
    - OpenBao 令牌 TTL 与续期沿用规格 019；策略文件与 compose 完全相同。
  - Kubernetes 中**不保存业务密钥**。只有四个有记录的例外（理由见设计第 6 节）：
    1. edge 对外主机名的 TLS 证书与私钥（`kubernetes.io/tls` Secret，由运维或客户的证书管理工具提供）；
    2. 数据库所有者口令的临时 Secret：只在安装与迁移窗口内存在，由部署工具创建并在窗口结束时删除；
    3. server ↔ runtime-host 的共享密钥：kernel 分区不得访问 OpenBao，新 4.12 以 mTLS 取代它；
    4. Helm 的发布记录 `sh.helm.release.v1.*`：内含渲染结果与 values，而 values 中没有密钥字段；`k8s:smoke` 以全部秘密值扫描它，出现 0 次（安全审查 M4）。
  - **创建 Pod 即可冒充服务**（安全审查 H1）：除 AC3 的安装前 RBAC 检查外，CronJob `openbao-login-check` 每 5 分钟核对 OpenBao 审计日志中的登录与当前工作负载的 Pod 名和 UID，不符即告警 `openbao.login-unexpected-pod`。Pod 声明取自投射令牌：Kubernetes 认证能带出时用它，否则改用 JWT 认证的 `bound_claims` 与 `claim_mappings`（T001 决定）。
  - Secret 静态加密：k3s 以 `--secrets-encryption` 启动；客户集群须配置静态加密（安装前检查项）。
  - SeaweedFS 与 Keycloak 不是 OpenBao 客户端，它们需要的证书、JWT 密钥与数据库口令由同一 Pod 的初始化容器取得：初始化容器使用 **server 镜像**（入口 `render-secrets-main.ts`，复用 `packages/secrets` 客户端），以 Kubernetes 认证登录，把内容写入内存型 `emptyDir`。
  - 测试：
    - 以 data-plane 的投射令牌登录 server 的角色被拒；
    - 受众不符的令牌被拒；
    - 删除 Pod 后，它的投射令牌不能再登录（TokenReview）；
    - 渲染结果中没有 `Secret` 对象；集群中除上述四个例外外没有古灵的 Secret（`k8s:smoke` 检查）；
    - 一个带 server 服务账号、不属于任何工作负载的裸 Pod 登录 OpenBao 后，5 分钟内出现告警。
- **AC6 生产引导 `pnpm secrets:bootstrap`（规格 019 推迟项）**：
  - 目标为 `--target compose` 或 `--target k8s`，两者执行同一套步骤。
  - **初始化**：5 份、阈值 3，`-pgp-keys` 以 5 位保管人的公钥加密各自的份额；初始根令牌以 `-root-token-pgp-key` 加密。
  - **解封**：每位保管人执行 `pnpm secrets:unseal`，经标准输入输入自己的份额。
  - **配置**：与本地引导相同（规格 019 设计"启动顺序"第 7–15 步），差别如下：
    - 随机类平台密钥以 `sys/tools/random` 在 OpenBao 容器内生成，并在同一容器内经管道写入 KV；
    - 需要密钥对的值（服务令牌 Ed25519 私钥）在不联网的一次性容器内生成，经管道写入；
    - 秘密值从不写入宿主文件、命令行参数或环境变量（规格 019 AC11 的进程表测试覆盖本命令）。
  - **收尾**：吊销根令牌；打印所有者口令的离线保管提示；写安装记录（只含非秘密的访问器与公钥指纹）。
  - **令牌只经标准输入**（安全审查 M1）：根令牌与运维令牌只从标准输入读入，不读宿主文件，没有 `--token-file` 参数。
  - **运维令牌**（`pnpm secrets:ops-token`）：以 `generate-root` 仪式（至少 3 位份额保管人）取得临时根令牌，立即签发 `guling-ops` 策略、15 分钟、限次的孤儿令牌，随即吊销临时根令牌。每次仪式写记录并记 `secrets.ceremony` 日志。证书续期、运行时主机 Secret 的创建、轮换与策略变更都使用它；单机生产的日常 `secret_id` 投递使用签发身份，不需要仪式（AC7）。
  - **幂等**：已初始化即跳过初始化；已有值永不覆盖。
  - **测试**：
    - 单测覆盖参数构造与步骤顺序（假 Bao）；
    - k3s 中以测试 PGP 密钥完整执行一次 3/5 仪式；
    - 引导后根令牌不可用（`lookup-self` 403）；
    - 运维令牌仪式之后临时根令牌不可用，运维令牌 15 分钟后失效。
- **AC7 单机生产 compose 覆盖文件（REQ-OPS-001、REQ-OPS-004、REQ-EGR-001）**：
  - 以 `docker compose -f docker-compose.yml -f docker-compose.prod.yml` 启动，入口为 `pnpm stack:up --prod`。
  - 覆盖文件本身不含任何秘密。
  - 静态测试（解析 `docker compose config` 的输出）断言：
    - 不含 dev-ports、sim-model、合成连接器、valkey 与演示 realm；
    - 任何服务都没有 `GULING_ALLOW_*`；
    - `COOKIE_SECURE=true`；全部 Node 服务的 `NODE_ENV=production`；
    - 只有 edge 发布端口（443）；
    - `pg_hba` 为生产文件，不含 dev-ports 地址；
    - edge 网络带固定网桥名并关闭 masquerade；
    - runtime 的实例目录为 tmpfs；
    - Keycloak 为生产服务；
    - 每个读取 secret 的服务都写明数字 `user:`，且部署工具的属主表覆盖它的全部 secret 文件。
  - **AppRole `secret_id`（安全审查 H2，关闭规格 019 安全审查 I3）**：
    - 生产服务角色 `secret_id_ttl=48h`、`secret_id_num_uses=40`，仍绑定服务容器的 /32 地址；令牌参数沿用规格 019；
    - 签发身份 `guling-issuer`（AppRole）：策略只允许为服务角色签发 `secret_id`，且必须带响应包装（`min_wrapping_ttl` / `max_wrapping_ttl`），不能读 KV、不能签发令牌、不能触碰其他角色或放宽地址绑定；绑定一次性服务 `secret-issuer` 的固定地址；它的 `secret_id` 是宿主上唯一的长期凭据，以 root、0400 保存；
    - 投递：`secret-issuer` 把包装令牌写入宿主 tmpfs `/run/guling/approle/<服务>/`；服务在容器内解包，`secret_id` 只在宿主 tmpfs 与进程内存中，不落盘；
    - 容器在有效期与次数内重启直接复用，无需人工；宿主定时器每天以签发身份运行 `secrets:renew approle` 投递新的包装令牌；仪式只用于引导、解封与策略变更；
    - OpenBao 审计日志记录每次签发；签发不在定时运行窗口内或来自非预期地址即告警；
    - 剩余风险 R45：宿主 root 被攻破即可签发新的服务 `secret_id`，但只能从服务的固定地址使用（等同宿主已被攻破）；
    - 测试：签发身份的策略边界、包装投递、重启复用、超过有效期后拒绝、窗口外签发告警。
  - **secret 文件属主（关闭规格 019 安全审查 I1）**：Linux 主机上，每个 compose secret 文件的属主为使用它的服务的容器用户，权限 0400；两个 uid 不同的服务不共用同一文件。在 Docker-in-Docker（真实的 Linux 绑定挂载语义）中验证：服务能读自己的文件，其他 uid 读取失败。
  - **交换分区**：`stack:up --prod` 发现启用了未加密的交换即拒绝启动。
  - 动态测试：在本机以项目名 `guling-prodtest`、本地测试 CA 与 `secrets:bootstrap` 启动，`pnpm stack:smoke --prod` 通过。该子集不依赖 dev-ports：HTTPS 登录与 `__Host-` Cookie、会话与工具调用、SSO、archiver、拓扑与逐容器外网探测。
- **AC8 R21：Linux 主机上封闭 edge 出站（实测）**：
  - 机制：edge 网络使用固定网桥名 `gl-edge`，并关闭 masquerade。主机以 `deploy/compose/prod/egress-lock.sh` 设置两条规则（IPv4 与 IPv6）：
    - `DOCKER-USER` 链中丢弃从 `gl-edge` 发起、去往其他接口的新连接；
    - `INPUT` 链中丢弃从 `gl-edge` 发往宿主本机（含网桥网关地址）的新连接（安全审查 H3）。
  - 该脚本幂等。systemd 单元 `Before=docker.service`，在 Docker 启动前创建链与规则；定时器每 30 秒核对一次，规则缺失即停止 edge 并告警、恢复规则。运维文档说明 `firewalld` / `ufw` 重载的影响与持久化写法。
  - 在 Docker-in-Docker（真实的 Linux Docker Engine 与 iptables）中按设计"R21 测量步骤"实测三种配置：
    - A：默认；
    - B：只关闭 masquerade；
    - C：关闭 masquerade 并加规则。
  - 判定（C）：
    - edge 对外部 TCP、UDP 53、ICMP 与外部域名解析全部失败；
    - 对 app 网络上的 server 地址与 sso 网络上的 Keycloak 地址连接成功；
    - 发布端口从"外部客户端"可达；
    - `compose down` / `up` 之后规则仍然生效；
    - edge 访问网桥网关地址上的 DNS（53）、22 与 Docker API 端口全部失败；去掉 `INPUT` 规则（对照）后至少 53 端口可达；
    - 清空 `DOCKER-USER`（模拟防火墙重载）后，核对任务停止 edge 并恢复规则；
    - 先于 dockerd 创建的链与规则在 dockerd 启动后保留并生效。
  - B 的结果如实记录。若 B 也能拦住出站，仍保留规则：masquerade 的效果取决于上游路由，不能作为唯一控制。
  - 结果写入 `experiments/results/r21-linux.json`。
  - 生产冒烟在 `--prod` 下把 edge 的外网探测由"剩余风险"改为"必须失败"。Docker Desktop 上无法施加该规则，该项记为跳过并注明原因。
- **AC9 `__Host-` Cookie（REQ-TEN-003）**：
  - `COOKIE_SECURE=true` 时：
    - 会话 Cookie 名为 `__Host-guling_session`；
    - OIDC 状态 Cookie 名为 `__Host-guling_oidc`，`Path` 由回调路径改为 `/`；
    - 两者都带 `Secure`、`Path=/`，且没有 `Domain`；
    - 其余属性不变（会话 `HttpOnly`、`SameSite=Strict`；状态 `HttpOnly`、`SameSite=Lax`、`Max-Age=600`、加密）。
  - `COOKIE_SECURE=false`（仅本地 HTTP）沿用无前缀的名称；状态 Cookie 同样改为 `Path=/`。
  - **只认当前模式的名称**：安全模式下请求只带旧名 `guling_session` 时一律按未登录处理（401），不回退读取旧名。
  - **清理旧 Cookie**：安全模式下，请求中带旧名 Cookie 时，响应以 `Max-Age=0; Path=<原路径>; Secure` 清除旧名，原路径即该 Cookie 当初写入时的路径：会话 Cookie 为 `/`；旧状态 Cookie（`guling_oidc`、`__Secure-guling_oidc`）为 `/api/auth/oidc/<租户代码>/callback`，按请求中可识别的租户代码构造。只清除，不读取其值。
  - **升级影响**：已部署的安全模式实例升级后，全部用户需要重新登录一次。旧会话在数据库中按原有效期自然失效，也可由管理员吊销。升级说明写明这一点。
  - edge 对 IdP 源去掉古灵 Cookie 的规则已覆盖 `__Host-` 前缀，以回显桩测试确认。
  - 测试：
    - 单测覆盖名称、属性、拒绝旧名与清除旧名；
    - `k8s:smoke` 在真实 TLS 下核对 `Set-Cookie`；
    - 浏览器端到端的登录用例在 k3s 上运行一次，确认 Chromium 接受并回送 `__Host-` Cookie。
- **AC10 生产 Keycloak（REQ-TEN-003）**：
  - 镜像 `guling-keycloak:26.4.7-<古灵版本>`：以官方 26.4.7 为基础，构建时执行 `kc.sh build`（PostgreSQL、健康检查），运行 `start --optimized`。
  - HTTPS 监听 8443，证书由 OpenBao `pki-internal` 签发，SAN 为其固定地址；HTTP 关闭。
  - `--hostname` 为浏览器可见的 IdP 主机名，后端通道按请求地址；只信任来自 edge 地址的转发头（`proxy-trusted-addresses`）。edge 覆盖而不是追加转发头，拒绝未知的 SNI 与 Host，SNI 与 Host 不一致时返回 421（安全审查低项）。
  - 管理接口（9000）只在 Pod / 容器内可达。
  - 数据库为独立的 `keycloak-db`：PostgreSQL，复用已锁定的 `pgvector/pgvector:0.8.1-pg17` 镜像；持久卷；只接 `sso` 分区；口令来自 OpenBao `platform/keycloak/db`。
  - 不创建常驻管理员：运维以 `kc.sh bootstrap-admin` 建临时管理员，经端口转发配置 realm，完成后删除该管理员（运维文档）。
  - edge 以 HTTPS 转发到 Keycloak，并校验证书（内部 CA）；server 的后端通道同样校验，CA 只交给该客户端，不进全局信任库。
  - 测试：
    - `k8s:smoke` 的 SSO 登录；
    - 重启 keycloak 后 realm、用户与 SSO 绑定仍在（持久）；
    - 以明文 HTTP 访问 8080 失败。
- **AC11 DSH 运行时状态目录只在内存（R12 扩展）与运行时池回收（R26）（REQ-SES-009）**：
  - 运行时的实例根目录在 compose（本地与生产）中为 tmpfs，在 Kubernetes 中为 `medium: Memory` 的 `emptyDir`，大小计入容器内存上限；`dsh-instances` 卷删除。
  - 原地重启与会话恢复照常（契约测试与冒烟 `recoveryCheck`）。
  - 测试：runtime 容器内实例根目录所在的文件系统类型为 `tmpfs`。
  - 交换已关闭或已加密是生产部署的前置检查（AC3、AC7），否则内存页可能被写到磁盘。
  - **运行时池回收**：
    - 实例年龄超过 `RUNTIME_INSTANCE_DRAIN_AFTER_DAYS`（默认 30）即进入排空：不再接收新会话，新会话启动新实例；
    - 超过 `RUNTIME_INSTANCE_STOP_AFTER_DAYS`（默认 60）即停止，仍在其上的会话按现有流程中断并告知，记 `instance.recycled` 告警；
    - 停止天数 > 180 或小于排空天数时，拒绝启动。
  - 测试：单测（可注入时钟）覆盖排空、停止、配置校验与"排空中的实例不接收新会话"；隔离测试以真实数据库覆盖中断与审计。
- **AC12 本地 CI（NFR-SEC-001）**：
  - `pnpm ci:local` 在当前提交的独立 git worktree（`.tmp/ci/wt-<短哈希>`）中依次执行：
    1. `pnpm install --frozen-lockfile`；
    2. `pnpm check`；
    3. `pnpm chart:check`；
    4. `pnpm test:contract`；
    5. 以 compose 项目 `guling-ci`、镜像标签 `ci-<短哈希>` 从干净数据卷运行 `pnpm stack:up`（含 profile `sso`）；
    6. `pnpm test:isolation`，连接 `guling-ci` 的数据库；
    7. `pnpm stack:smoke`；
    8. 加 `--with-k3s` 时，以 CI 自己的 k3s 项目 `guling-ci-k3s` 再执行 AC3 与 AC4；从不使用、也从不删除开发者的 `guling-k3s`。
  - 运行中的本地栈（项目 `guling` 或 `guling-k3s`）存在时拒绝开始，提示先 `pnpm stack:down`：两者共用固定子网与端口。CI 不自动停止它们。
  - 结束时（无论成败）只删除本次运行自己创建的资源：`guling-ci` 项目的容器、网络与卷，标签为 `ci-<短哈希>` 的镜像（按完整名称逐个删除），以及该 worktree。
  - 报告写入 `.tmp/ci/reports/<短哈希>.json`，包括每阶段状态、耗时与用例计数，并打印一行摘要供进展日志引用。
  - `.github/workflows/ci.yml` 改为调用同一脚本，作为参考工作流（见设计"CI"）。
- **AC13 静默环境基准（NFR-PERF-002）**：
  - `pnpm bench:quiet` 按设计"静默基准"执行并写 `experiments/results/quiet-bench-4.6.json`。前置检查、负载采样与有效性判定见设计。
  - 判据（不放宽）：
    - 默认、`handles`、`break-glass` 三个场景各 3 次有效运行，每次 P95 < 20 ms；
    - `break-glass` 与默认场景 P95 之差 ≤ 3 ms；
    - 出域检查与注入检查的计时测试单独运行 3 次、全量 `pnpm test` 1 次，全部通过；
    - 若 4.11 已合入：`handles` 场景 P50 相对同次会话测得的 4.11 前基线增加 ≤ 0.5 ms。
  - 数据库路径为"宿主 → Docker Desktop 端口转发 → dev-ports → postgres"，比生产多一跳，结果是生产的上界；同时记录该路径与容器内的往返时延。
  - 未通过就记为未通过：计时测试在静默环境仍超限即属缺陷，按缺陷修复。
  - 本机在 4.6 期间得不到有效窗口时，记录尝试过程，复测移到 4.9（试点主机）。
- **AC14 文档与登记**：
  - 运维文档新增 Kubernetes 部署与单机生产章节；
  - arc42 7.1 / 7.3 / 7.5 / 7.6、风险 R11、R12、R16、R17、R21、R24、R26、R38、R40、R41 与新增的 R42–R45 按设计"需要同步的文档"更新；
  - 路线图行文（新增 4.12，4.6、4.9、7.1、8.2、8.3 的补充）与 NFR-SEC-007 已在本次修订中写入；实现完成时只更新状态；
  - 完成的定义加入 `pnpm chart:check`（改 chart 时）与 `pnpm ci:local`（合并主干前）。

## 边界情况

- **k3s 与本地栈同时运行**：两者都占用 Docker Desktop 的内存（8 GiB 虚拟机），`pnpm k3s:up` 在 `guling` 项目运行时拒绝开始。
- **NetworkPolicy 未生效**：集群的网络插件不执行 NetworkPolicy（例如某些 flannel 单独部署）时，策略对象存在但不起作用。`k8s:netcheck` 的负例会失败，部署工具在安装后先运行一次网络探测，失败即停止应用阶段（失败即拒绝）。
- **service CIDR 不同**：固定 ClusterIP 必须落在集群的 service CIDR 的静态分配段内，不在时 API server 拒绝创建 Service，安装失败并提示。values 中的 `network.serviceCidr` 只用于校验。
- **edge 主机名与证书不符**：edge 启动时校验证书 SAN 覆盖两个主机名，不符即拒绝启动。
- **OIDC 并发登录**：状态 Cookie 改为 `Path=/` 后，同一浏览器同时发起两个登录（同一或不同租户）时，后发起的覆盖先发起的；先发起的回调因 `state` 不符被拒，并重定向到错误页。这是可接受的代价。
- **旧 Cookie 被兄弟主机重新写入**：服务端不读取旧名，写入无效。
- **`DOCKER-USER` 不存在**：例如 Docker 使用 nftables 防火墙后端。`egress-lock.sh` 检测到后拒绝并退出非零；生产冒烟因 edge 能出网而失败（失败即拒绝）。
- **主机重启**：systemd 单元在 `docker.service` 之后重放规则；规则缺失时生产冒烟失败。
- **内存型状态目录写满**：DSH 写入失败，实例按崩溃处理（原地重启、崩溃预算）；大小由 values 与 compose 配置，默认值按 T001 实测设定。
- **CronJob 与上一轮重叠**：`concurrencyPolicy: Forbid`；同一租户另有会话级咨询锁（ADR-0023）。
- **静默窗口中途被打破**：任一负载采样超过上限即作废该次运行并重跑，不计入结果。
- **包装令牌被抢先解包**：服务记 `secrets.unwrap-failed` 告警（可能是投递路径被拦截）；仍有未过期的 `secret_id` 时继续使用，否则拒绝启动。
- **服务停机超过 48 小时**：`secret_id` 过期，启动被拒；运维以签发身份执行 `secrets:renew approle --prod` 后再启动，不需要仪式。
- **防火墙重载清空规则**：最长 30 秒内核对任务停止 edge；edge 不会自动恢复，须运维确认后重新启动。

## 不做

- **服务之间 mTLS、数据库连接 TLS 与 SCRAM 通道绑定、运行时主机共享密钥改 mTLS、TLS 客户端证书认证的重新评估（R17）**：新增步骤 **4.12**（∥，NFR-SEC-007，已写入路线图）。它是任何使用真实数据的试点的硬前置。本步做网络层部分：NetworkPolicy；全部 Pod `drop: [ALL]`，因此无 `NET_RAW`；4.12 之前只允许单节点或 CNI 加密。
- **每实例一个 Pod、按实例的网络身份校验（R11、R16）**：7.1（NFR-SEC-001）。试点约束为一套部署一个租户。
- **多副本**（server、data-plane、网关、运行时）与 valkey 扇出：7.1。
- **按租户的网关实例（R38）**：7.1。
- **高可用**（OpenBao、PostgreSQL 主从与时间点恢复、Keycloak 集群）：8.3。
- **国密 TLS / TLCP**：8.2。
- **离线安装包与私有镜像仓库同步**：8.1。chart 预留 `global.imageRegistry`。
- **operator**（CloudNativePG、OpenBao 注入器、cert-manager）：不引入，见设计"被否决的更简单方案"。客户自带的数据库与证书工具可以通过 values 接入。
- **托管 CI 服务**：不使用，见设计"CI"。
- **回填在 Kubernetes 中的形态**：见推迟项台账第 23 条。
- **任何宿主范围的 Docker 清理**（`docker system prune`、`docker volume prune`、`docker image prune -a` 等）：本步的全部工具与说明只删除本项目自己命名的资源。

## 修订记录

- 2026-11-15 初稿（draft）。
- 2026-11-15 按文档审查（10 条）与安全审查（3 高 5 中 4 低）修订，明细见设计的修订记录。要点：风险编号对齐登记册（R38、R40、R41，新增 R42–R44）；新增 NFR-SEC-007 与路线图 4.12；台账加入规格 019 的 I1、I3；AC3 的安装前检查（RBAC、节点数、交换）；AC5 的四个 Secret 例外、server 镜像的初始化容器与登录核对；AC6 的运维令牌仪式；AC7 的 `secret_id` 投递与 secret 文件属主；AC8 的 `INPUT` 规则、先于 Docker 的单元与定时核对；AC9 按原路径清除旧 Cookie；AC10 的转发头信任；摘要锁定的硬闸门。
- 2026-11-15 H2 按协调者决定再修订：窄权限签发身份 `guling-issuer` 按日投递带包装的服务 `secret_id`（24 小时、20 次），重启复用，不再需要仪式；新增 R45（AC7，设计第 9 节）。
