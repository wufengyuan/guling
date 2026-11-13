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
