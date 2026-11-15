---
status: accepted
date: 2026-11-13
related: [NFR-PRIV-001, NFR-SEC-001]
---

# ADR-0006 模块化单体 + 三类独立进程边界

## 背景
控制面有 12 个模块，共用数据库；私有化客户运维能力有限。

## 考虑过的方案
1. **模块化单体（apps/server）+ 必要的独立进程**：data-plane（权限执行点）、model-gateway（唯一外网出口）、runtime-host（DSH 内核）。
2. **按模块拆微服务**：独立扩缩，但部署与运维成本高。
3. **全部一个进程**：最简单，但出口与权限执行点无法用网络策略隔离。

## 决策
选方案 1。模块边界由 dependency-cruiser 强制；网络按 edge / app / kernel / egress 分区，只有 model-gateway 接入 egress。

## 后果
- 正面：部署简单；关键安全边界可在网络层验证。
- 负面：server 内模块需自律，靠规则与审查维持边界。

## 验证方式
依赖规则；compose 网络测试：runtime 容器无法访问外网与数据源。

## 补充（2026-11-15，ADR-0023）

增加第四类独立进程 **archiver**（步骤 4.5，规格 018）：沿用 server 镜像、换启动命令（`node src/archiver-main.ts`），负责签名检查点、WORM 归档、对账与会话保留期清理。独立的理由与前三类相同——把签名私钥、归档写凭据、专用数据库角色 `guling_archiver` 与清理权限放在面向用户的进程之外，并能在网络层验证：它不监听任何端口，只接 app（数据库）与新的 internal 网络 `archive`（对象存储），无外网。网络分区随之增加 `archive`；对象存储 SeaweedFS 移出 app 网络。
