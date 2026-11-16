---
status: accepted
date: 2026-11-13
related: [NFR-UPG-001, NFR-UPG-002, NFR-UPG-003]
---

# ADR-0004 内核端口 + 版本化方言适配器

## 背景
DSH 处于 pre-1.0 快速迭代期。业务代码若直接调用 DSH 协议，每次升级都会波及全仓库。

## 考虑过的方案
1. **端口 + 适配器 + 版本化方言**：古灵定义自有契约（kernel-port），kernel-dsh 实现；所有版本差异集中在 `dialects/<版本>.ts`；业务按能力表分支。
2. **业务直接使用 DSH 客户端 SDK**：最简单，但升级影响面不可控。

## 决策
选方案 1：
- `packages/kernel-port`：`KernelAdapter`、`KernelCapabilities`、`HarnessEvent`（未知事件透传为 `kernel.unknown`）、`KernelError`，只依赖 zod。
- `packages/kernel-contract`：可对任意适配器运行的契约套件、假内核、脚本化模型。
- `packages/kernel-dsh`：传输、方言、profile 编译、上下文插件。
- 每个 DSH 版本一个运行时镜像；运行时池按实例记录内核描述，支持两个版本并存与按空间灰度。
- 升级分级 L0（扩大版本范围）/ L1（新方言）/ L2（新能力）/ L3（概念变化，只动 kernel-dsh）。

## 后果
- 正面：L0–L2 升级业务代码零改动；可自动化升级检查。
- 负面：多一层抽象；方言文件随版本增多（旧方言在不再支持时删除）。

## 验证方式
`pnpm kernel:check <版本>`；升级提交中 `git diff --stat packages/core apps` 为空（NFR-UPG-001）。

## 补充（2026-11-16，ADR-0041，规格 036，步骤 6.2 实施）

- 本 ADR 按 [ADR-0041](0041-agent-factory-per-session-presets.md)"对既有 ADR 的修订"中 ADR-0004 一条修订，随规格 036 实施生效；推迟到所属步骤恢复时生效的部分除外。
