---
description: 起草或修改需求（PRD 条目 REQ-<域>-<序号> 或 NFR），按模板写入 docs/01-requirements
argument-hint: <需求描述或要修改的 REQ 编号>
---
任务：$ARGUMENTS

1. 读 docs/README.md、docs/01-requirements/ 下相关 PRD 与 glossary.md，确认没有重复需求。
2. 按 docs/templates/requirement.md 的格式写需求：编号沿用所在 PRD 的最大编号 +1；每条需求包含用户故事、验收标准（可测试）、优先级、来源。
3. 非功能需求写进 NFR.md，必须有可度量的指标与测量方法。
4. 把新需求登记到 docs/06-roadmap/roadmap.md 中负责它的步骤。
5. 运行 `pnpm docs:check`。
