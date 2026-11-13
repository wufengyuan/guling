---
status: accepted
date: 2026-11-13
related: [NFR-UPG-001, NFR-UPG-002]
---

# ADR-0002 DSH 作为不修改的运行时内核，使用官方 npm 包并锁定版本

## 背景
DSH 提供多智能体编排、子 agent、MCP、模型路由、技能、后台任务、会话事件；未来会持续升级。古灵要求升级时只做少量适配层调整。

## 考虑过的方案
1. **官方 npm 包 `@deepseek-ai/dsh`，精确锁定版本**：升级就是换版本号 + 适配层；不维护分支。
2. **Fork DSH 源码按需修改**：灵活，但每次升级要合并分支，违背首要约束。
3. **只用 DSH 的 Web RPC 远程驱动**：仍需本地部署 DSH，且 RPC 只有实例级 token。

## 决策
选方案 1。当前锁定 `0.2.2-rc.1`（npm `latest`）；`0.2.2-rc.2`（`next`）作为升级演练目标。DSH 只能被 `packages/kernel-dsh` 引用（实验脚本与运行时镜像除外）。不读写 DSH_HOME 内部文件、不解析会话文件格式、不使用 DSH Web 界面与实例 token。

## 后果
- 正面：升级成本可控、可自动化检查。
- 负面：DSH 不支持的能力只能在外部实现或等待官方；需要跟进 DSH 发布节奏（pre-1.0）。

## 验证方式
dependency-cruiser `kernel-isolation` 规则、oxlint `no-restricted-imports`、PreToolUse 钩子；契约测试套件。
