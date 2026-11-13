---
description: 起草架构决策记录（MADR 格式）到 docs/02-architecture/adr/
argument-hint: <决策主题>
---
主题：$ARGUMENTS

1. 读 docs/02-architecture/adr/README.md 确认编号与是否已有相关决策（如有，写新 ADR 并在旧 ADR 标注被取代）。
2. 按 docs/templates/adr.md 写：背景、决策驱动因素、考虑过的方案（至少两个，含更简单的方案）、决策、后果（正面/负面）、验证方式、关联 REQ。
3. 在 adr/README.md 索引中加一行。
4. 若影响架构文档（arc42）或 DSH 接触面清单，同步修改。
5. 运行 `pnpm docs:check`。
