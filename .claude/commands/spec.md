---
description: 为一个功能创建 specs/NNN-<名称>/spec.md 与 design.md
argument-hint: <功能名称> [关联 REQ 编号]
---
功能：$ARGUMENTS

1. 编号取 specs/ 下最大编号 +1，目录名 `NNN-<kebab-名称>`。
2. spec.md（模板 docs/templates/spec.md）：引用的 REQ、用户故事、边界情况、验收标准（每条可测试）、不做什么。
3. design.md（模板 docs/templates/design.md）：引用的 ADR / DES；方案；**要改的接口（YAML 路径与操作）与表（迁移名）**；安全与隐私影响（PEP / 出域 / 审计 / 租户隔离）；验证方式（具体测试文件与命令）。
4. 若需要新的架构决策，先执行 /adr。
5. 让 docs-consistency-reviewer 子 agent 审查 spec 与 design；通过后在两个文件头部写 `status: approved (autonomous, <日期>)`。
