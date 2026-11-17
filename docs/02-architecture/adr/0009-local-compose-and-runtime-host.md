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
