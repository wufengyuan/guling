---
status: accepted
date: 2026-11-13
related: [NFR-OPS-001]
---

# ADR-0009 本地以 Docker Compose 部署；runtime-host 托管 DSH 进程

## 背景
开发期必须能在本机一键部署。DSH 以 stdio 协议驱动，而 DSH 实例应处于无外网出口的内核网络中。

## 考虑过的方案
1. **runtime-host**：运行时镜像内的小型监管进程，按池管理请求启动 / 停止 DSH 实例进程，经内部认证通道中继 stdio；compose 与 Kubernetes 共用。
2. **server 进程直接 spawn DSH 子进程**：最简单，但 DSH 与 server 同网络，无法隔离出口。

## 决策
选方案 1。compose 网络：edge / app / kernel（internal）/ egress；runtime-host 只在 kernel 网络；server 经 kernel 网络访问 runtime-host。本地开发支持"基础设施在 compose、应用在宿主机热重载"的模式。

## 后果
- 正面：本地即可验证出口隔离；与 Kubernetes Pod 形态一致。
- 负面：多一个中继组件。

## 验证方式
`pnpm stack:up && pnpm stack:smoke`；网络隔离测试。

## 修订（ADR-0043，规格 038，2026-11-16）

- 新增服务 `runtime-dsh-np`、`plugin-runner-t1/t2`（生产 `p1/p2` 在 profile `plugins-production`）、各自的外部监督容器 `*-sup`；新增 internal 网络 `kernel-np`、`plugin-t1/t2/p1/p2`、`plugin-*-sup`、`runtime-dsh-np-sup`（arc42 07）。

## 修订（ADR-0044 / ADR-0046 / ADR-0047，2026-11-17，开发阶段接受）

- 按 [ADR-0044](0044-personal-instances-gvisor-network-boundary.md)、[ADR-0046](0046-data-plugins-and-data-gateway.md)、[ADR-0047](0047-plugin-markets-review-install-scope-supply-chain.md)"对既有 ADR 的修订"写入。原决策正文保留供追溯；新决策随步骤 9.1、9.3、9.6 实施落地，落地前现有实现的行为不变。Linux / 生产形态的前提见上述 ADR 的"前提"一节。
- ADR-0044：新增个人运行时宿主 `runtime-dsh-p-*`（生产类）与 `runtime-dsh-pn-*`（非生产类，承载创作实例），按租户固定、容器内 `runsc` 长驻沙箱、`CHOWN` / `DAC_OVERRIDE` 只给 `runsc`、外部监督进程；按实例每上游一个 Unix 套接字的中继（到上游为 mTLS）；个人实例的沙箱无网络，不接入任何 compose 网络。
- ADR-0046：新增数据插件运行器 `data-plugin-host-*`（按租户固定、容器内 `runsc`、外部监督进程）与每租户的数据源网络；运行器是唯一接入数据源网络的组件。
- ADR-0047：新增只读内部包源 `package-source`，只经运行时宿主的中继可达，不接入 kernel 网络。
- 开发阶段只用 compose（Docker Desktop）；生产形态（Linux 用户命名空间加 Yama，或 Kubernetes 每实例一个 Pod）与按租户数据源网络的宿主出站规则是 ADR-0044 / ADR-0046 记录的前提。

## 注记（规格 044，步骤 9.6 实施，2026-11-21）

- `data-plugin-host-*` 改称 `data-runner-*`（插件运行容器的 `data` 类别，外部监督进程 `data-runner-*-sup`）。
- 新增网络 `data-run-*`（控制，`internal`；运行器只在此监听，server 与 data-plane 只出站，OpenBao 为运行器另开一个 TLS 监听）与 `dsnet-*`（数据源，`internal`；只有运行器与该租户的数据源）；`DATA_ALWAYS_DENY` 由 `tools/stack` 逐个列出除 `dsnet-*` 外的全部 compose 网段。
- isolation profile 另有可控 DNS `ds-dns`、允许清单外的诱饵 `ds-decoy`（`dsnet-t1`）与第二租户的数据源网络 `dsnet-t2` 及其合成数据源（只用于红队；没有第二个运行器）。
