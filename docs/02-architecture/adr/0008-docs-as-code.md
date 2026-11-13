---
status: accepted
date: 2026-11-13
related: []
---

# ADR-0008 文档即代码与机器门禁

## 背景
项目要求基于需求、架构、设计、接口、数据库、路线图文档开发，并由 Claude Code 执行。

## 考虑过的方案
1. **文档在仓库 + 编号追溯 + CI 门禁 + Claude Code 命令 / 钩子 / 审查子 agent**。
2. **文档放外部知识库**：与代码脱节，agent 难以读取与校验。

## 决策
选方案 1。接口 YAML 与 SQL 迁移是唯一事实来源，类型与数据字典由其生成；`tools/docs-gate` 检查断链、追溯、同步；自主开发模式下文档批准由 docs-consistency-reviewer 把关。

## 后果
- 正面：文档不会过期；agent 有明确规则。
- 负面：每个改动多一些文档工作。

## 验证方式
`pnpm docs:check` 在 CI 中必过。
