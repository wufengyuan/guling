---
description: 执行路线图中的一步（读取输入、检查前置、走完整开发流程、更新状态）
argument-hint: <步骤编号，如 2.4>
---
步骤：$ARGUMENTS

1. 读 docs/06-roadmap/roadmap.md 找到该步骤：目标、关联 REQ、前置步骤、完成标准。前置未完成则先做前置。
2. 把状态改为 doing，在 progress-log.md 记一条开始记录。
3. 按 CLAUDE.md 的完整流程执行：需求 →（ADR）→ /spec → /tasks → 测试先行 → 实现。
4. 运行完成的定义中的全部检查；让 security-reviewer、kernel-boundary-reviewer 子 agent 审查改动（与本步无关的审查可跳过并说明）。
5. 修复审查发现的问题后，状态改为 done（或 done (emulated) 并登记 external-verification.md），记进展日志，提交。
