---
status: accepted
date: 2026-11-13
related: []
---

# ADR-0001 用 ADR 记录架构决策

## 背景
古灵由 Claude Code 在长周期内持续开发，决策必须能被后续会话读到并遵守。

## 考虑过的方案
1. **MADR 格式 ADR 存仓库**：与代码同版本，可被门禁检查。
2. **只写在 arc42 正文**：更简单，但无法追溯"为什么、何时、被谁取代"。

## 决策
采用 MADR 风格 ADR，存于 `docs/02-architecture/adr/`，编号只增不复用；被取代时标注 `superseded by`。

## 后果
- 正面：决策可追溯；/adr 命令统一格式。
- 负面：需要维护索引。

## 验证方式
docs-gate 检查索引中的每个 ADR 文件存在、每个 ADR 文件在索引中出现。
