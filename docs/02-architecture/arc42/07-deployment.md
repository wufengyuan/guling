---
status: approved (autonomous, 2026-11-13)
---

# 7 部署视图

## 7.1 网络分区（所有形态一致）

| 网络 | 成员 | 出口 |
|---|---|---|
| edge | 边缘网关（nginx / APISIX）、前端静态资源；第二个监听为 IdP 的独立源（规格 016：本地宿主 `127.0.0.1:${SSO_PORT}`，生产为独立主机名），只放行租户 realm 的授权、登录交互与静态资源路径，转发前去掉古灵 Cookie | 仅对用户（本地 compose：edge 因发布宿主端口保留出站路由，R21 剩余风险，4.6 关闭） |
| app | server、data-plane、model-gateway、基础设施 | 无公网（compose 中为 internal，规格 015；生产以 NetworkPolicy 实现） |
| devports（仅本地） | dev-ports：宿主 127.0.0.1 开发端口 → app 网络上的 postgres / valkey / seaweedfs / openbao（固定目标的 TCP 转发） | 因发布宿主端口保留出站路由（R21 剩余风险）；不进入生产拓扑 |
| connectors | 连接器、data-plane（只出站调用连接器，不在该地址监听） | **无任何出口**（internal）；连接器到不了 server、postgres 与 app 网络上的服务间流量（规格 011） |
| kernel | runtime-host（DSH 实例）、server（只出站驱动 runtime-host，不在 kernel 地址上监听）、data-plane（只有 MCP 工具端口在 kernel 地址上监听）、model-gateway（只有模型端口在 kernel 地址 172.30.20.40 上监听） | **无任何出口**（internal） |
| egress | 仅 model-gateway | 本地推理资源、云端大模型 |
| sso（规格 016） | keycloak（172.30.40.10，只在 profile `sso` 启用时运行）、edge（入站转发到 keycloak 的白名单路径）、server（只出站：发现、令牌、JWKS 的后端通道，不在该地址监听） | **无任何出口**（internal）；keycloak 接触不到 app 网络上的数据库、缓存、OpenBao 与内部接口 |

这保证"整张图只有一条线跨出私有域"可以被网络层验证。

## 7.2 本地 / 单机：Docker Compose

`deploy/compose/docker-compose.yml`。默认 core 配置：edge、server、migrate（一次性）、runtime-dsh（runtime-host + DSH）、postgres（pgvector）、valkey、seaweedfs、openbao；步骤 3.1 起加入 data-plane；步骤 3.4 起加入模型网关：`model-gateway`（kernel 172.30.20.40 监听；app 172.30.10.60 与 egress 只出站），脚本化模型 `sim-model` 改在 app 网络（172.30.10.50），作为网关的本地后端，kernel 网络访问不到它；共享的宿主模型密钥移除，模型凭据按实例铸造（`model_token_key` 只给 server 与网关，ADR-0020）。步骤 3.6 起 app 网络为 internal，开发端口由 dev-ports 转发（基础设施模式：`pnpm stack:up postgres valkey seaweedfs openbao dev-ports`），冒烟逐容器探测外网并校验每个容器只接入其允许的网络：除模型网关外不可达，edge、dev-ports 因发布宿主端口保留出站路由（R21 剩余风险，4.6 关闭）。步骤 3.2 起加入合成临床数据连接器 `connector-synthetic`（内部网络 `connectors`，172.30.30.40；data-plane 在该网络的地址为 172.30.30.30）。工作目录卷 `/data/ws`：server 读写、运行时只读。edge 镜像（`deploy/docker/edge.Dockerfile`）在构建时打包 Web 应用（工作台与管理控制台）静态资源，与 `/api` 同源；哈希命名的资源长缓存，`index.html` 不缓存。步骤 3.1 起 `guling` 工具挂载由 data-plane 提供（规格 010）：服务之间一律用固定地址（edge 172.30.10.10、server 172.30.10.20、data-plane 172.30.10.30 / 172.30.20.30，在 ipam `ip_range` 动态范围之外），每个监听端口只绑定一个网络的地址（ADR-0018，消除 R13）；server 与 data-plane 之间以 Ed25519 服务令牌认证，密钥由 `pnpm stack:up` 生成一次并保留。密钥以 compose secrets 文件挂载；实体句柄主密钥 `handle_master_key`（步骤 3.3，规格 012）只挂载给 data-plane，本地以 `deploy/compose/.env` 的 `HANDLE_MASTER_KEY` 为唯一备份（不存在才生成、永不覆盖）。步骤 4.1 起 profile `sso`（规格 016，`COMPOSE_PROFILES=sso pnpm stack:up`）加入演示 IdP keycloak（`quay.io/keycloak/keycloak:26.4.7`、`start-dev`、只接 internal 网络 `sso`，172.30.40.10，无 `master` 管理员），edge 增加第二个监听 8081 作为 IdP 的独立源（宿主 `127.0.0.1:${SSO_PORT:-18081}`，浏览器以 `http://localhost:${SSO_PORT}` 访问，与工作台 `http://127.0.0.1:${EDGE_PORT}` 跨站），server 经 `sso` 网络访问后端通道；演示 realm 与 OIDC 密钥由 `pnpm stack:up` 按 `.env` 生成，密钥只挂载给 server。其余可选 profile：`kb`（文档解析与知识入库）、`obs`（可观测）、`sandbox`（代码执行）。本地模型使用宿主机 Ollama，经 model-gateway 的 egress 网络访问。

## 7.3 Kubernetes

Helm chart（`deploy/helm/guling`）：同样的部署单元；runtime-host 以每实例一个 Pod 运行，DSH_HOME 用持久卷；NetworkPolicy 实现 7.1 的分区；数据库主从由客户方案或 CloudNativePG 提供。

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
